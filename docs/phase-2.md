# Phase 2 — Race Condition Fixes (Design & Knowledge)

This document captures the design and reasoning for Phase 2 **before implementation**. Phase 2 fixes the oversell bug that Phase 0 demonstrated and Phase 1 left untouched.

---

## What Phase 2 fixes

The **oversell** problem.

After Phase 1, 100 distinct buyers each with their own unique idempotency key can still race for 10 units of stock. Idempotency only checks "have I seen this key before?" — it has no knowledge of stock or other buyers. All 100 keys are new, all 100 requests are processed, stock goes negative.

Phase 2 makes that impossible: no matter how many concurrent buyers hit the endpoint, exactly the number of units available succeed and the rest are cleanly rejected.

---

## What Phase 2 does NOT fix

Phase 2 does not fix the **double-charge** problem — that was Phase 1.
Phase 2 also does not decouple payment from stock decrement — that is Phase 3 (reserve/confirm).

After Phase 2, if the payment succeeds but the server crashes before the stock is decremented, you have an inconsistent state. That reliability problem is fixed in Phase 4 (outbox pattern).

---

## The three approaches

Phase 2 implements all three approaches so you can feel the tradeoffs. Each is a valid tool for a specific situation. The key is knowing which one fits which problem.

### Approach 1 — Atomic conditional update

```typescript
const result = await model.findOneAndUpdate(
  { _id: id, stock: { $gte: qty } },  // find AND check — one operation
  { $inc: { stock: -qty } },          // decrement inside the database
  { returnDocument: 'after' },
);
if (!result) return { error: 'out_of_stock' };  // clean reject, no retry needed
```

The find, the check, and the update happen as one indivisible database operation. No gap, no race.

### Approach 2 — Optimistic locking

```typescript
// step 1: read current state
const product = await model.findById(id);
const oldVersion = product.version;  // e.g. version = 5

// step 2: compute changes in application code

// step 3: write — only succeeds if nobody else wrote between step 1 and step 3
const result = await model.findOneAndUpdate(
  { _id: id, version: oldVersion },                   // version must still match
  { $set: { name: 'New Name' }, $inc: { version: 1 } } // bump version on write
);
if (!result) // version changed — conflict — retry with fresh read
```

No locks. Reads are free. Writes check the version and fail if someone else wrote first. Must retry on conflict with a bounded loop.

### Approach 3 — Pessimistic locking (transactions)

```typescript
const session = await mongoose.startSession();
session.startTransaction();
try {
  const product = await model.findById(id).session(session);
  if (product.stock < qty) throw new Error('out_of_stock');
  await model.updateOne({ _id: id }, { $inc: { stock: -qty } }).session(session);
  await Order.create([{ productId: id, qty }], { session });
  await session.commitTransaction();
} catch (e) {
  await session.abortTransaction();
  // retry on TransientTransactionError / WriteConflict
  throw e;
} finally {
  session.endSession();
}
```

MongoDB holds document locks for the duration of the transaction. All operations inside either all succeed or all fail. Must retry on `WriteConflict` and `TransientTransactionError` — these are not bugs, they are the API.

---

## When to use which approach

### Use atomic conditional update when:
- The operation touches **one document**
- The condition and the update are **simple enough to express in one MongoDB command**
- Contention is **high** — many concurrent writers hitting the same document

```
Stock decrement for buyers      → { stock: { $gte: qty } } + { $inc: { stock: -qty } }
Claim an available slot         → { status: 'open' } + { $set: { status: 'taken' } }
Flash sale first 100 people     → { claimedCount: { $lt: 100 } } + { $inc: { claimedCount: 1 } }
Status transition (A → B)       → { status: 'pending' } + { $set: { status: 'processing' } }
```

This is the **default first choice** for single-document races. No retry logic needed — a `null` result means the condition failed, reject the request cleanly.

---

### Use optimistic locking when:
- The operation touches **one document**
- The modification logic is **too complex to express as a single MongoDB command** — you need to read, compute in application code, then write back
- Contention is **low to medium** — conflicts are the exception, not the rule

```
Employee edits product details    → reads product, changes any fields, writes back with version check
User updates their profile        → reads profile, modifies nested fields, writes back
Config object with complex logic  → reads, applies business rules in JS, writes back
```

**The tradeoff**: under high contention, many requests conflict and must retry, creating a livelock risk. You must cap the retry loop (e.g. max 3 retries then return a failure response).

**Rule of thumb**: if more than ~20% of writes would conflict, optimistic locking is the wrong tool — switch to atomic conditional or transactions.

---

### Use pessimistic locking (transactions) when:
- The operation must touch **multiple documents atomically**
- Partial success is not acceptable — either everything succeeds or nothing does
- You cannot reduce the problem to a single-document operation

```
Checkout Phase 3+:
  reserve stock + create order + write outbox event
  → all three must succeed or none of them should

Bank transfer:
  debit account A + credit account B
  → cannot debit without crediting

Order fulfilment:
  mark order shipped + decrement warehouse stock + create shipment record
  → must be atomic
```

**The tradeoff**: MongoDB transactions hold document locks for their duration. Under high contention, requests queue up and throughput drops. Must also retry on `WriteConflict` / `TransientTransactionError`.

---

## Decision flow

```
Is the race on one document or multiple?
          │
          ├─ Multiple documents, must be atomic
          │     → Pessimistic (transaction)
          │
          └─ Single document
                │
                ├─ Can the condition + update be expressed in one MongoDB command?
                │     → Yes → Atomic conditional update   (reach for this first)
                │
                └─ No — need to read, compute in app code, write back
                          │
                          ├─ Contention low/medium (conflicts are rare)?
                          │     → Optimistic locking
                          │
                          └─ Contention high (conflicts are frequent)?
                                → Reconsider the data model,
                                  or use pessimistic (transaction)
```

---

## Comparison table

| Approach | Document scope | Condition complexity | Contention | Retry needed |
|---|---|---|---|---|
| Atomic conditional update | Single | Simple — fits in one command | Any, handles high well | No — null = clean reject |
| Optimistic locking | Single | Complex — needs app-side logic | Low to medium | Yes — bounded retry loop |
| Pessimistic (transaction) | Multiple | Any | Medium (high = slow) | Yes — on WriteConflict |

---

## Applied to this project

| Scenario | Approach | Why |
|---|---|---|
| Stock decrement for buyers (this phase) | Atomic conditional | Single doc, simple condition, high contention |
| Employee edits product details (this phase) | Optimistic locking | Single doc, complex edit, low contention |
| Checkout: stock + order + outbox (Phase 3) | Transaction | Multiple docs, must be atomic |
| Distributed flash-sale counter (Phase 5) | Atomic conditional | Single doc counter, very high contention |

---

## Data model changes in Phase 2

No new collections. Changes are to existing documents:

**`products`** — add `version` field for optimistic locking:
```typescript
@Prop({ default: 0 })
version: number;
```

The `stock` field already exists from Phase 0. The `version` field is only needed for the optimistic locking approach — atomic conditional update and transactions do not require it.

---

## Testing strategy for Phase 2

Same load test as Phase 0 — 100 concurrent buyers for stock=10 — but now the expected outcome is correct:

| Metric | Phase 0 (broken) | Phase 2 (fixed) |
|---|---|---|
| Paid orders | 96 | Exactly 10 |
| Final stock | Negative | Exactly 0 |
| Rejected requests | ~4 | Exactly 90 |

Run each approach separately and compare results. All three should produce the same correct outcome — the differences are in throughput, retry complexity, and code clarity, not correctness.

**Autocannon:**
```bash
PRODUCT_ID=<id> node loadtests/phase-2-autocannon.js
```

**k6:**
```bash
PRODUCT_ID=<id> k6 run loadtests/phase-2.k6.js
```

---

## What comes after Phase 2

Phase 1 + Phase 2 together make the system correct for the two core bugs. But correctness does not mean reliability. Two failure scenarios remain:

1. **Payment succeeds but server crashes before stock is decremented** — inconsistent state
2. **Stock is decremented but the buyer abandons checkout before paying** — stock is held forever

Phase 3 (reserve/confirm) and Phase 4 (outbox) address these.

---

## How this changes when stock is external

Phase 2 as implemented here assumes you own the stock database — which gives you full control. All three approaches (atomic conditional, optimistic locking, transactions) work because you write directly to your own MongoDB.

If stock is owned by an external team and exposed as an API, you lose that control:

- You cannot run `findOneAndUpdate` on their database
- You can only make HTTP calls and trust their response
- Race condition correctness depends entirely on their API design
  - If they expose an atomic reservation endpoint → use it, correctness is their responsibility
  - If they expose only a naive decrement → you must serialize calls via a distributed lock in YOUR database, or build your own reservation layer on top

**The key insight**: owning your own stock database is the strongest position. When stock is external, you are only as correct as their API allows.

See [`docs/external-api-patterns.md`](./external-api-patterns.md) for the full breakdown of how both idempotency and race condition handling change across different ownership scenarios.
