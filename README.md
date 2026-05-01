# payment-idem-race

Learning project for **idempotency** and **race conditions** in a payment + stock flow. NestJS + MongoDB.

See [PLAN.md](./PLAN.md) for the full phased plan.

## Prerequisites

- Node 20+
- Docker (for MongoDB replica set)
- Optional: [k6](https://k6.io/docs/getting-started/installation/) — for the k6-based load tests. autocannon is included as an npm dep, so you can skip k6 if you want.

## Quick start (Phase 0 — see the bug)

```bash
# 1. start mongo (single-node replica set; required for Phase 3+ transactions/change streams)
docker compose up -d

# 2. install deps
npm install

# 3. seed one product with stock=10. Note the PRODUCT_ID printed.
npm run seed

# 4. start the api
npm run start:dev

# 5. in another terminal, hammer it with 100 concurrent buys
PRODUCT_ID=<id-from-seed> node loadtests/phase-0-autocannon.js
# or, if k6 is installed:
PRODUCT_ID=<id-from-seed> k6 run loadtests/phase-0.k6.js

# 6. observe the bug
docker compose exec mongo mongosh payment_idem_race \
  --eval "db.products.find().pretty()" \
  --eval "print('paid orders:', db.orders.countDocuments({status:'paid'}))"
```

You should see:

- Stock value **below zero** (oversell).
- More than 10 **paid** orders for a product that only had 10 units.

That is the bug Phases 1–5 exist to fix. See [PLAN.md](./PLAN.md).

## Project layout

```
src/
  main.ts
  app.module.ts
  products/         # catalog + stock
  orders/           # order persistence
  payments/         # fake payment provider
  checkout/         # the endpoint we evolve through every phase
  seed.ts           # seeds one product with stock=10
loadtests/
  phase-0-autocannon.js
  phase-0.k6.js
docker-compose.yml
PLAN.md             # the full plan
```

## Resetting between runs

```bash
# wipe the db and reseed
docker compose exec mongo mongosh payment_idem_race --eval "db.dropDatabase()"
npm run seed
```

## Common gotcha

The Mongo container is started as a **single-node replica set** (not standalone). The healthcheck initiates the replica set on first boot. If `npm run seed` hangs, wait ~10s for the healthcheck to complete, or check:

```bash
docker compose logs mongo
docker compose exec mongo mongosh --eval "rs.status()"
```
