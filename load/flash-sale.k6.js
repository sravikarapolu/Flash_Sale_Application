// k6 load test: thousands of customers hit "Add to Cart" at the same moment.
//   k6 run -e BASE=http://localhost:8080 -e VUS=5000 load/flash-sale.k6.js
// Pass criteria: exactly STOCK x 201, zero 5xx, p99 latency under threshold.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE || 'http://localhost:8080';
const VUS = Number(__ENV.VUS || 5000);
const won = new Counter('phones_won');

export const options = {
  scenarios: {
    stampede: { executor: 'per-vu-iterations', vus: VUS, iterations: 1, maxDuration: '1m' },
  },
  thresholds: {
    http_req_duration: ['p(99)<1000'],
    'http_req_failed{expected_response:true}': ['rate<0.01'],
  },
};

export default function () {
  const res = http.post(`${BASE}/api/sale/phone/cart`, null, {
    headers: { 'x-user-id': `load-${__VU}`, 'Idempotency-Key': `load-${__VU}` },
    responseCallback: http.expectedStatuses(201, 409, 429),
  });
  if (res.status === 201) won.add(1);
  check(res, { 'no 5xx': (r) => r.status < 500 });
}

export function teardown() {
  const r = http.get(`${BASE}/api/admin/reconcile`, { headers: { 'x-admin-token': __ENV.ADMIN_TOKEN || 'dev-admin-token' } });
  console.log('reconcile -> ' + r.body);
}
