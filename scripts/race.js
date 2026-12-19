'use strict';
// The exact scenario from the problem statement against a RUNNING server:
// N customers click "Add to Cart" at the same instant.
//   node scripts/race.js [users=20] [baseUrl=http://localhost:3000]
const users = Number(process.argv[2] || 20);
const base = process.argv[3] || 'http://localhost:3000';

(async () => {
  const fire = (i) => fetch(`${base}/api/sale/phone/cart`, {
    method: 'POST',
    headers: { 'x-user-id': `racer${i}`, 'Idempotency-Key': `race-${Date.now()}-${i}` },
  }).then(async (r) => ({ user: `racer${i}`, status: r.status, body: await r.json().catch(() => null) }))
    .catch(() => ({ user: `racer${i}`, status: 0, body: null }));

  console.log(`Firing ${users} simultaneous requests...`);
  const t0 = performance.now();
  const results = await Promise.all(Array.from({ length: users }, (_, i) => fire(i)));
  const ms = (performance.now() - t0).toFixed(0);

  const got = results.filter((r) => r.status === 201);
  const rejected = results.filter((r) => r.status === 409);
  const other = results.filter((r) => ![201, 409].includes(r.status)); // e.g. 429 from the edge throttle
  console.log(`done in ${ms} ms`);
  console.log(`  got a phone : ${got.length}  -> ${got.map((r) => r.user).join(', ')}`);
  console.log(`  sold out    : ${rejected.length}`);
  if (other.length) console.log(`  other       : ${other.length}`, [...new Set(other.map((r) => r.status))]);

  await new Promise((r) => setTimeout(r, 1500)); // let the queue persist
  const r = await fetch(`${base}/api/admin/reconcile`, {
    headers: { 'x-admin-token': process.env.ADMIN_TOKEN || 'dev-admin-token' },
  });
  if (r.headers.get('content-type')?.includes('json')) console.log('reconcile:', await r.json());
  else console.log('reconcile: admin routes are not exposed through the edge proxy (by design)');
})();
