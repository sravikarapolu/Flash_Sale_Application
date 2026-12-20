'use strict';
// The demo pages show a live "proof" panel: nothing oversold, both stores agree, audit log complete,
// plus the latest allocation decisions. /api/dev/proof is the one read-only endpoint behind it.
const request = require('supertest');
const { build, pad } = require('./helpers');

let t;
afterEach(async () => { if (t) await t.close(); t = null; });
const proof = async () => { await t.svc.inventory.flushAudit(); return request(t.app).get('/api/dev/proof'); };

describe('GET /api/dev/proof', () => {
  test('a fresh sale proves out: nothing sold, nothing waiting, stores agree, empty trail', async () => {
    t = await build({ totalStock: 10 });
    const res = await proof();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 10, available: 10, held: 0, paid: 0, waiting: 0, oversold: 0, storesAgree: true, drift: 0, accounted: true,
      audit: { reservations: 0, logged: 0, missing: 0, ok: true }, trail: [] });
  });

  test('12 customers for 5 units: 5 held, 7 waiting, oversold 0, audit complete, trail newest first', async () => {
    t = await build({ totalStock: 5 });
    await Promise.all(Array.from({ length: 12 }, (_, i) => t.cart(pad(i))));
    const { body } = await proof();
    expect(body).toMatchObject({ total: 5, available: 0, held: 5, paid: 0, waiting: 7, oversold: 0, storesAgree: true, accounted: true });
    expect(body.audit).toMatchObject({ reservations: 5, logged: 5, missing: 0, ok: true });
    expect(body.trail.length).toBeGreaterThanOrEqual(5);
    expect(body.trail.length).toBeLessThanOrEqual(12);
    const ids = body.trail.map((e) => e.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);                      // newest first
    for (const e of body.trail) {
      expect(Object.keys(e).sort()).toEqual(['at', 'event', 'id', 'seq', 'userId']);   // nothing else leaks (no reservation ids, no detail)
      expect(typeof e.at).toBe('string');
    }
    expect(body.trail.filter((e) => e.event === 'RESERVED')).toHaveLength(5);
  });

  test('reports a unit that is paid for as paid, and still oversold 0', async () => {
    t = await build({ totalStock: 2 });
    const a = await t.cart(pad(0)); await t.cart(pad(1));
    const co = await request(t.app).post(`/api/checkout/${a.body.reservationId}`).set({ 'x-user-id': pad(0) }).send();
    await request(t.app).post(`/api/dev/pay/${co.body.paymentId}`).send({});
    const { body } = await proof();
    expect(body).toMatchObject({ held: 1, paid: 1, available: 0, oversold: 0, accounted: true });
    expect(body.trail.map((e) => e.event)).toContain('CONFIRMED');
  });

  test('does not exist when demo routes are off (production)', async () => {
    t = await build({ enableDevRoutes: false });
    expect((await request(t.app).get('/api/dev/proof')).status).toBe(404);
  });
});
