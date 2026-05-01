// Phase 0 — same scenario as phase-0-autocannon.js, written for k6.
//
// Usage:
//   PRODUCT_ID=<id> k6 run loadtests/phase-0.k6.js

import http from 'k6/http';
import { check } from 'k6';

const productId = __ENV.PRODUCT_ID;
if (!productId) {
  throw new Error('Set PRODUCT_ID env var (printed by `npm run seed`).');
}

export const options = {
  vus: 100,
  iterations: 100,
};

export default function () {
  const res = http.post(
    'http://localhost:3000/checkout',
    JSON.stringify({ productId, qty: 1 }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(res, {
    'status 2xx': (r) => r.status >= 200 && r.status < 300,
  });
}
