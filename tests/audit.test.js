'use strict';
// FR11: customer selection is auditable. Every decision that gives a customer a unit, takes it away,
// hands it on or sells it is written to an append-only log with the time Redis decided it, who it
// concerned and which reservation it was. An audit check proves no reservation lacks an entry.
const request = require('supertest');
const { build, pad } = require('./helpers');
const { createPersistHandlers } = require('../src/persist');

let t;
afterEach(async () => { if (t) await t.close(); t = null; });

const as = (u) => ({ 'x-user-id': u });
const log = async (type) => {
  await t.svc.inventory.flushAudit();
  return (await t.svc.inventory.listAudit({ limit: 1000 })).filter((e) => !type || e.event === type);
};
const checkout = (id, u) => request(t.app).post(`/api/checkout/${id}`).set(as(u)).send();
const pay = (paymentId) => request(t.app).post(`/api/dev/pay/${paymentId}`).send({});

describe('winners', () => {
  test('every winner is logged once with the order Redis decided, and 7 losers are not logged as winners', async () => {
    t = await build({ totalStock: 5 });
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => t.cart(pad(i))));
    const won = res.filter((r) => r.status === 201);
    expect(won).toHaveLength(5);
    const reserved = await log('RESERVED');
    expect(reserved).toHaveLength(5);
    expect(reserved.map((e) => e.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);      // the true decision order, no gaps
    expect(new Set(reserved.map((e) => e.reservationId))).toEqual(new Set(won.map((r) => r.body.reservationId)));
    const byOrder = [...reserved].sort((a, b) => a.seq - b.seq);
    for (let i = 1; i < byOrder.length; i++) expect(byOrder[i].at).toBeGreaterThanOrEqual(byOrder[i - 1].at);
    for (const e of reserved) {
      const row = (await t.db.query('SELECT user_id FROM reservations WHERE id=$1', [e.reservationId])).rows[0];
      expect(e.userId).toBe(row.user_id);
    }
  });

  test('customers put in line are logged once each, however many times they click', async () => {
    t = await build({ totalStock: 2 });
    await Promise.all([pad(0), pad(1)].map((u) => t.cart(u)));
    const losers = [pad(2), pad(3), pad(4), pad(5)];
    await Promise.all(losers.flatMap((u) => [t.cart(u), t.cart(u), t.cart(u)]));
    const waited = await log('WAITLISTED');
    expect(waited.map((e) => e.userId).sort()).toEqual([...losers].sort());
  });
});

describe('what happens to a unit afterwards', () => {
  test('a cancel is logged, and so is the hand-over to the next customer in line, in that order', async () => {
    t = await build({ totalStock: 2 });
    const a = await t.cart(pad(1)); await t.cart(pad(2)); await t.cart(pad(3));          // pad(3) waits
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set(as(pad(1))).send();
    const all = await log();
    const rel = all.find((e) => e.event === 'RELEASED');
    const prom = all.find((e) => e.event === 'PROMOTED');
    expect(rel).toMatchObject({ reservationId: a.body.reservationId, userId: pad(1) });
    expect(rel.detail.status).toBe('CANCELLED');
    expect(prom).toMatchObject({ userId: pad(3) });
    expect(prom.detail.from).toBe(a.body.reservationId);
    expect(rel.id).toBeLessThan(prom.id);
  });

  test('an unpaid cart that expires is logged as EXPIRED', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart(pad(1));
    await t.svc.inventory.expireAllNow();
    const rel = (await log('RELEASED'))[0];
    expect(rel).toMatchObject({ reservationId: a.body.reservationId });
    expect(rel.detail.status).toBe('EXPIRED');
  });

  test('a payment is logged as CONFIRMED', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart(pad(1));
    const o = await checkout(a.body.reservationId, pad(1));
    expect((await pay(o.body.paymentId)).status).toBe(200);
    expect((await log('CONFIRMED')).map((e) => e.reservationId)).toEqual([a.body.reservationId]);
  });
});

describe('a stampede of customers put in line must not starve the winners of database connections', () => {
  test('background audit writes run at most 2 at a time, and still all get written', async () => {
    t = await build({ totalStock: 1 });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const orig = t.db.query.bind(t.db);
    let running = 0, peak = 0;
    t.db.query = async (q, p) => {
      if (/INSERT INTO allocation_log/.test(q) && /WAITLISTED/.test(JSON.stringify(p))) {
        running++; peak = Math.max(peak, running);
        await sleep(25);
        try { return await orig(q, p); } finally { running--; }
      }
      return orig(q, p);
    };
    const res = await Promise.all(Array.from({ length: 41 }, (_, i) => t.cart(pad(i))));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    await t.svc.inventory.flushAudit();
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(1);
    expect((await log('WAITLISTED'))).toHaveLength(40);           // none dropped by the limit
  });
});

describe('the log itself', () => {
  test('replaying a write (a queue retry) adds nothing', async () => {
    t = await build({ totalStock: 5 });
    const h = createPersistHandlers({ db: t.db, metrics: t.metrics, log: { log() {}, error() {}, warn() {} } });
    const job = { id: 'manual-1', sku: t.config.sku, userId: 'manual-user', expiresAt: Date.now() + 60000, at: Date.now(), seq: 99 };
    expect(await h.reserve(job)).toBe('OK');
    expect(await h.reserve(job)).toBe('DUP');
    expect((await log('RESERVED')).filter((e) => e.reservationId === 'manual-1')).toHaveLength(1);
    await h.audit({ key: 'k-1', at: Date.now(), sku: t.config.sku, event: 'WAITLISTED', userId: 'x' });
    await h.audit({ key: 'k-1', at: Date.now(), sku: t.config.sku, event: 'WAITLISTED', userId: 'x' });
    expect((await log('WAITLISTED')).filter((e) => e.userId === 'x')).toHaveLength(1);
  });

  test('the audit check passes when every reservation has an entry and names the ones that do not', async () => {
    t = await build({ totalStock: 5 });
    const made = [];
    for (let i = 0; i < 3; i++) made.push((await t.cart(pad(i))).body.reservationId);
    await t.svc.inventory.flushAudit();
    let r = await t.svc.inventory.reconcile();
    expect(r.audit).toMatchObject({ reservations: 3, logged: 3, missing: [], ok: true });
    await t.db.query(`DELETE FROM allocation_log WHERE event='RESERVED' AND reservation_id=$1`, [made[1]]);
    r = await t.svc.inventory.reconcile();
    expect(r.audit.ok).toBe(false);
    expect(r.audit.missing).toEqual([made[1]]);
    expect(r.invariantOk).toBe(true);                                                     // the stock books are still right
  });

  test('it can be read over HTTP: the dev route freely, the admin route only with the token', async () => {
    t = await build({ totalStock: 3 });
    await t.cart(pad(1)); await t.cart(pad(2));
    await t.svc.inventory.flushAudit();
    const dev = await request(t.app).get('/api/dev/audit');
    expect(dev.status).toBe(200);
    expect(dev.body.events.filter((e) => e.event === 'RESERVED')).toHaveLength(2);
    expect(dev.body.events[0]).toEqual(expect.objectContaining({ id: expect.any(Number), at: expect.any(String), event: 'RESERVED', userId: expect.any(String), reservationId: expect.any(String) }));
    expect((await request(t.app).get('/api/admin/audit')).status).toBe(403);
    const adm = await request(t.app).get('/api/admin/audit').set('x-admin-token', t.config.adminToken);
    expect(adm.status).toBe(200);
    expect(adm.body.events).toHaveLength(dev.body.events.length);
    const page = await request(t.app).get(`/api/admin/audit?after=${dev.body.events[0].id}&limit=1`).set('x-admin-token', t.config.adminToken);
    expect(page.body.events).toHaveLength(1);
    expect(page.body.events[0].id).toBeGreaterThan(dev.body.events[0].id);
  });
});
