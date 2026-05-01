# External API Patterns — Idempotency and Race Conditions

This document covers how idempotency and race condition handling changes when parts of the system are owned by external teams or third-party APIs, rather than your own database.

The core shift:
> **You go from database-level guarantees to API-level guarantees. The quality of their API design dictates what guarantees you can achieve.**

---

## Scenario A — Both payment AND stock are external

You call an external payment API and an external stock management API. You do not own either database.

### Idempotency

**If the external API supports idempotency keys (good design):**
You pass your generated UUID to their API on every call. They handle deduplication on their side. Stripe works exactly this way.

```
Your server                    External Payment API
     │  POST /charge                 │
     │  Idempotency-Key: uuid-X ────►│ charges card, stores uuid-X
     │  (network drops)              │
     │  POST /charge (retry)         │
     │  Idempotency-Key: uuid-X ────►│ sees uuid-X → replays, no second charge
```

**If the external API does NOT support idempotency keys (bad design):**
You cannot safely retry. Your options:
1. **Query their API before retrying** — use a "get payment by reference" endpoint to check if the charge already happened
2. **Build a compensation flow** — detect double-charges after the fact and refund
3. **Push back on the other team** — their API is broken by design. Idempotency keys are a standard feature for any payment or mutation API

### Race conditions

You cannot run `findOneAndUpdate` on their database. The race condition handling must happen on their side.

**If their stock API has atomic operations (good design):**
```
POST /stock/reserve   { productId, qty }   → reserves atomically, returns reservationId
POST /stock/confirm   { reservationId }    → converts reservation to sale
POST /stock/release   { reservationId }    → releases (on payment failure)
```
Their reserve endpoint handles the race. Two concurrent calls for the last unit produce one success and one "insufficient stock."

**If their stock API is a naive decrement (bad design):**
```
POST /stock/decrement  { productId, qty }  → decrements and hopes for the best
```
You cannot fix their race from the outside. Your options:
1. **Distributed lock in YOUR database** — acquire a lock in your `locks` collection before calling their API. Serializes all calls to their endpoint. Slow but prevents oversell from your side.
2. **Build your own reservation layer** — track reservations in YOUR database, call their decrement only once after payment confirms. Accept that your layer is your source of truth.
3. **Push back on the other team** — a stock API without atomic reservation is not production-ready.

### The hard truth

| External API quality | What you can achieve |
|---|---|
| Supports idempotency keys + atomic reservation | Full correctness — rely on their guarantees |
| Supports idempotency keys, no reservation | Correct charging, possible stock race |
| No idempotency, no reservation | Must compensate — push back |
| No idempotency, no reservation, no "get by reference" | Flying blind — unacceptable for payments |

---

## Scenario B — You own stock, payment is external

This is the most common real-world setup and the strongest position to be in. You have full control over stock correctness. The external dependency is payment only.

### What you own vs what is external

```
Your system                          External
─────────────────────────────        ─────────────────
products (stock)          ✓
orders                    ✓
stock_reservations        ✓
idempotency_keys          ✓
payment_events            ✓
outbox                    ✓
                                     payment charge      ✗
                                     payment state       ✗
                                     webhook delivery    ✗
```

### Stock race conditions — fully your responsibility

Since you own the stock database, every Phase 2 approach applies directly. Nothing changes.

```typescript
// you own this — full control, no dependency on external API
findOneAndUpdate(
  { _id: productId, stock: { $gte: qty } },
  { $inc: { stock: -qty } },
)
```

The race condition fix is entirely inside your system.

### Idempotency — split across three layers

**Layer 1 — your checkout endpoint (you control)**
Client sends `Idempotency-Key` to your API. You handle it with your `idempotency_keys` collection and unique index. Identical to Phase 1.

**Layer 2 — your call to the external payment API**
When you call their API, pass your idempotency key to them. This prevents double-charging if your outgoing call is retried.

```
Client → POST /checkout
         Idempotency-Key: uuid-X
              │
              ▼
         Your idempotency_keys check       ← Layer 1 (your DB)
              │
              ▼
         POST https://payment-api/charge
         Idempotency-Key: uuid-X           ← Layer 2 (their dedup)
```

**Layer 3 — their webhooks to you (you control)**
External payment providers retry webhooks until they receive a 2xx. You handle deduplication in your own `payment_events` collection with a unique index on `provider + eventId`.

```
External provider → webhook: payment.succeeded  eventId=evt_001
  first delivery   → unique index → insert succeeds → process ✓
  second delivery  → unique index → DuplicateKeyError → return 200 silently ✓
  third delivery   → same → return 200 silently ✓
```

Webhook idempotency is separate from HTTP idempotency. Different collection, different key. The same unique-index mechanism, different concern.

### The recommended checkout flow

```
Client                  Your API               External Payment API
  │                        │                          │
  │  POST /checkout        │                          │
  │  Idem-Key: uuid-X ────►│                          │
  │                        ├─ 1. check idempotency key│
  │                        ├─ 2. atomic reserve stock │
  │                        │     (your DB)            │
  │                        │                          │
  │                        ├─ 3. create payment intent│
  │                        │  Idem-Key: uuid-X ──────►│
  │                        │◄──── { clientSecret } ───│
  │                        │                          │
  │◄── { clientSecret } ───│                          │
  │                        │                          │
  │  (client completes payment on provider's UI)       │
  │                        │                          │
  │                        │◄── webhook: payment.succeeded (retried N times)
  │                        │                          │
  │                        ├─ 4. check payment_events │
  │                        ├─ 5. confirm reservation  │
  │                        ├─ 6. mark order paid      │
  │                        └─ 7. write outbox events  │
  │                              (steps 5-7 in one txn)
  │                        │                          │
  │                        │◄── webhook: payment.failed
  │                        ├─ 4. check payment_events │
  │                        └─ 5. release reservation  │
  │                              restore stock         │
```

### Failure scenarios

| Failure point | What happens | How handled |
|---|---|---|
| Client times out before receiving `clientSecret` | Client retries with same `Idempotency-Key` | Your `idempotency_keys` replays stored response — same reservation, same payment intent |
| Server crashes after reserving stock, before calling payment API | Reservation exists, no payment intent | TTL on reservation auto-releases stock. Client retries → fresh reservation + new intent |
| Your call to external payment API times out | Unknown if charge happened | Retry with same idempotency key — external API deduplicates. If no idem key support, query their "get payment" endpoint |
| Payment succeeds but server crashes before processing webhook | Webhook not processed | Provider retries webhook. Your handler is idempotent — next delivery processes correctly |
| Webhook processed but outbox write fails | Outbox not written | Transaction rolls back — entire webhook handler rolls back. Next webhook delivery retries cleanly |
| Reservation TTL expires while payment still processing | Stock released back to pool | On webhook arrival, check if reservation still exists. If not, re-attempt reserve. If stock gone, cancel and refund |

### Why the outbox matters more here

When payment and stock are in different systems, the consistency challenge is real. After payment succeeds, you need to do multiple things atomically:

- Confirm reservation
- Mark order paid
- Send confirmation email
- Notify warehouse
- Update analytics

**Without outbox**: payment webhook arrives → your server processes → crashes halfway → some side effects happened, some didn't → inconsistent state.

**With outbox**: payment webhook arrives → single transaction commits `{ order: paid, reservation: confirmed, outbox: [email, warehouse, analytics] }` → worker processes each outbox event exactly once → consistent state even on crash.

---

## What shifts vs what stays the same

| Concern | Own both DBs | External payment, own stock | External both |
|---|---|---|---|
| Stock race condition | Your `findOneAndUpdate` | Your `findOneAndUpdate` | Their API's atomicity |
| Checkout idempotency | Your unique index | Your unique index | Your unique index |
| Payment charge idempotency | Your atomic ops | Pass key to their API | Pass key to their API |
| Webhook idempotency | N/A | Your `payment_events` | Your `payment_events` |
| Payment ↔ stock consistency | One transaction | Reservation + outbox | Reservation + outbox + their API contract |
| Guarantee strength | Strong (DB-level) | Strong for stock, API-level for payment | Depends on their design |

---

## The key principle

**The patterns are the same. The enforcement point moves.**

- Idempotency key concept → still applies, key is just passed further down the chain
- Unique constraint → still used in your database for what you own
- Atomic operations → still used for your data; for their data, you rely on their API design
- Outbox pattern → becomes more critical the more external systems are involved

When you do not own a system, you can only be as correct as that system allows. Good external API design (idempotency keys, atomic reservation endpoints) lets you build a correct system on top. Bad external API design forces you to compensate, serialize, or push back.
