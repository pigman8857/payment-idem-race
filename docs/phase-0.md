# Phase 0 — Naive Baseline: Bug Demonstration

## What this phase is for

Phase 0 is intentionally broken. There is no idempotency, no atomic stock operation, and no reservation. The goal is to **reproduce two real production bugs under load** before learning the patterns that fix them.

The two bugs:
1. **Oversell** — more units sold than exist in stock (race condition)
2. **Double-charge** — a client retry creates a second paid order for the same purchase (no idempotency)

Phase 0 only demonstrates bug #1 with a load test. Bug #2 is demonstrated conceptually — you would see it if a client timed out and retried.

---

## Test setup

The test is deliberately imbalanced:

```
stock  =  10   only 10 units of the product exist
buyers = 100   100 people all try to buy 1 unit at the same time
```

In a correct system the outcome is simple:
- **10 buyers succeed** — charged and get a paid order
- **90 buyers are rejected** — "out of stock"

What Phase 0 actually produces is different because there is no atomicity. The goal of the test is to observe that gap and understand why it happens.

| Item | Value |
|---|---|
| Product | Limited Widget |
| Initial stock | 10 |
| Price | 100 THB (1000 cents) |
| Concurrent requests | 100 (simulating 100 simultaneous buyers) |
| Request body | `{ productId, qty: 1 }` |
| Tool | autocannon |

**Seed command:**
```bash
npm run seed
# outputs: id: 69f46e38b5c84f2a35bfd115, stock: 10
```

**Load test command:**
```bash
PRODUCT_ID=69f46e38b5c84f2a35bfd115 node loadtests/phase-0-autocannon.js
```

---

## Test workflow (autocannon)

autocannon opens all 100 connections and fires all 100 requests **at the same moment** — not one after another.

```
autocannon (100 connections)
    │
    ├── conn 1  ──►  POST /checkout { productId: "69f4...", qty: 1 }
    ├── conn 2  ──►  POST /checkout { productId: "69f4...", qty: 1 }
    ├── conn 3  ──►  POST /checkout { productId: "69f4...", qty: 1 }
    │   ... (100 requests, all in-flight at the same time)
    │
    └── waits for all responses → prints latency + throughput summary
```

The key setting is `connections: 100` combined with `amount: 100`. This means all 100 requests are in-flight simultaneously — every one of them is inside your NestJS server at the same time.

---

## Code workflow (per request)

Each of the 100 requests follows this path through the code:

```
POST /checkout
      │
      ▼
CheckoutController.checkout()                     src/checkout/checkout.controller.ts
      │   receives: { productId, qty }
      ▼
CheckoutService.checkout()                        src/checkout/checkout.service.ts
      │
      ├─ step 1 ── ProductsService.findById()     src/products/products.service.ts
      │               SELECT product FROM mongo
      │               returns: { stock: 10, priceCents: 1000 }
      │
      ├─ step 2 ── if (product.stock < qty)
      │               → return { error: 'out_of_stock' }   ← guard check (NOT enforced atomically)
      │
      ├─ step 3 ── OrdersService.create()         src/orders/orders.service.ts
      │               INSERT order { status: 'pending', amountCents: 1000 }
      │
      ├─ step 4 ── PaymentsService.charge()       src/payments/payments.service.ts
      │               sleep(100–300ms)             ← THE RACE WINDOW OPENS HERE
      │               returns: { status: 'succeeded' | 'failed' }
      │
      │               (see "The payment delay" section below for why this sleep exists)
      │
      ├─ step 5 ── if charge failed
      │               → markFailed(orderId)
      │               → return { status: 'failed' }
      │
      ├─ step 6 ── ProductsService.naiveDecrementStock()   src/products/products.service.ts
      │               read  product from mongo    ← second read (also not atomic)
      │               compute stock - qty
      │               save to mongo               ← NOT atomic with the check in step 2
      │
      └─ step 7 ── OrdersService.markPaid()
                      UPDATE order { status: 'paid', paymentId }
                      → return { orderId, paymentId, status: 'paid' }
```

### The payment delay

```typescript
// src/payments/payments.service.ts
await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
```

This single line simulates **network latency to a real payment provider** (Stripe, Omise, etc.).

In production, calling a payment provider's API involves:
1. Your server opens an HTTPS connection to the provider
2. The provider processes the card charge on their side
3. The response travels back

That round-trip typically takes **100–500ms** in the real world. The `Math.random()` component simulates the fact that real network latency is never constant — sometimes the provider responds in 120ms, sometimes 350ms depending on their server load, routing, and network conditions.

**Why this delay is critical for the learning exercise:** without it, all 100 requests would complete in ~5ms total. At that speed, each request would finish before the next one even reached the stock check — there would be no race. The delay keeps all 100 requests in-flight at the same time, which is what actually happens under real traffic with a real payment provider. Without it, the bug exists but is nearly impossible to reproduce locally.

This is also why **do not remove this delay** is listed in `CLAUDE.md` — it is not test noise, it is the mechanism that makes the race condition observable.

---

### The broken code

**`src/products/products.service.ts` — `naiveDecrementStock`**
```typescript
async naiveDecrementStock(id: string, qty: number) {
  const product = await this.model.findById(id);   // read
  if (product.stock < qty) {
    throw new Error('insufficient stock');
  }
  product.stock -= qty;                            // modify in application memory
  await product.save();                            // write — not atomic with the read above
  return product;
}
```

**`src/checkout/checkout.service.ts` — `checkout`**
```typescript
async checkout(productId: string, qty: number) {
  const product = await this.products.findById(productId);  // step 1: read
  if (product.stock < qty) {
    return { error: 'out_of_stock' };                       // step 2: check (not enforced)
  }
  const order = await this.orders.create({ ... });           // step 3: create order
  const charge = await this.payments.charge(amountCents);   // step 4: payment (slow)
  // ... steps 6-7: decrement + mark paid
}
```

### What "not atomic with the read above" means

The comment `// write — not atomic with the read above` means the **read and the write are two separate database operations** with a gap between them — and MongoDB makes no guarantee that nothing else changes in that gap.

**Atomic** means an operation happens as one indivisible unit. Nothing can interrupt it or sneak in between.

**Not atomic** means there is a gap between the read and the write where another request can change the data underneath you.

Here is what happens when two requests run `naiveDecrementStock` at the same time:

```
                  Request A                      Request B
                       │                             │
read    ──►  stock = 10                    ──►  stock = 10
                       │                             │
             (both see 10, both pass the check)
                       │                             │
modify  ──►  10 - 1 = 9 (in app memory)   ──►  10 - 1 = 9 (in app memory)
                       │                             │
write   ──►  save stock = 9               ──►  save stock = 9
                                                     │
                                           MongoDB stores 9
```

Both requests read `10`, both computed `9`, both wrote `9`. **One decrement was lost.** Stock should be `8` after two purchases but it is `9`. Multiply this by 96 concurrent requests — many writes cancel each other out instead of stacking.

**What atomic looks like** (the Phase 2 fix):

```typescript
// one single database operation — the find, check, and write happen together
db.products.findOneAndUpdate(
  { _id: id, stock: { $gte: qty } },  // check happens inside the database
  { $inc: { stock: -qty } },          // decrement happens inside the database
)
```

MongoDB executes the find, the check, and the write as a single indivisible operation. No other request can read the stock value between the check and the write. The gap is gone.

### How `findOneAndUpdate` works

This command does three things — find, check, and update — without any gap between them.

**Argument 1 — the filter** (find AND check at the same time):
```typescript
{ _id: id, stock: { $gte: qty } }
//  ↑ find this document      ↑ BUT ONLY IF stock >= qty
```

`$gte` means "greater than or equal to." MongoDB only finds the document if **both conditions are true at the same moment** — the ID matches AND the stock is sufficient. If stock is too low, MongoDB finds nothing and returns `null`. The application checks for `null` and rejects the request. No stock is decremented.

**Argument 2 — the update** (decrement inside the database):
```typescript
{ $inc: { stock: -qty } }
//  ↑ increment operator    ↑ negative number = decrement
```

`$inc` tells MongoDB to add `-qty` to the `stock` field **inside the database engine itself** — not in your application code. The number never gets loaded into JavaScript memory, subtracted, and written back. The math happens on the database side as part of the same operation.

**Side-by-side comparison:**

```
naiveDecrementStock (broken)         findOneAndUpdate (fixed)
─────────────────────────────        ──────────────────────────
1. read stock from DB   ←gap→        1. DB checks stock >= qty
2. check in JS memory   ←gap→        2. DB decrements stock
3. subtract in JS memory←gap→        3. DB returns result
4. write back to DB
                                      all 3 steps = 1 operation
                                      document is locked while it runs
```

With `naiveDecrementStock`, steps 1–4 are separate round-trips with gaps. Two requests can both be somewhere between step 1 and step 4 at the same time — that is the race.

With `findOneAndUpdate`, there are no steps in the application. MongoDB holds a document-level lock for the duration of the command. By the time the second request runs the same command, stock has already been decremented. The filter `stock: { $gte: qty }` may no longer match, so MongoDB returns `null` and the second request is rejected.

**In plain English:**

Instead of:
> "Give me the stock value… OK it is 10… now subtract 1… now save 9."

You say:
> "If stock is at least 1, subtract 1 right now — and tell me if you did it."

MongoDB does it all in one breath. There is no moment where another request can read the old value.

---

## Why the race happens: timeline

All 100 requests run concurrently. Here is what happens on the MongoDB side:

```
time ──────────────────────────────────────────────────────────────────────►

req  1:  [read stock=10 ✓] ─────── [payment 250ms] ──── [decrement] [paid ✓]
req  2:  [read stock=10 ✓] ──────── [payment 180ms] ──── [decrement] [paid ✓]
req  3:  [read stock=10 ✓] ─────────── [payment 310ms] ──── [decrement] [paid ✓]
req  4:  [read stock=10 ✓] ──────── [payment 200ms] ──── [decrement] [paid ✓]
...
req 97:  [read stock=10 ✓] ──────── [payment 150ms] ──── [decrement] [paid ✓]
req 98:  [read stock=10 ✓] ──────── [payment 220ms] ──── [decrement] [paid ✓]
req 99:  [read stock=10 ✓] ──────── [payment 290ms] ──── [decrement] [paid ✓]
               ▲
               └── ALL 100 requests read stock=10 here.
                   Nobody has written yet. Everyone passes the guard check.
                   The payment call is the open window.
```

**Why `naiveDecrementStock` doesn't help:** it does a second `findById` then `save`. If multiple requests reach step 6 around the same time, they all read the same stock value (e.g., still 10, or partially decremented), compute the same result, and overwrite each other. Many writes cancel out rather than stacking, which is why stock doesn't reach `-86` — but it still goes well below zero.

---

## Test result

### autocannon output

```
┌─────────┬────────┬────────┬────────┬────────┬───────────┬───────────┬────────┐
│ Stat    │ 2.5%   │ 50%    │ 97.5%  │ 99%    │ Avg       │ Stdev     │ Max    │
├─────────┼────────┼────────┼────────┼────────┼───────────┼───────────┼────────┤
│ Latency │ 431 ms │ 717 ms │ 800 ms │ 801 ms │ 675.12 ms │ 119.07 ms │ 806 ms │
└─────────┴────────┴────────┴────────┴────────┴───────────┴───────────┴────────┘

99 2xx responses, 1 non 2xx responses
100 requests in 1.03s, 34.4 kB read
```

### Latency breakdown

| Metric | Value | Explanation |
|---|---|---|
| p50 (median) | 717ms | Half of requests took ~717ms — matches the 100–300ms payment delay + Mongo overhead |
| p97.5 | 800ms | 97.5% finished under 800ms |
| Avg | 675ms | Average per request |
| Max | 806ms | Slowest single request |
| Stdev | 119ms | Spread caused by the random payment delay (100–300ms range) |

The 431–806ms range is almost entirely explained by the fake payment sleep (`100 + Math.random() * 200ms`). Without it, latency would be ~5ms. The payment call is the entire bottleneck — and also the source of the race window.

### Throughput

```
Req/Sec: 100   Bytes/Sec: 34.4 kB
# of samples: 1
```

All 100 requests completed within a single 1-second sample. The autocannon `amount: 100` mode is a one-shot burst, not a sustained rate test. The throughput numbers reflect the burst, not a steady-state rate.

### Response breakdown

| Status | Count | Cause |
|---|---|---|
| 2xx | 99 | Requests that completed (succeeded or returned a known error like out_of_stock) |
| non-2xx | 1 | Likely a 5xx from an unhandled error when stock went negative |

### MongoDB state after the test

```
Paid orders: 96          ← should be 10 maximum
Stock:       negative    ← oversold
```

96 customers were charged and received a paid order confirmation for a product with only 10 units of stock. 86 of those are phantom sales — goods that do not exist.

---

## The two bugs confirmed

### Bug 1 — Oversell (race condition) ✓ demonstrated
- **Root cause**: non-atomic read-check-write in `ProductsService.naiveDecrementStock`
- **Fix in**: Phase 2 — atomic conditional update using `findOneAndUpdate` with `{ stock: { $gte: qty } }` filter

### Bug 2 — Double-charge (no idempotency) ✓ exists, not demonstrated by this load test
- **Scenario**: client sends `POST /checkout`, times out after 5s (payment is still processing), retries — creates a second order, second charge
- **Root cause**: no `Idempotency-Key` handling; each request is treated as a new purchase regardless of whether it is a retry
- **Fix in**: Phase 1 — `Idempotency-Key` header + `idempotency_keys` collection with unique index

---

## What Phase 1 fixes

Phase 1 adds an `Idempotency-Key` header requirement. The client generates a UUID before checkout and sends it on every attempt. The server stores the result the first time and replays it on retries — no second order, no second charge, regardless of how many times the client retries.

Phase 1 does **not** fix the oversell. After Phase 1, 100 distinct buyers (each with their own key) can still race and oversell. The stock race is fixed in Phase 2.
