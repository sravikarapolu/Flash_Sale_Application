'use strict';
const request = require('supertest');
const { build, pad } = require('./helpers');

let t;
afterEach(async () => { if (t) await t.close(); t = null; });

const tally = (responses) => responses.reduce((a, r) => {
  const k = r.status; a[k] = (a[k] || 0) + 1; return a;
}, {});

describe('allocation correctness (Q1-Q4)', () => {
  test('20 customers click at the same instant: exactly 10 get a phone, 10 see SOLD_OUT', async () => {
    t = await build({ totalStock: 10 });
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => t.cart(pad(i))));
    expect(tally(res)).toEqual({ 201: 10, 409: 10 });

    const winners = res.filter((r) => r.status === 201).map((r) => r.body.reservationId);
    expect(new Set(winners).size).toBe(10); // 10 distinct reservations

    expect(await t.svc.inventory.stockLeft()).toBe(0);
    await t.drain();
    const rec = await t.svc.inventory.reconcile();
    expect(rec).toMatchObject({ redisStock: 0, dbAvailable: 0, heldInRedis: 10, drift: 0, invariantOk: true });
  });

  test('1,000 simultaneous customers, 10 units: still exactly 10, never oversold', async () => {
    t = await build({ totalStock: 10 });
    const res = await Promise.all(Array.from({ length: 1000 }, (_, i) => t.cart(pad(i))));
    const c = tally(res);
    expect(c[201]).toBe(10);
    expect(c[409]).toBe(990);
    expect(await t.svc.inventory.stockLeft()).toBe(0);
    await t.drain();
    const { rows } = await t.db.query('SELECT COUNT(*)::int AS n FROM reservations');
    expect(rows[0].n).toBe(10);
  });

  test('one phone per customer: double-click / retry returns the same reservation', async () => {
    t = await build({ totalStock: 10 });
    const rs = await Promise.all([t.cart('alice'), t.cart('alice'), t.cart('alice')]);
    const created = rs.filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    const ids = new Set(rs.map((r) => r.body.reservationId));
    expect(ids.size).toBe(1);
    expect(await t.svc.inventory.stockLeft()).toBe(9); // only one unit consumed
  });

  test('Idempotency-Key replays the original answer without touching stock again', async () => {
    t = await build({ totalStock: 10 });
    const a = await t.cart('bob', { 'Idempotency-Key': 'k1' });
    const b = await t.cart('bob', { 'Idempotency-Key': 'k1' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.reservationId).toBe(a.body.reservationId);
    expect(await t.svc.inventory.stockLeft()).toBe(9);
  });

  test('sale not started yet => 425, stock untouched', async () => {
    t = await build({ saleStartAt: Date.now() + 60_000 });
    const r = await t.cart('early-bird');
    expect(r.status).toBe(425);
    expect(await t.svc.inventory.stockLeft()).toBe(10);
  });
});

describe('abandoned carts (Q5)', () => {
  test('unpaid hold expires and the unit is handed to the waiting customer automatically', async () => {
    t = await build({ totalStock: 1, holdTtlSec: 0.05 });
    const first = await t.cart('slowpoke');
    expect(first.status).toBe(201);
    const lost = await t.cart('next-in-line');
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject({ waitlisted: true, waitlistPosition: 1 });

    await new Promise((r) => setTimeout(r, 120)); // let the hold lapse
    expect(await t.svc.inventory.sweepExpired()).toBe(1);

    // no click needed: the waiting customer now holds the unit
    const me = await request(t.app).get('/api/sale/phone/me').set('x-user-id', 'next-in-line');
    expect(me.body.state).toBe('HELD');
    const second = await t.cart('next-in-line'); // a later click just returns the same hold
    expect(second.status).toBe(200);
    expect(second.body.reservationId).toBe(me.body.reservationId);
    // the slowpoke's old reservation is EXPIRED, not usable
    const old = await request(t.app).get(`/api/reservations/${first.body.reservationId}`).set('x-user-id', 'slowpoke');
    expect(old.body.status).toBe('EXPIRED');

    await t.drain();
    const rec = await t.svc.inventory.reconcile();
    expect(rec).toMatchObject({ redisStock: 0, dbAvailable: 0, drift: 0, invariantOk: true });
    expect(rec.reservationsByStatus).toMatchObject({ EXPIRED: 1, HELD: 1 });
  });

  test('sweeper never releases the same unit twice', async () => {
    t = await build({ totalStock: 1, holdTtlSec: 0.05 });
    await t.cart('a');
    await new Promise((r) => setTimeout(r, 120));
    const [x, y] = await Promise.all([t.svc.inventory.sweepExpired(), t.svc.inventory.sweepExpired()]);
    expect(x + y).toBe(1);
    expect(await t.svc.inventory.stockLeft()).toBe(1); // not 2
  });

  test('customer cancels cart: unit goes straight to the waiting customer', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('quitter');
    expect((await t.cart('waiting')).status).toBe(409);
    const del = await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'quitter');
    expect(del.body.released).toBe(true);
    const me = await request(t.app).get('/api/sale/phone/me').set('x-user-id', 'waiting');
    expect(me.body.state).toBe('HELD');
  });

  test('cancel with nobody waiting returns the unit to public stock', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('solo');
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'solo');
    expect(await t.svc.inventory.stockLeft()).toBe(1);
    expect((await t.cart('anyone')).status).toBe(201);
  });

  test("cannot touch someone else's reservation", async () => {
    t = await build();
    const a = await t.cart('owner');
    const r = await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'mallory');
    expect(r.status).toBe(404);
  });
});

describe('checkout & payment webhook', () => {
  const checkout = (t, id, user) =>
    request(t.app).post(`/api/checkout/${id}`).set('x-user-id', user).send();

  const webhook = (t, payload, goodSig = true) => {
    const body = JSON.stringify(payload);
    return request(t.app).post('/api/webhooks/payment')
      .set('content-type', 'application/json')
      .set('x-signature', goodSig ? t.svc.sign(body) : 'deadbeef')
      .send(body);
  };

  test('happy path: cart -> checkout at server price -> signed webhook -> PAID, unit stays sold', async () => {
    t = await build({ totalStock: 1 });
    const c = await t.cart('carol');
    const o = await checkout(t, c.body.reservationId, 'carol');
    expect(o.status).toBe(201);
    expect(o.body.amount).toBe(10000); // 50% off ₹20,000, decided by the server

    const w = await webhook(t, { eventId: 'e1', paymentId: o.body.paymentId, status: 'success' });
    expect(w.body.outcome).toBe('PAID');

    await t.drain();
    const rec = await t.svc.inventory.reconcile();
    expect(rec).toMatchObject({ redisStock: 0, confirmedInDb: 1, heldInRedis: 0, invariantOk: true });

    // a sweep never takes a paid unit back
    expect(await t.svc.inventory.sweepExpired()).toBe(0);
  });

  test('checkout is idempotent (same pending order returned)', async () => {
    t = await build();
    const c = await t.cart('dave');
    const a = await checkout(t, c.body.reservationId, 'dave');
    const b = await checkout(t, c.body.reservationId, 'dave');
    expect(b.body.paymentId).toBe(a.body.paymentId);
  });

  test('duplicate webhook delivery is ignored', async () => {
    t = await build();
    const c = await t.cart('erin');
    const o = await checkout(t, c.body.reservationId, 'erin');
    const evt = { eventId: 'dup-1', paymentId: o.body.paymentId, status: 'success' };
    expect((await webhook(t, evt)).body.outcome).toBe('PAID');
    expect((await webhook(t, evt)).body.outcome).toBe('DUPLICATE_EVENT');
  });

  test('forged webhook (bad signature) is rejected', async () => {
    t = await build();
    const r = await webhook(t, { eventId: 'x', paymentId: 'pay_x', status: 'success' }, false);
    expect(r.status).toBe(401);
  });

  test('payment arrives after hold expired => automatic refund, unit not double-sold', async () => {
    t = await build({ totalStock: 1 });        // normal hold time: a 0.5 s timer raced the checkout call on a busy machine
    const c = await t.cart('frank');
    const o = await checkout(t, c.body.reservationId, 'frank');
    expect(o.status).toBe(201);
    await t.svc.inventory.expireAllNow();      // the hold runs out, exactly as the sweeper would do it
    expect((await t.cart('grace')).status).toBe(201); // unit went to someone else

    const w = await webhook(t, { eventId: 'late-1', paymentId: o.body.paymentId, status: 'success' });
    expect(w.body.outcome).toBe('REFUNDED_LATE_PAYMENT');
    const { rows } = await t.db.query('SELECT status FROM orders WHERE payment_id=$1', [o.body.paymentId]);
    expect(rows[0].status).toBe('REFUNDED');
  });

  test('failed payment keeps the hold so the customer can retry', async () => {
    t = await build({ totalStock: 1 });
    const c = await t.cart('heidi');
    const o = await checkout(t, c.body.reservationId, 'heidi');
    expect((await webhook(t, { eventId: 'f1', paymentId: o.body.paymentId, status: 'failed' })).body.outcome)
      .toBe('PAYMENT_FAILED');
    const again = await checkout(t, c.body.reservationId, 'heidi');
    expect(again.status).toBe(201);
    expect(again.body.paymentId).not.toBe(o.body.paymentId);
  });
});

describe('protection (Q6)', () => {
  test('per-user rate limit returns 429', async () => {
    t = await build({ rateLimitPerUser: 3 });
    const res = [];
    for (let i = 0; i < 6; i++) res.push((await t.cart('spammer')).status);
    expect(res.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
  });

  test('requests without identity are rejected', async () => {
    t = await build();
    const r = await request(t.app).post('/api/sale/phone/cart').send();
    expect(r.status).toBe(401);
  });

  test('sold-out fast path answers without touching the reserve script', async () => {
    t = await build({ totalStock: 1 });
    await t.cart('winner');
    await t.cart('loser1'); // sets the sold-out flag
    const before = await t.metrics.registry.getSingleMetricAsString('flashsale_reserve_total');
    const r = await t.cart('loser2');
    expect(r.status).toBe(409);
    const after = await t.metrics.registry.getSingleMetricAsString('flashsale_reserve_total');
    expect(after).toContain('sold_out_fast');
    expect(before).not.toEqual(after);
  });

  test('DB oversell guard refuses even if Redis were wrong (customer is told SOLD_OUT, not "reserved")', async () => {
    t = await build({ totalStock: 1 });
    await t.cart('p1');
    // corrupt Redis: pretend there is stock again, so a 2nd customer wins in Redis
    await t.redis.set(t.svc.inventory.keys.stock, '1');
    t.svc.inventory.state.soldOut = false;
    const r = await t.cart('p2');
    expect(r.status).toBe(409); // write-through: Postgres refused BEFORE we said "reserved"
    const { rows } = await t.db.query(`SELECT status FROM reservations WHERE user_id='p2'`);
    expect(rows[0].status).toBe('REJECTED');
    const { rows: inv } = await t.db.query('SELECT available FROM inventory');
    expect(inv[0].available).toBe(0); // never negative
    // and p2 holds nothing in Redis
    expect((await t.svc.inventory.myStatus('p2')).state).not.toBe('HELD');
  });

  test('/metrics and reconcile endpoints work', async () => {
    t = await build();
    await t.cart('z');
    const m = await request(t.app).get('/metrics');
    expect(m.text).toContain('flashsale_reserve_total');
    const forbidden = await request(t.app).get('/api/admin/reconcile');
    expect(forbidden.status).toBe(403);
    const ok = await request(t.app).get('/api/admin/reconcile').set('x-admin-token', t.config.adminToken);
    expect(ok.status).toBe(200);
  });
});

describe('queue redelivery', () => {
  test('a reserve job delivered twice decrements Postgres stock once', async () => {
    const { createPersistHandlers } = require('../src/persist');
    t = await build({ totalStock: 5 });
    const h = createPersistHandlers({ db: t.db, metrics: t.metrics, log: { error() {}, log() {} } });
    const job = { id: 'r-1', sku: 'phone', userId: 'u1', expiresAt: Date.now() + 1000 };
    await h.reserve(job);
    await h.reserve(job); // at-least-once delivery
    const { rows } = await t.db.query('SELECT available FROM inventory');
    expect(rows[0].available).toBe(4);
  });
});

describe('winner who reloads after sell-out', () => {
  test('gets their own reservation back, not SOLD_OUT', async () => {
    t = await build({ totalStock: 1 });
    const win = await t.cart('champ');
    await t.cart('loser'); // flips the sold-out flag
    expect(t.svc.inventory.state.soldOut).toBe(true);
    const again = await t.cart('champ');
    expect(again.status).toBe(200);
    expect(again.body.alreadyReserved).toBe(true);
    expect(again.body.reservationId).toBe(win.body.reservationId);
  });
});

describe('demo reset', () => {
  test('reset restores full stock and lets everyone try again', async () => {
    t = await build({ totalStock: 3 });
    await Promise.all(Array.from({ length: 5 }, (_, i) => t.cart(pad(i))));
    expect(await t.svc.inventory.stockLeft()).toBe(0);
    const r = await request(t.app).post('/api/dev/reset').send();
    expect(r.body).toEqual({ ok: true, stock: 3 });
    const again = await Promise.all(Array.from({ length: 5 }, (_, i) => t.cart(pad(i))));
    expect(again.filter((x) => x.status === 201)).toHaveLength(3);
    await t.drain();
    expect((await t.svc.inventory.reconcile()).invariantOk).toBe(true);
  });
});

describe('one more customer than stock (11 users, 10 phones)', () => {
  test('exactly 10 win and exactly 1 is told SOLD_OUT, every time', async () => {
    for (let round = 0; round < 25; round++) { // repeat: a race bug would show up only sometimes
      t = await build({ totalStock: 10 });
      const res = await Promise.all(Array.from({ length: 11 }, (_, i) => t.cart(pad(i))));
      expect(tally(res)).toEqual({ 201: 10, 409: 1 });
      expect(await t.svc.inventory.stockLeft()).toBe(0);
      await t.close(); t = null;
    }
  });
});

describe('waitlist: the 11th customer', () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const me = (t, u) => request(t.app).get('/api/sale/phone/me').set('x-user-id', u).then((r) => r.body);

  test('11 users, 10 phones: #11 waits, and gets the first unit that frees up', async () => {
    t = await build({ totalStock: 10, holdTtlSec: 0.3 });
    const res = await Promise.all(Array.from({ length: 11 }, (_, i) => t.cart(pad(i))));
    const loser = res.findIndex((r) => r.status === 409);
    const loserId = pad(loser);
    expect(res.filter((r) => r.status === 201)).toHaveLength(10);
    expect(await me(t, loserId)).toMatchObject({ state: 'WAITING', position: 1 });

    // nobody pays: all 10 holds expire; the unit goes to #11, the rest go back to stock
    await sleep(400);
    expect(await t.svc.inventory.sweepExpired()).toBe(10);
    expect((await me(t, loserId)).state).toBe('HELD');
    expect(await t.svc.inventory.stockLeft()).toBe(9); // 10 freed - 1 handed to the waiter

    await t.drain();
    expect(await t.svc.inventory.reconcile()).toMatchObject({ drift: 0, invariantOk: true });
  });

  test('strict first-come-first-served among waiters', async () => {
    t = await build({ totalStock: 2, holdTtlSec: 600 });
    const a = await t.cart('w-a'); const b = await t.cart('w-b'); // hold both units
    for (const u of ['c1', 'c2', 'c3', 'c4']) await t.cart(u);   // queue in this order
    expect((await me(t, 'c3')).position).toBe(3);

    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'w-a');
    await request(t.app).delete(`/api/reservations/${b.body.reservationId}`).set('x-user-id', 'w-b');
    expect((await me(t, 'c1')).state).toBe('HELD');
    expect((await me(t, 'c2')).state).toBe('HELD');
    expect(await me(t, 'c3')).toMatchObject({ state: 'WAITING', position: 1 }); // moved up
    expect((await me(t, 'c4')).position).toBe(2);
  });

  test('a promoted customer who also ignores it passes the unit on to the next in line', async () => {
    t = await build({ totalStock: 1, holdTtlSec: 0.1 });
    const p1 = await t.cart('p1'); await t.cart('p2'); await t.cart('p3');
    await sleep(150); await t.svc.inventory.sweepExpired();   // p1 expires -> p2
    expect((await me(t, 'p2')).state).toBe('HELD');
    await sleep(150); await t.svc.inventory.sweepExpired();   // p2 expires -> p3
    expect((await me(t, 'p3')).state).toBe('HELD');
    const old = await request(t.app).get(`/api/reservations/${p1.body.reservationId}`).set('x-user-id', 'p1');
    expect(old.body.status).toBe('EXPIRED');
    expect((await me(t, 'p1')).state).toBe('NONE'); // no hold, not in line
  });

  test('a promoted customer can check out and pay', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('holder'); await t.cart('lucky');
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'holder');
    const mine = await me(t, 'lucky');
    const o = await request(t.app).post(`/api/checkout/${mine.reservationId}`).set('x-user-id', 'lucky').send();
    expect(o.status).toBe(201);
    const pay = await request(t.app).post(`/api/dev/pay/${o.body.paymentId}`).send({});
    expect(pay.body.outcome).toBe('PAID');
  });

  test('someone who leaves the line is skipped', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('owner'); await t.cart('quits'); await t.cart('stays');
    await request(t.app).delete('/api/sale/phone/waitlist').set('x-user-id', 'quits');
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'owner');
    expect((await me(t, 'stays')).state).toBe('HELD');
    expect((await me(t, 'quits')).state).toBe('NONE');
  });

  test('10 winners cancel at once while 30 wait: exactly 10 promoted, never oversold', async () => {
    t = await build({ totalStock: 10 });
    const first = await Promise.all(Array.from({ length: 10 }, (_, i) => t.cart(pad(i))));
    await Promise.all(Array.from({ length: 30 }, (_, i) => t.cart(pad(100 + i))));
    await Promise.all(first.map((r, i) => request(t.app)
      .delete(`/api/reservations/${r.body.reservationId}`).set('x-user-id', pad(i))));
    expect(await t.svc.inventory.stockLeft()).toBe(0);
    const states = await Promise.all(Array.from({ length: 30 }, (_, i) => me(t, pad(100 + i))));
    expect(states.filter((s) => s.state === 'HELD')).toHaveLength(10);
    expect(states.filter((s) => s.state === 'WAITING')).toHaveLength(20);
    await t.drain();
    expect(await t.svc.inventory.reconcile()).toMatchObject({ drift: 0, invariantOk: true });
  });

  test('a retry with the same Idempotency-Key after SOLD_OUT sees live state, not a stale no', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('x1');
    const lose = await t.cart('x2', { 'Idempotency-Key': 'same' });
    expect(lose.status).toBe(409);
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'x1');
    const retry = await t.cart('x2', { 'Idempotency-Key': 'same' });
    expect(retry.status).toBe(200); // now holds it
  });
});
