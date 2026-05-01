# Phase 1 — Idempotency Keys (Design & Knowledge)

This document captures the design and reasoning for Phase 1 **before implementation**. It exists so the concepts are clear before a single line of code is written.

---

## What Phase 1 fixes

The **double-charge** problem.

> A buyer clicks "Pay". The request takes 700ms. At 500ms their network drops. The buyer's app times out, shows "request failed", they click "Pay" again. Meanwhile the original request finished successfully on the server. Now there are two orders, two charges, one buyer.

Phase 1 makes that scenario impossible: no matter how many times the same logical purchase is retried, exactly one charge happens and exactly one order is created.

It also fixes the equivalent problem on the server side: payment providers (Stripe, Omise, etc.) retry webhook deliveries — typically 3–5 times — until they get a 2xx response. Without idempotency, every retry triggers your post-payment side effects again.

---

## What Phase 1 does NOT fix

The **oversell** problem from Phase 0 is still present.

After Phase 1, 100 distinct buyers each with their own unique idempotency key can still race for 10 units of stock. Idempotency only checks "have I seen this exact key before?" — it has no concept of stock, no concept of other buyers. All 100 keys are new, all 100 requests are processed, oversell still happens.

Stock race is fixed in Phase 2.

---

## Idempotency vs race condition: the core distinction

These are two completely separate problems. Neither fixes the other. You need both.

| | Idempotency | Race condition fix |
|---|---|---|
| **Problem** | Same request sent multiple times | Different requests modifying same data |
| **Caused by** | Network timeouts, retries, provider webhooks | High concurrency, parallel buyers |
| **Fixes** | Duplicate charges, duplicate orders | Oversell, lost updates |
| **Does NOT fix** | Oversell from different buyers | Duplicate charges from same buyer retrying |
| **Enforced by** | Unique index on `idempotency_keys` | Atomic `findOneAndUpdate` / transactions |
| **Lives at** | Controller / middleware layer | Database operation layer |

### One-line answer

- **Idempotency** answers: *"Is this the same request I already processed?"*
- **Race condition fix** answers: *"Did I win the right to modify this data?"*

### Why you need both in production

There are two failure modes happening at the same time in any real system:

**Failure mode 1 — unreliable networks**
A buyer's request times out. They retry. Without idempotency they get charged twice. Race condition fix does nothing here because there is no concurrent data race — it is the same buyer, sequential retries.

**Failure mode 2 — traffic spike**
A flash sale starts. 10,000 buyers hit the endpoint in 1 second for 100 units. Without the atomic fix they all pass the stock check. Idempotency does nothing here because all 10,000 requests are unique — different buyers, different keys.

A real flash sale has both at once. You need both fixes.

### Can they happen on the same business domain and schema?

**Yes — and that is exactly what this project demonstrates.**

Both problems hit `POST /checkout`, the `products` collection, and the `orders` collection. Same domain, same schema, same endpoint — two different failure modes.

```
Same endpoint: POST /checkout
Same product:  Limited Widget, stock=10

Problem 1 — race condition:
  100 different buyers hit the endpoint at the same time
  → oversell

Problem 2 — idempotency:
  Buyer A's request times out, they retry
  → double charge
```

**They can also hit the same request at the same moment:**

```
Flash sale, 100 buyers, unreliable mobile network

Buyer A  sends request, times out, retries    ← idempotency problem
Buyer B  sends request, times out, retries    ← idempotency problem
Buyer C  sends request, succeeds first try

All three are racing for 10 units of stock    ← race condition problem
```

Buyer A's retry double-charges them if idempotency is missing. All three buyers racing oversell the stock if the atomic update is missing. Both problems are active at the same moment on the same data.

**What happens if you only fix one:**

- System with only idempotency → no double charges, but oversell still happens under concurrent unique buyers
- System with only atomic stock updates → no oversell, but a buyer who retries after a timeout gets charged twice

Neither half is enough. A correct system needs both because they guard against different failure modes on the same business domain.

### Real-world classification examples

Use this to practice classifying any situation you encounter:

**Situation 1 — Two warehouse employees insert the same new product**

**Idempotency.** Both employees click "Add Product" for the same item (same SKU) at the same time. The same logical operation is happening more than once. You want exactly one product record created.

```
Employee A  creates SKU-001  → insert succeeds ✓  → 1 product
Employee B  creates SKU-001  → DuplicateKeyError  → rejected ✓
```

Fix: unique index on `sku` or `productCode` — same mechanism as idempotency keys.

**Situation 2 — Two warehouse employees modify the same product differently**

**Race condition** (specifically: lost update). Employee A reads the product and changes the price. Employee B reads the same product and changes the name. Both write back. One silently overwrites the other's change.

```
Employee A  reads { price: 100, name: "Widget" }
Employee B  reads { price: 100, name: "Widget" }
Employee A  saves { price: 200, name: "Widget" }
Employee B  saves { price: 100, name: "New Widget" }  ← A's price change lost
```

Fix: optimistic locking with a `version` field (Phase 2). If the version changed between your read and your write, reject and ask the employee to retry with fresh data.

**Situation 3 — Many buyers buying different amounts of the same product**

**Race condition** — the stock counter problem. Different buyers, different requests, all decrementing the same stock counter concurrently.

```
Buyer A wants qty=3  → reads stock=10, checks 10>=3 ✓
Buyer B wants qty=5  → reads stock=10, checks 10>=5 ✓
Buyer C wants qty=4  → reads stock=10, checks 10>=4 ✓
                        total requested=12, stock=10  → oversell
```

Fix: atomic conditional `findOneAndUpdate` with `$gte` filter (Phase 2).

**Summary:**

| Situation | Type | Fix |
|---|---|---|
| 2 employees create the same product (same SKU) | Idempotency | Unique index on `sku` |
| 2 employees modify the same product differently | Race condition | Optimistic locking (`version` field) |
| Many buyers buying different amounts | Race condition | Atomic `findOneAndUpdate` with `$gte` |

**The quick mental model to classify any situation:**

- "Is this the **same logical operation** happening more than once?" → **Idempotency**
- "Are these **different operations** all touching the same data at the same time?" → **Race condition**

---

## Does the unique constraint fix both problems?

**No. The unique constraint only fixes idempotency. It does not fix the race condition.**

This is a common point of confusion worth making explicit.

The unique constraint answers one question: **"Have I seen this exact key before?"** That is all it does.

### Why it does not fix the race condition

The unique constraint lives on the `idempotency_keys` collection — one record per purchase attempt. Each of the 100 buyers has their own unique key, so all 100 inserts succeed. The constraint never gets a chance to reject anything.

```
Buyer A  key=uuid-A  → insert succeeds ✓  → stock check → passes → oversell
Buyer B  key=uuid-B  → insert succeeds ✓  → stock check → passes → oversell
Buyer C  key=uuid-C  → insert succeeds ✓  → stock check → passes → oversell
... 100 buyers, 100 unique keys, 100 successful inserts, stock goes negative
```

The unique constraint on `idempotency_keys` has no knowledge of stock, no knowledge of how many buyers exist. It only knows whether it has seen that specific key before.

### What fixes the race condition instead

The unique constraint on the product's stock field would be the wrong instinct — stock is not a unique field, it is a counter. What fixes the counter race is an **atomic conditional update** (Phase 2):

```typescript
findOneAndUpdate(
  { _id: id, stock: { $gte: qty } },  // condition: only proceed if stock is sufficient
  { $inc: { stock: -qty } },          // update: decrement inside the database
)
```

This is not a unique constraint. It is an atomic read-check-write that happens entirely inside the database engine. A completely different mechanism.

### Summary

| Mechanism | Fixes idempotency | Fixes race condition |
|---|---|---|
| Unique constraint on `idempotency_keys.key` | **Yes** | No |
| Atomic `findOneAndUpdate` on `products.stock` | No | **Yes** |

They fix different problems, live in different collections, and use different database features.

---

## Natural unique constraint vs idempotency key — when to use which

Both prevent duplicates, but they are the right tool in different situations.

### Use a natural unique constraint when uniqueness lives in the DATA

The data has a natural business identifier that must be unique regardless of who submits it or when. The key is **derived from the data content itself**.

```
Product SKU       → only one SKU-001 can exist
User email        → only one account per email
National ID       → only one person with ID 1234567890
Invoice number    → only one INV-2024-001
```

Any attempt to create a duplicate is inherently a business rule violation — it does not matter whether it is a retry or a completely new attempt by a different person. You do not need the client to send any special header. The constraint enforces itself based on what the data contains.

```
Employee A creates SKU-001  → succeeds
Employee B creates SKU-001  → rejected  ← business rule: SKU must be unique
                                           not a retry problem, a data problem
```

### Use an idempotency key when uniqueness lives in the REQUEST, not the data

The data has no natural unique identifier. Each successful call creates a new record with an auto-generated ID. Two different people calling the same endpoint should get two different records — but the **same person retrying the same attempt** should only get one.

```
POST /checkout  (Buyer A, new purchase)  → creates Order #A1B2 (auto-generated)
POST /checkout  (Buyer B, new purchase)  → creates Order #C3D4 (auto-generated)
← these are two different purchases, both correct
```

There is nothing in the request body that distinguishes "this is a retry" from "this is a new purchase." The client must explicitly signal intent by sending the same UUID on every retry of the same logical operation.

```
Buyer A first attempt   Idempotency-Key: uuid-X  → processes, creates Order #A1B2
Buyer A retry           Idempotency-Key: uuid-X  → replays Order #A1B2, no new charge
Buyer A new purchase    Idempotency-Key: uuid-Y  → new order, correct
```

### The deciding question

> **"Does the data itself tell me whether this is a duplicate?"**

| Answer | Tool | Example |
|---|---|---|
| Yes — the data has a natural unique field | Unique constraint on that field | SKU, email, national ID |
| No — each call creates new data with a generated ID | Idempotency key from the client | Checkout, payment, money transfer, send email |

### They can coexist on the same operation

For checkout you might use both:

- **Idempotency key** — prevents the same buyer from double-charging on retry
- **Unique constraint on `orderId`** — prevents any other form of duplicate order at the DB level as a safety net

The idempotency key handles the request lifecycle. The unique constraint on data fields handles the business rule. Different layers, different concerns, both valid at the same time.

### Quick examples to test your intuition

| Operation | Tool | Why |
|---|---|---|
| Create product | Unique constraint on `sku` | SKU is a natural business identifier |
| Register user | Unique constraint on `email` | Email must be unique by business rule |
| Place an order | Idempotency key | Order ID is auto-generated, no natural key |
| Transfer money | Idempotency key | Transfer ID is auto-generated, retry must not double-transfer |
| Send notification email | Idempotency key | No natural key, retry must not double-send |
| Create warehouse location | Unique constraint on `locationCode` | Location code is a natural identifier |

---

## How idempotency works

The concept: **the client tells the server "this is the same purchase as before" by sending a unique key with every retry.**

```
First attempt:
  Client generates Idempotency-Key = "uuid-A"
  POST /checkout, Idempotency-Key: uuid-A
  → server sees new key, processes, stores response keyed by "uuid-A"
  → returns 200 OK with order data

Network times out before client receives the response.

Retry:
  Client uses the SAME key = "uuid-A"   ← critical
  POST /checkout, Idempotency-Key: uuid-A
  → server sees key exists, replays stored response
  → returns 200 OK with same order data — no second order, no second charge
```

The key thing to internalize: **the client owns the key, not the server.** The client generates a UUID before the first attempt and reuses it on every retry of the same purchase. The server never generates the key — it just checks what the client sent.

---

## The load-bearing part: the unique index

This is the most important mechanical detail in Phase 1. Get this wrong and idempotency does nothing.

### The naive approach (broken)

The first thing most developers write:

```typescript
// looks safe, isn't
const existing = await this.model.findOne({ key });
if (existing) {
  return existing.response; // replay
}
await this.model.create({ key, response: null }); // insert new
// ... process the request
```

This has the **exact same race condition** as the Phase 0 stock bug. Two requests with the same key arrive at the same millisecond. Both run `findOne`, both find nothing, both call `create`. You end up with two records for the same key. The idempotency check did nothing.

This is the read-then-write pattern that we already learned cannot be trusted under concurrency.

### The correct approach

Let the database enforce uniqueness:

```typescript
try {
  await this.model.create({ key, status: 'in-flight' });
  // only ONE request reaches this line — the other throws DuplicateKeyError
  // process the checkout, store the response
} catch (e) {
  if (isDuplicateKeyError(e)) {
    // another request already owns this key
    // either replay its stored response or return 409
  }
}
```

MongoDB's unique index guarantees that only one `insert` with a given key succeeds. The second one throws a `DuplicateKeyError` — not a race, not a maybe, a hard guarantee from the database engine.

### Why this works

The guarantee comes from the database itself, not from application code. It is enforced at the storage engine level (WiredTiger in MongoDB's case). It does not matter:
- How many NestJS instances you run
- How many threads
- How many servers across how many regions

The database is the single arbiter. It serializes the inserts and rejects duplicates.

### What the guarantee covers (and does not)

The unique index closes the gap **at the insert level**. That part is unconditional and reliable.

What it does NOT cover: everything that happens after the insert. Storing the response, marking the key completed, processing the request — those are separate steps. The unique index does not protect them. See "Edge cases" below for what can go wrong after the insert.

---

## Is this MongoDB-specific?

No. Every major database has unique constraints with the same guarantee:

| Database | Mechanism | Error on duplicate |
|---|---|---|
| MongoDB | unique index | `DuplicateKeyError` (code 11000) |
| PostgreSQL | UNIQUE constraint | `UniqueViolation` (SQLSTATE 23505) |
| MySQL | UNIQUE constraint | `ER_DUP_ENTRY` (code 1062) |
| MSSQL | UNIQUE constraint | Violation of UNIQUE KEY constraint |
| SQLite | UNIQUE constraint | `SQLITE_CONSTRAINT_UNIQUE` |

Different error codes, same guarantee: exactly one insert wins, the rest throw an error.

The pattern is not tied to any database. It is tied to the concept of a **unique constraint**, which has existed in relational databases since the 1970s.

### Where SQL databases are stronger

PostgreSQL and MySQL transactions let you combine the idempotency insert with other operations atomically in one shot:

```sql
BEGIN;
  INSERT INTO idempotency_keys (key, status) VALUES ('abc', 'in-flight');
  INSERT INTO orders (product_id, qty) VALUES ('P1', 1);
COMMIT;
-- if either fails, both fail
```

MongoDB can do the same (Phase 3+) but requires a replica set and has more overhead. PostgreSQL transactions are cheaper and more natural for this.

---

## Does the database handle this automatically?

**No. The capability exists in every major database, but you must explicitly configure it — nothing is automatic.**

By default, every database allows duplicate values in any field. You have to declare the constraint yourself.

### How to configure it per database

**MongoDB — add `unique: true` to the index:**
```typescript
// Mongoose schema
@Prop({ required: true, unique: true })  // ← must declare this explicitly
key: string;

// or raw MongoDB driver
db.collection('idempotency_keys').createIndex({ key: 1 }, { unique: true });
```

**PostgreSQL — declare `UNIQUE` on the column or index:**
```sql
CREATE TABLE idempotency_keys (
  key VARCHAR(255) UNIQUE,  -- ← must declare this explicitly
  ...
);
-- or add separately
CREATE UNIQUE INDEX ON idempotency_keys (key);
```

**MySQL / MSSQL / SQLite** — same pattern, syntax differs slightly. Primary keys are the only thing that is automatically unique everywhere.

### You are responsible for

1. **Declaring the constraint explicitly** on the right field
2. **Declaring it before data arrives** — if you add a unique index after duplicate data already exists, the index creation fails
3. **Catching the duplicate key error** in your application and reacting correctly (replay, 409, 422)
4. **Knowing your database's behavior** around NULLs and distributed setups (see gotchas below)

The database enforces it. You configure and consume it.

### Gotchas

**1. NULL handling differs between databases**

What happens when the field is missing or null?

| Database | Behavior |
|---|---|
| PostgreSQL, MSSQL | Multiple NULLs allowed — NULLs are treated as distinct from each other |
| MySQL | Only one NULL allowed per unique index |
| MongoDB | Only one document can have null/missing field — add `sparse: true` to allow multiple |

For idempotency keys this does not matter because the key is always a required UUID. But it matters in other use cases.

**2. Distributed / sharded setups**

When your database is spread across multiple nodes, unique constraint enforcement can get complicated:

- **MongoDB sharded clusters**: unique indexes only work reliably if the shard key is included in the unique index. A unique index on just `key` alone cannot be globally enforced across shards.
- **Distributed SQL** (CockroachDB, Vitess, etc.): each has its own behavior — check their docs.

For this learning project — single-node replica set — this is not a concern. But worth knowing for production at scale.

**3. Transaction isolation levels (separate concern)**

For the unique index trick specifically, isolation level does not matter — the index enforcement happens below the transaction layer. But for other patterns like optimistic locking (Phase 2), the database's default isolation level affects behavior:

| Database | Default isolation level |
|---|---|
| PostgreSQL | READ COMMITTED |
| MySQL | REPEATABLE READ |
| MongoDB | Document-level atomicity (snapshot isolation for multi-document transactions) |
| MSSQL | READ COMMITTED |

---

## The three states

An idempotency key always lives in one of three states. The server's response depends on which state it is in.

### 1. New — never seen this key before

The insert into `idempotency_keys` succeeds. Process the request normally, store the response, return it.

### 2. In-flight — key exists, no response stored yet

Another request is currently processing this key. The duplicate insert fails. Two options for the response:

- **Return 409 Conflict** — "this key is already being processed, retry later" (simpler)
- **Block and poll** until the first request finishes, then replay its response (friendlier to the client, harder to implement correctly)

Recommended: 409. The client retries after a short delay.

### 3. Completed — key exists and response is stored

Return the stored response immediately. Skip all processing. The client should not be able to tell the difference between a real response and a replayed one — same status code, same body.

---

## HTTP status codes

The conventions used by Stripe, Braintree, and most idempotent payment APIs:

| Situation | HTTP Code | Reason |
|---|---|---|
| New key, request succeeds | `200` | Normal success |
| New key, request fails (e.g. out of stock) | `409` or `400` | Normal failure path |
| Completed key — replay | **same as the original** | Client cannot tell it is a replay |
| In-flight key | `409 Conflict` | Already processing, try again later |
| Same key, different body | `422 Unprocessable Entity` | Client misused the key |
| No key sent | `400 Bad Request` | Missing required header |

**Critical rule**: the replay must return the **exact same status code** as the original. If the first request returned `409` (out of stock), the replay must also return `409`, not `200`. This is why you store the entire response object (status + body), not just a "completed" boolean.

---

## Edge cases worth thinking through

### Same key, different body

A client sends `Idempotency-Key: uuid-A` with `{ productId: "P1", qty: 1 }`. Then sends the same key with `{ productId: "P2", qty: 5 }`. This is a client programming error — the key is supposed to identify one specific purchase.

**Detection**: store a hash of the request body alongside the key. On every request, compare the new body's hash to the stored hash. Mismatch → `422 Unprocessable Entity`.

### In-flight crash

```
Request A inserts { key: 'abc', status: 'in-flight' }   ← succeeds
Request A processes the checkout
Request A crashes before storing the response
Request B arrives with key: 'abc'
Request B finds: key exists, status: 'in-flight', no response stored
→ stuck in limbo forever
```

The unique insert succeeded, but the request that owned the key died before completing. Subsequent retries see "in-flight" forever.

**Solutions**:
- **TTL on in-flight records** — after N seconds, the key expires and can be retried
- **Timeout sweep** — a worker marks stale in-flight records as failed
- **Idempotency window** — keys are valid for 24 hours; after that, they can be reclaimed

This is the kind of edge case real payment APIs have entire documentation pages about.

### Webhook idempotency is a separate problem

The HTTP idempotency key (header from the client) and the payment webhook event ID (from the payment provider) are **different concerns** with different stores:

- `idempotency_keys` — keyed by client-supplied UUID, scoped to checkout requests
- `payment_events` — keyed by provider event ID (e.g. Stripe's `evt_xxx`), scoped to webhook deliveries

A single purchase can hit both: the buyer retries the checkout (HTTP idempotency catches it), and Stripe later retries the `payment_intent.succeeded` webhook 5 times (webhook idempotency catches it).

Both use the same unique-index mechanism, but they are independent collections.

---

## Where the code lives

```
POST /checkout
      │
      ▼
┌──────────────────────────────────────┐
│ Idempotency middleware/interceptor   │  ← Phase 1 adds this
│                                       │
│  1. Read Idempotency-Key header       │
│  2. Try insert into idempotency_keys  │  ← unique index does the work
│  3a. New?       → continue            │
│  3b. Duplicate? → check stored state  │
│      - in-flight  → 409               │
│      - completed  → replay response   │
│      - body mismatch → 422            │
└──────────────────────────────────────┘
      │ (only "new" requests reach here)
      ▼
CheckoutService.checkout()             ← unchanged from Phase 0 for now
      │
      ├─ read product, charge payment, decrement stock
      │
      ▼
┌──────────────────────────────────────┐
│ Store response in idempotency_keys   │  ← Phase 1 adds this
│   status: 'completed'                 │
│   response: { ... }                   │
└──────────────────────────────────────┘
      │
      ▼
   return response
```

**Code level**: a NestJS interceptor wraps every `POST /checkout`. The interceptor handles the unique-index dance and either short-circuits (replay/409/422) or lets the request through to the unchanged checkout service.

**Architecture level**: idempotency is a **cross-cutting concern**, not a piece of business logic. It does not care what the endpoint does. The same interceptor will work on any POST that needs to be retry-safe (refunds, transfers, etc.). This is why it lives in middleware, not inside `CheckoutService`.

---

## Data model addition

New collection introduced in Phase 1:

**`idempotency_keys`**

| Field | Type | Notes |
|---|---|---|
| `key` | string | Client-supplied UUID. **Unique index** — the load-bearing part. |
| `requestHash` | string | Hash of the request body. Used to detect "same key, different body". |
| `status` | string | `in-flight` \| `completed` |
| `responseStatus` | number | HTTP status code from the original response (for replay) |
| `responseBody` | object | Original response body (for replay) |
| `createdAt` | Date | **TTL index** — auto-expire after 24h |

Two indexes:
- **Unique** on `key` — enforces idempotency
- **TTL** on `createdAt` — keeps the collection from growing forever

Also new: `payment_events` for webhook idempotency. Same shape, keyed by `provider+eventId` instead of client-supplied UUID. (Webhook handling fully arrives in Phase 3 alongside the reserve/confirm flow.)

---

## Testing strategy for Phase 1

The Phase 1 load test fires **50 requests with the same idempotency key concurrently**. Pass criteria:

- Exactly **1 order** in the database
- Exactly **1 payment** charged (visible by checking the fake provider's call count)
- All 50 responses have the same body (the replays match the original)

A second test fires **50 requests with the same key but different bodies**. Pass criteria: the first one succeeds, the other 49 return `422`.

A third test simulates webhook retries: send the same fake payment webhook event 10 times. Pass criteria: side effects fire exactly once.

---

## What comes after Phase 1

**Phase 2** — fix the oversell. After Phase 1, 100 distinct buyers (each with their own key) can still race for 10 units. Phase 2 introduces the atomic `findOneAndUpdate` pattern that makes the stock check and decrement happen as a single indivisible operation.

Phase 1 + Phase 2 together fix both production bugs: no double charges (idempotency) and no oversell (atomic operations).

---

## How this changes when payment is an external API

Phase 1 as implemented here assumes you own the payment logic (the fake provider in `payments.service.ts`). In production, payment is almost always an external API (Stripe, Omise, etc.).

When payment is external, idempotency splits into three layers:
1. **Your checkout endpoint** — same as Phase 1, `idempotency_keys` collection handles client retries
2. **Your call to the external payment API** — pass your `Idempotency-Key` to their API so they deduplicate your outgoing calls
3. **Their webhooks to you** — providers retry webhooks N times; you deduplicate with a `payment_events` collection (unique index on `provider + eventId`)

The mechanism is identical in all three layers — unique index, try insert, catch duplicate. The enforcement point just moves down the chain.

See [`docs/external-api-patterns.md`](./external-api-patterns.md) for the full breakdown of both scenarios: external payment only, and both payment and stock external.
