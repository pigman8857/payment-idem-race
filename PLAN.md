# Implementation Plan — Payment & Stock: Idempotency and Race Conditions

A learning project to build deep intuition for **idempotency** and **race condition handling** in a realistic payment + inventory flow, using the same stack as the user's upcoming production work.

---

## 1. Goals

- **Primary**: internalize idempotency (HTTP keys, webhook retries, replay safety) and race-condition handling (atomic updates, optimistic locking, transactions, distributed locks) — through code, not just reading.
- **Secondary**: understand the *architectural* decisions that affect payment + inventory correctness at scale (reserve/confirm vs decrement-on-pay, outbox pattern, webhook-as-source-of-truth).
- **Pedagogy**: every phase **reproduces a real bug under load first**, then introduces the fix. You should see oversells and double-charges with your own eyes before learning the patterns that prevent them.

## 2. Non-goals

- Strict clean architecture / hexagonal layering. Keep modules direct so concurrency mechanics stay front-and-center.
- Real payment provider integration (Stripe etc.). A **fake in-process provider** is enough — and easier to make fail in interesting ways.
- Production-grade auth, multi-tenancy, observability stack, k8s deployment.
- Microservices. Single NestJS app, multiple modules.

## 3. Tech stack

| Concern | Choice | Note |
|---|---|---|
| Framework | NestJS (TypeScript) | Matches future production project |
| Database | MongoDB | Used for **everything** — primary store + cache + locks + queues. No Redis. |
| ODM | Mongoose | Most common in NestJS + Mongo projects |
| Local Mongo | Single-node **replica set** via Docker Compose | Required for transactions and change streams |
| Load testing | `autocannon` (Phases 0–2), `k6` (Phase 3+) | autocannon for "fire N concurrent requests"; k6 when scenarios get multi-step |
| Payment provider | Fake in-process module | Simulates latency, occasional failures, webhook retries |

**Replica-set gotcha**: a standalone `mongod` will silently work for normal CRUD but break the transactions and change streams that this project depends on. The Docker Compose setup must initiate a replica set even though it's a single node.

## 4. Architecture

**Pattern: reserve → pay → confirm.** Stock is *reserved* (not decremented) at checkout, payment is processed, then the webhook converts the reservation into a real sale.

```
Client                   API                         Mongo                 Payment Provider
  │  POST /checkout       │                            │                          │
  │  + Idempotency-Key    │                            │                          │
  │──────────────────────>│                            │                          │
  │                       │  reserve stock (txn)       │                          │
  │                       │───────────────────────────>│                          │
  │                       │  create payment intent     │                          │
  │                       │──────────────────────────────────────────────────────>│
  │  { clientSecret }     │                            │                          │
  │<──────────────────────│                            │                          │
  │                       │                            │                          │
  │                       │   webhook: payment.succeeded (may retry N times)      │
  │                       │<─────────────────────────────────────────────────────│
  │                       │  txn: mark order paid +    │                          │
  │                       │       convert reservation +│                          │
  │                       │       write outbox event   │                          │
  │                       │───────────────────────────>│                          │
  │                       │                            │                          │
  │   ┌──────────────┐    │                            │                          │
  │   │ outbox worker│ ◄──┼─ change stream tail ───────│                          │
  │   └──────────────┘    │                            │                          │
```

**Three principles to internalize as you build:**

1. **Webhooks are the source of truth for payment state**, not synchronous responses. Providers can return 200 then the network drops.
2. **Idempotency boundary = HTTP request**, not service method. Keys live at the controller layer.
3. **Never `stock -= 1` in application code**. Push the conditional into the database statement (`$inc` with a `$gte` filter) so the DB arbitrates the race.

## 5. Data model (collections)

| Collection | Purpose | Key indexes |
|---|---|---|
| `products` | Catalog + authoritative stock counter | `_id` |
| `orders` | One per checkout attempt | `_id`, unique on `idempotencyKey` |
| `stock_reservations` | Holds inventory between checkout and payment | `orderId`, **TTL on `expiresAt`** |
| `idempotency_keys` | HTTP request idempotency store | **unique on `key`**, TTL on `createdAt` |
| `payment_events` | Webhook event idempotency | **unique on `provider+eventId`** |
| `outbox` | Pending side-effects after payment | `status`, `createdAt` |
| `locks` (Phase 5 only) | Distributed locks if/when needed | **unique on `resource`**, TTL on `expiresAt` |

Each collection appears in the phase that introduces it, not all at once.

---

## 6. Phased build

Each phase has the same shape: **what you build → bug to reproduce → fix to learn → why this fix → what's still broken (motivates next phase).**

### Phase 0 — Naive baseline (intentionally broken)

**Build**
- `products` collection with one product, `stock: 10`.
- `POST /checkout` → call fake payment provider → `db.products.update({_id}, { $inc: { stock: -qty } })`.
- No idempotency, no reservations, no transactions.

**Reproduce the bugs**
- `autocannon -c 100 -d 5 -m POST .../checkout` for a product with `stock: 10`.
- **Oversell**: stock goes negative. Hundreds of orders for 10 units.
- **Double charge**: client retries on timeout → same buyer charged twice.

**What you learn**
- Concurrency bugs are not theoretical. They happen on the first load test.
- Stock-as-counter without atomicity is broken by default.

**Still broken**: everything. We have not fixed anything yet.

---

### Phase 1 — HTTP idempotency keys

**Build**
- Middleware/interceptor that requires an `Idempotency-Key` header on `POST /checkout`.
- `idempotency_keys` collection with **unique index on `key`** + TTL on `createdAt` (e.g. 24h).
- Three states to handle:
  - **New** → process, store result.
  - **In-flight** → return `409 Conflict` (or block + poll, your choice — discuss tradeoff).
  - **Completed** → replay the stored response without re-processing.
- Hash the request body and store it. If a key is reused with a *different* body → `422`. (Real Stripe behavior.)
- Apply the same pattern to the **payment webhook** using `payment_events` (unique on `provider+eventId`). Providers retry — assume 5+ deliveries of every event.

**Reproduce**
- Fire the same request 50× concurrently with the same `Idempotency-Key`. Expect exactly **one** order created.
- Replay a webhook 10×. Expect side-effects to happen exactly **once**.

**What you learn**
- Idempotency is enforced by the **unique index**, not by application code. The `try { insert } catch (duplicate)` pattern is the load-bearing part.
- HTTP-level idempotency and webhook-level idempotency are **separate concerns** with separate stores.
- The "in-flight" state is the hardest case and the one most tutorials skip.

**Still broken**: oversells. Idempotency stops *duplicate* orders, but 100 *distinct* buyers racing for 10 units still oversells.

---

### Phase 2 — Race condition fixes for stock

Implement **all three approaches** so you feel the tradeoffs. Use the same load test for each.

#### 2a — Atomic conditional update (the idiomatic Mongo answer)

```js
db.products.findOneAndUpdate(
  { _id: productId, stock: { $gte: qty } },
  { $inc: { stock: -qty } },
  { returnDocument: 'after' }
)
```

If the result is `null`, stock was insufficient → return `409`. **No transaction needed** because the operation is atomic on a single document.

#### 2b — Optimistic locking

```js
db.products.findOneAndUpdate(
  { _id: productId, version: oldVersion },
  { $inc: { stock: -qty, version: 1 } }
)
```

If `null`, retry up to N times with fresh read. Bounded retry loop is mandatory — unbounded retries become a livelock under contention.

#### 2c — Pessimistic via Mongo transaction

```js
session.startTransaction()
const p = await Product.findOne({ _id }).session(session)
if (p.stock < qty) { abort }
await Product.updateOne({ _id }, { $inc: { stock: -qty } }).session(session)
session.commitTransaction()
```

Mongo transactions hold document locks for the txn's duration. **Must retry on `WriteConflict` / `TransientTransactionError`** — these are not bugs, they are the API.

**What you learn**
- For single-document invariants, **2a wins** on simplicity, performance, and correctness. Reach for transactions only when atomicity must span multiple documents.
- Optimistic locking shines under low contention, suffers under high contention.
- Pessimistic is conceptually familiar from SQL but pays a real cost in Mongo.

**Still broken**:
- Buyer reaches the payment screen, product sells out before they pay → bad UX.
- Payment succeeds but the post-payment update crashes → inconsistent state.

---

### Phase 3 — Reserve / confirm split

**Build**
- `stock_reservations` collection with **TTL index on `expiresAt`** (e.g. 15 minutes).
- `POST /checkout` flow now:
  1. In a transaction: decrement product stock atomically (Phase 2a pattern) **and** insert a reservation doc with `expiresAt`.
  2. Create payment intent with the fake provider.
  3. Return client secret.
- On payment webhook success: in a transaction, delete the reservation, mark the order paid. (Stock is already decremented — no double-decrement.)
- On payment webhook failure / reservation TTL expiry: stock returns. For TTL expiry, you'll need a worker or change-stream listener to *increment stock back* when a reservation is deleted by TTL — Mongo's TTL deletion does not trigger compensating logic on its own.

**Reproduce**
- Reserve all 10 units, never pay, wait for TTL → confirm stock returns to 10.
- Race 100 reservers for 10 units → exactly 10 reservations succeed.

**What you learn**
- TTL indexes are a *gift* for this kind of cleanup, with one caveat: **TTL deletion runs ~once per minute** and is best-effort. Eventually consistent, not exact. Don't rely on it for tight SLAs.
- Decoupling "took the money" from "decremented stock" forces you to think about reliability of side-effects → motivates Phase 4.

**Still broken**: payment webhook arrives, you mark the order paid, then your process crashes before sending the confirmation email or notifying the warehouse. Side-effects are not reliable.

---

### Phase 4 — Outbox + change-stream worker

**Build**
- `outbox` collection. Webhook handler writes outbox events (`order_paid`, `send_confirmation_email`, etc.) **in the same transaction** as marking the order paid. Atomicity guarantees: either both happen or neither.
- A worker process tails the outbox using **Mongo change streams**:
  ```js
  Outbox.watch([{ $match: { operationType: 'insert' } }], { fullDocument: 'updateLookup' })
    .on('change', handleOutboxEvent)
  ```
- Worker marks events `processed` after side-effect completes. Handle resume tokens so worker restarts don't lose or replay events incorrectly.
- Fallback: a polling worker that picks up unprocessed events older than N seconds. Belt and suspenders for missed change events.

**Reproduce**
- Kill the worker mid-processing. Restart. Verify no events lost, no double-sends.
- Make the side-effect handler fail randomly. Verify retries.

**What you learn**
- Outbox + change streams is a real production pattern for reliable side-effects without distributed transactions or 2PC.
- Side-effect handlers must themselves be **idempotent** — the outbox guarantees at-least-once, not exactly-once.
- Resume tokens are the change-streams equivalent of Kafka offsets. Persist them.

**Still broken**: only multi-document invariants that span aggregates and can't be modeled as single-document atomic ops. (Often: nothing — if so, skip Phase 5.)

---

### Phase 5 — Distributed locks (only if needed)

**Build**
- `locks` collection with **unique index on `resource`** + TTL on `expiresAt`.
- Acquire: `findOneAndUpdate({ resource, $or: [{ expiresAt: { $lt: now } }, ...] }, { $set: { owner, expiresAt: now + ttl } }, { upsert: true })` — handle `DuplicateKeyError` as "lock held."
- Release: delete by `resource` + `owner` (never just by `resource` — you might delete someone else's lock).

**When you actually need this**
- Cross-document invariants that can't be reduced to a single-document atomic op.
- Flash-sale style global counters spread across shards.

**When you don't**
- Almost always. Most reach-for-Redis-lock instincts are better solved by Phase 2a.

**What you learn**
- Distributed locks are a *last resort*, not a default. Mongo-based locks are slower than Redis SETNX and you should only adopt them when atomic conditional updates can't express the invariant.

---

## 7. Setup checklist

1. **Repo scaffolding**: `nest new payment-idem-race`, then prune anything we don't need.
2. **Docker Compose**: Mongo 7+ image, started with `--replSet rs0`, init script runs `rs.initiate()`.
3. **Mongoose connection**: NestJS `MongooseModule.forRoot(...)` pointing at the replica set URI (`mongodb://localhost:27017/?replicaSet=rs0`).
4. **Modules**:
   - `ProductsModule` (catalog + stock)
   - `CheckoutModule` (the endpoint we'll evolve through every phase)
   - `PaymentsModule` (fake provider + webhook receiver)
   - `IdempotencyModule` (Phase 1+)
   - `OutboxModule` (Phase 4+)
5. **Seed script**: one product with `stock: 10` to make race tests easy to read.
6. **Load test scripts** in `/loadtests/`: one per phase, named `phase-N-*.js`.
7. **README** with run instructions per phase, so you can git-checkout-tag a phase and reproduce its bug + fix in isolation.

## 8. Load-test strategy

### 8.1 Strategy per phase

| Phase | Test | Pass criteria | Tool best fit |
|---|---|---|---|
| 0 | 100 concurrent buys for stock=10 | **Fails on purpose** — observe oversell + double-charge | autocannon (one-liner) |
| 1 | 50 same-key buys + 10 webhook replays | Exactly 1 order, exactly 1 set of side-effects | autocannon |
| 2 | 100 different-key buys for stock=10 | Exactly 10 succeed, 90 get 409 | autocannon (programmatic, for unique headers) |
| 3 | 100 reservers + don't pay + wait TTL | Stock returns to 10 within ~1 min of expiry | k6 (multi-step + sleep) |
| 4 | Crash worker mid-batch, restart | Zero lost events, zero duplicate side-effects | k6 (scenarios + assertions) |
| 5 | Whatever invariant motivated reaching for it | Invariant holds under contention | k6 |

> **Pick one tool to keep eventually.** The plan documents both so you can try them side-by-side on Phase 0–1 and prune. autocannon wins on simplicity (`npm i -D` and you're done), k6 wins on multi-step scenarios and built-in assertions.

### 8.2 Tool: autocannon

**Install** (project-local, no global binary):
```bash
npm i -D autocannon
```

**CLI — fire N concurrent requests at one URL** (Phase 0 oversell repro):
```bash
npx autocannon \
  -c 100 \           # 100 concurrent connections
  -d 5 \             # for 5 seconds
  -m POST \
  -H "Content-Type: application/json" \
  -b '{"productId":"P1","qty":1}' \
  http://localhost:3000/checkout
```

You'll see a summary like requests/sec, latency p50/p95/p99, 2xx/4xx/5xx counts. Then query Mongo and observe oversell.

**CLI — same idempotency key, many requests** (Phase 1 verification):
```bash
npx autocannon -c 50 -a 50 \    # 50 connections, 50 total requests
  -m POST \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 11111111-1111-1111-1111-111111111111" \
  -b '{"productId":"P1","qty":1}' \
  http://localhost:3000/checkout
```
Then assert in Mongo: `db.orders.count({ idempotencyKey: '...' }) === 1`.

**Programmatic — unique idempotency key per request** (Phase 2 contention test):
```js
// loadtests/phase-2-autocannon.js
const autocannon = require('autocannon');
const { randomUUID } = require('crypto');

const instance = autocannon({
  url: 'http://localhost:3000/checkout',
  connections: 100,
  amount: 100,
  method: 'POST',
  setupClient: (client) => {
    // runs once per virtual client — gives each one its own key
    client.setHeaders({
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    });
    client.setBody(JSON.stringify({ productId: 'P1', qty: 1 }));
  },
}, console.log);

autocannon.track(instance);
```
Run: `node loadtests/phase-2-autocannon.js`.

**Strengths**: zero install friction, single command for the common case, output is easy to read.
**Weaknesses**: scenarios with steps ("create reservation, *then* call webhook, *then* check status") are awkward — `setupClient` is per-connection, not per-step. For multi-step flows, k6 reads better.

### 8.3 Tool: k6

**Install** (separate Go binary, not an npm package):
```bash
# macOS
brew install k6
# Linux (Debian/Ubuntu)
sudo gpg -k && sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install k6
```

**Script — fire N concurrent requests** (Phase 0 equivalent):
```js
// loadtests/phase-0.k6.js
import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: 100,        // 100 virtual users
  duration: '5s',
};

export default function () {
  const res = http.post(
    'http://localhost:3000/checkout',
    JSON.stringify({ productId: 'P1', qty: 1 }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  check(res, { 'status 2xx': (r) => r.status >= 200 && r.status < 300 });
}
```
Run: `k6 run loadtests/phase-0.k6.js`.

**Script — multi-step scenario** (Phase 3 reserve-then-wait-for-TTL):
```js
// loadtests/phase-3.k6.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

export const options = { vus: 100, iterations: 100 };

export default function () {
  // Step 1: reserve
  const reserve = http.post(
    'http://localhost:3000/checkout',
    JSON.stringify({ productId: 'P1', qty: 1 }),
    { headers: { 'Content-Type': 'application/json', 'Idempotency-Key': uuidv4() } }
  );
  check(reserve, { 'reserve 2xx or 409': (r) => r.status === 200 || r.status === 409 });

  // Step 2: simulate user abandonment — never pay
  // (TTL cleanup verified out-of-band by querying Mongo)
}

export function handleSummary(data) {
  return { stdout: JSON.stringify(data.metrics.http_req_duration.values, null, 2) };
}
```
Run: `k6 run loadtests/phase-3.k6.js`.

**Built-in assertions / thresholds** (replaces ad-hoc checking):
```js
export const options = {
  vus: 100,
  duration: '5s',
  thresholds: {
    'http_req_failed': ['rate<0.01'],          // <1% errors
    'http_req_duration': ['p(95)<500'],        // p95 under 500ms
    'checks': ['rate>0.99'],                   // >99% checks pass
  },
};
```
k6 exits non-zero if a threshold fails — useful for CI gates.

**Strengths**: scenarios with steps and sleeps read naturally; thresholds and `check` are first-class; nice summary output; supports stages (`{ duration: '30s', target: 100 }`) for ramping.
**Weaknesses**: separate binary to install; the JS runtime is **Goja**, not Node — no `npm` modules, no `require()` of project code. You can't share TS types with the NestJS app.

### 8.4 Quick reference — same test, both tools

| Test | autocannon | k6 |
|---|---|---|
| Fire 100 reqs / 5s at one URL | `npx autocannon -c 100 -d 5 -m POST -b '...' URL` | `k6 run --vus 100 --duration 5s script.js` |
| Same header on every request | `-H "Idempotency-Key: K"` | `headers: { 'Idempotency-Key': 'K' }` in script |
| Unique header per request | `setupClient` programmatic API | `uuidv4()` inside `default function` |
| Multi-step scenario | Awkward — write your own Node script with `Promise.all` | Natural — sequential calls in `default function` |
| Pass/fail in CI | Parse output manually | `thresholds` exit non-zero on breach |
| Output format | Human-readable table | Human-readable + JSON via `handleSummary` |

## 9. Stretch (skip unless time)

- Saga pattern for multi-product carts where partial reservation must be rolled back.
- Inventory across multiple warehouses (forces multi-document invariants — real Phase 5 territory).
- Switching the fake payment provider for Stripe in test mode.

## 10. Open questions to resolve before coding

1. **Mongoose vs raw MongoDB driver?** Mongoose is more idiomatic in NestJS. Raw driver is closer to the wire and arguably better for learning what's actually happening. *Recommendation: Mongoose, but write a few raw-driver examples in comments to show what's underneath.*
2. **Single repo with phase tags, or separate branches per phase?** Tags are simpler to navigate; branches let you keep editing earlier phases. *Recommendation: tags (`phase-0`, `phase-1`, ...) on `main`.*
3. **Fake payment provider behavior**: how realistic do we want it? Webhook delays, out-of-order events, transient failures? *Recommendation: configurable knobs, default to "delay 200ms, succeed 95%, retry webhook 3× on non-2xx".*
