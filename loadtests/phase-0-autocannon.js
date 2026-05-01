// Phase 0 — fire 100 concurrent buys against a product with stock=10.
// Expected outcome: oversell (more than 10 paid orders, stock goes negative).
//
// Usage:
//   1. docker compose up -d
//   2. npm install
//   3. npm run seed              # prints PRODUCT_ID
//   4. npm run start:dev         # in another terminal
//   5. PRODUCT_ID=<id> node loadtests/phase-0-autocannon.js

const autocannon = require('autocannon');

const productId = process.env.PRODUCT_ID;
if (!productId) {
  console.error('Set PRODUCT_ID env var (printed by `npm run seed`).');
  process.exit(1);
}

const instance = autocannon(
  {
    url: 'http://localhost:3000/checkout',
    connections: 100,
    amount: 100,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ productId, qty: 1 }),
  },
  (err, result) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    console.log('');
    console.log('Now check Mongo:');
    console.log('  docker compose exec mongo mongosh payment_idem_race \\');
    console.log('    --eval "db.products.find().pretty()" \\');
    console.log('    --eval "print(\'paid orders:\', db.orders.countDocuments({status:\\"paid\\"}))"');
  },
);

autocannon.track(instance);
