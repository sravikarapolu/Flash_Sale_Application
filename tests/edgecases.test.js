'use strict';
// Edge cases found by reading the code with a hostile eye: odd inputs, races between the
// customer / the sweeper / the payment gateway, and money-handling failures.
const request = require('supertest');
const { build, pad } = require('./helpers');
const { loadConfig } = require('../src/config');

let t;
afterEach(async () => { if (t) await t.close(); t = null; });

const as = (u) => ({ 'x-user-id': u });
const checkout = (id, u) => request(t.app).post(`/api/checkout/${id}`).set(as(u)).send();
const pay = (paymentId, body = {}) => request(t.app).post(`/api/dev/pay/${paymentId}`).send(body);
const orderOf = async (id) => (await t.db.query('SELECT status FROM orders WHERE id=$1', [id])).rows[0].status;
const invariant = async () => (await t.svc.inventory.reconcile());

describe('defaults', () => {
  test('the unpaid-cart window defaults to 5 minutes', () => {
    expect(loadConfig({}).holdTtlSec).toBe(300);
  });
});

describe('hostile or broken input', () => {
  test('malformed JSON is a 400, not a server error', async () => {
    t = await build();
    const r = await request(t.app).post('/api/auth/register')
      .set('Content-Type', 'application/json').send('{"email": "a@b.com", "password": ');
    expect(r.status).toBe(400);
  });

  test('a body over the size limit is a 413, not a server error', async () => {
    t = await build();
    const r = await request(t.app).post('/api/auth/login')
      .set('Content-Type', 'application/json').send(JSON.stringify({ email: 'x'.repeat(20000), password: 'y' }));
    expect(r.status).toBe(413);
  });

  test('unknown SKU, unknown reservation and someone else\'s reservation are all 404', async () => {
    t = await build({ totalStock: 3 });
    expect((await request(t.app).post('/api/sale/nope/cart').set(as('a')).send()).status).toBe(404);
    const mine = await t.cart('owner');
    expect((await checkout('does-not-exist', 'owner')).status).toBe(404);
    expect((await checkout(mine.body.reservationId, 'intruder')).status).toBe(404);
  });

  test('a 5,000-character Idempotency-Key is accepted (truncated), not a crash', async () => {
    t = await build({ totalStock: 3 });
    const r = await t.cart('longkey', { 'Idempotency-Key': 'k'.repeat(5000) });
    expect(r.status).toBe(201);
  });
});

describe('the sale window', () => {
  test('after the sale ends => 410 and stock is untouched', async () => {
    t = await build({ totalStock: 3, saleEndAt: Date.now() - 60_000 });
    const r = await t.cart('late');
    expect(r.status).toBe(410);
    expect(await t.svc.inventory.stockLeft()).toBe(3);
  });
});

describe('one customer, many clicks', () => {
  test('30 simultaneous clicks from ONE customer reserve exactly one unit', async () => {
    t = await build({ totalStock: 10 });
    const rs = await Promise.all(Array.from({ length: 30 }, () => t.cart('eager')));
    const ids = new Set(rs.map((r) => r.body.reservationId));
    expect(ids.size).toBe(1);
    expect(rs.filter((r) => r.status === 201).length).toBe(1);
    expect(await t.svc.inventory.stockLeft()).toBe(9);
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('a customer who already PAID gets their order back when they click again, and cannot cancel it', async () => {
    t = await build({ totalStock: 3 });
    const c = await t.cart('payer');
    const o = await checkout(c.body.reservationId, 'payer');
    await pay(o.body.paymentId);
    const again = await t.cart('payer');
    expect(again.body.reservationId).toBe(c.body.reservationId);
    expect(again.body.status).toBe('CONFIRMED');
    const cancel = await request(t.app).delete(`/api/reservations/${c.body.reservationId}`).set(as('payer'));
    expect(cancel.status).toBe(409);
    expect(await t.svc.inventory.stockLeft()).toBe(2); // the sold unit never returns to stock
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('checkout on a cancelled or expired cart is refused', async () => {
    t = await build({ totalStock: 3 });
    const c = await t.cart('quitter');
    await request(t.app).delete(`/api/reservations/${c.body.reservationId}`).set(as('quitter'));
    const r = await checkout(c.body.reservationId, 'quitter');
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('RESERVATION_CANCELLED');
  });
});

describe('the waiting line has a limit', () => {
  test('stock 1, line cap 3, six customers: 1 reserved, 3 in line (#1-#3), 2 told "sold out, no place in line"', async () => {
    t = await build({ totalStock: 1, waitlistCap: 3 });
    const rs = [];
    for (let i = 0; i < 6; i++) rs.push(await t.cart(pad(i)));
    expect(rs[0].status).toBe(201);
    const line = rs.slice(1).map((r) => [r.status, r.body.waitlisted, r.body.waitlistPosition]);
    expect(line).toEqual([[409, true, 1], [409, true, 2], [409, true, 3], [409, false, null], [409, false, null]]);
    // a customer who got no place can still click again after a unit frees up
    const first = rs[0].body.reservationId;
    await request(t.app).delete(`/api/reservations/${first}`).set(as(pad(0)));
    // unit went to #1 in line; the unlucky ones are still not queued
    expect((await t.svc.inventory.myStatus(pad(1))).state).toBe('HELD');
    expect((await t.svc.inventory.myStatus(pad(5))).state).toBe('NONE');
  });
});

describe('money: payments that go wrong', () => {
  test('if processing a payment event crashes, the gateway retry is NOT swallowed as a duplicate', async () => {
    t = await build({ totalStock: 3 });
    const c = await t.cart('unlucky');
    const o = await checkout(c.body.reservationId, 'unlucky');
    const real = t.svc.inventory.confirm;
    t.svc.inventory.confirm = async () => { throw new Error('redis blip'); };
    const evt = { eventId: 'evt_retry_1', orderId: o.body.paymentId, providerPaymentId: o.body.paymentId, status: 'success' };
    await expect(t.svc.payments.handleWebhook(evt)).rejects.toThrow('redis blip');
    t.svc.inventory.confirm = real; // the blip is over; the gateway redelivers the SAME event
    expect(await t.svc.payments.handleWebhook(evt)).toBe('PAID');
    expect(await orderOf(o.body.orderId)).toBe('PAID');
  });

  test('two payments for one reservation: the second is refunded, never kept', async () => {
    t = await build({ totalStock: 3 });
    const c = await t.cart('twice');
    const a = await checkout(c.body.reservationId, 'twice');
    await pay(a.body.paymentId, { status: 'failed' });           // first attempt fails -> order A FAILED
    const b = await checkout(c.body.reservationId, 'twice');      // customer retries -> a NEW order B
    expect(b.body.orderId).not.toBe(a.body.orderId);
    expect((await pay(b.body.paymentId)).body.outcome).toBe('PAID');
    // the gateway now also reports the earlier attempt as captured
    const late = await pay(a.body.paymentId);
    expect(late.body.outcome).toBe('REFUNDED_DUPLICATE_PAYMENT');
    expect(await orderOf(a.body.orderId)).toBe('REFUNDED');
    expect(await orderOf(b.body.orderId)).toBe('PAID');
    expect((await invariant()).confirmedInDb).toBe(1);
  });

  test('money arriving after the customer cancelled is refunded and the unit stays with the next customer', async () => {
    t = await build({ totalStock: 1 });
    const c = await t.cart('payer');
    await t.cart('waiter');
    const o = await checkout(c.body.reservationId, 'payer');
    await request(t.app).delete(`/api/reservations/${c.body.reservationId}`).set(as('payer'));
    expect((await t.svc.inventory.myStatus('waiter')).state).toBe('HELD');
    expect((await pay(o.body.paymentId)).body.outcome).toBe('REFUNDED_LATE_PAYMENT');
    expect((await t.svc.inventory.myStatus('waiter')).state).toBe('HELD'); // not stolen back
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('the same payment event delivered 10 times at once is processed once', async () => {
    t = await build({ totalStock: 3 });
    const c = await t.cart('dup');
    const o = await checkout(c.body.reservationId, 'dup');
    const outs = await Promise.all(Array.from({ length: 10 }, () => pay(o.body.paymentId, { eventId: 'evt_same' })));
    const kinds = outs.map((r) => r.body.outcome).sort();
    expect(kinds.filter((k) => k === 'PAID').length).toBe(1);
    expect(kinds.filter((k) => k === 'DUPLICATE_EVENT').length).toBe(9);
  });
});

describe('chaos: random mixed actions at the same time never break the books', () => {
  test('60 customers, 5 units, carts + cancels + payments + expiries all racing, 5 rounds', async () => {
    t = await build({ totalStock: 5 });
    const rnd = (n) => Math.floor(Math.random() * n);
    const held = new Map(); // user -> reservationId
    for (let round = 0; round < 5; round++) {
      const ops = [];
      for (let i = 0; i < 60; i++) {
        const u = pad(rnd(60));
        const pick = rnd(10);
        if (pick < 5) ops.push(t.cart(u).then((r) => { if (r.body.reservationId) held.set(u, r.body.reservationId); }));
        else if (pick < 7 && held.has(u)) ops.push(request(t.app).delete(`/api/reservations/${held.get(u)}`).set(as(u)));
        else if (pick < 9 && held.has(u)) {
          ops.push(checkout(held.get(u), u).then((o) => (o.body.paymentId ? pay(o.body.paymentId) : null)));
        } else ops.push(t.svc.inventory.sweepExpired());
      }
      await Promise.all(ops);
      await t.svc.inventory.expireAllNow();
      const r = await invariant();
      expect(r.invariantOk).toBe(true);
      expect(r.drift).toBe(0);
      expect(r.redisStock).toBeGreaterThanOrEqual(0);
      expect(r.confirmedInDb).toBeLessThanOrEqual(5);
    }
    // nobody holds two live units
    const rows = (await t.db.query(
      `SELECT user_id, COUNT(*)::int n FROM reservations WHERE status IN ('HELD','CONFIRMED') GROUP BY user_id`)).rows;
    expect(rows.every((x) => x.n === 1)).toBe(true);
  });
});

describe('the waiting line closes when every unit is sold for good', () => {
  const payFor = async (u, rid) => { const o = await checkout(rid, u); return pay(o.body.paymentId); };
  const state = (u) => t.svc.inventory.myStatus(u).then((m) => m.state);

  test('the line stays open while any cart is unpaid, then closes the moment the last one is paid', async () => {
    t = await build({ totalStock: 2 });
    const heard = [];                                              // everything the system tries to tell customers
    const realPublish = t.redis.publish.bind(t.redis);
    t.redis.publish = (ch, raw) => { heard.push(JSON.parse(raw)); return realPublish(ch, raw); };

    const a = await t.cart('A'); const b = await t.cart('B');
    for (const u of ['C', 'D', 'E']) { const r = await t.cart(u); expect(r.body.waitlisted).toBe(true); }
    expect(await t.svc.inventory.waitlistSize()).toBe(3);

    await payFor('A', a.body.reservationId);                       // B still holds an unpaid cart
    expect(await t.svc.inventory.waitlistSize()).toBe(3);           // so the line must stay open
    expect(await state('C')).toBe('WAITING');

    await payFor('B', b.body.reservationId);                       // the last unpaid cart is now paid
    expect(await t.svc.inventory.waitlistSize()).toBe(0);           // line closed
    for (const u of ['C', 'D', 'E']) expect(await state(u)).toBe('NONE');
    expect(heard.filter((m) => m.type === 'LINE_CLOSED').map((m) => m.userId).sort()).toEqual(['C', 'D', 'E']);
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('after it is closed, newcomers are told so and are not queued', async () => {
    t = await build({ totalStock: 1 });
    const a = await t.cart('A');
    await payFor('A', a.body.reservationId);
    const late = await t.cart('latecomer');
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ waitlisted: false, lineClosed: true });
    expect(await t.svc.inventory.waitlistSize()).toBe(0);
    await t.svc.inventory.refreshSoldOut();
    expect(t.svc.inventory.state.lineFull).toBe(true);              // the edge can now answer for us
    const again = await t.cart('latecomer2');                       // the cached fast path agrees
    expect(again.body).toMatchObject({ waitlisted: false, lineClosed: true });
  });

  test('a cancel mid-way hands the unit on and does NOT close the line early', async () => {
    t = await build({ totalStock: 2 });
    const a = await t.cart('A'); const b = await t.cart('B');
    await t.cart('C'); await t.cart('D');
    await payFor('A', a.body.reservationId);
    await request(t.app).delete(`/api/reservations/${b.body.reservationId}`).set(as('B'));
    expect(await state('C')).toBe('HELD');                          // C got B's unit
    expect(await state('D')).toBe('WAITING');                       // D still waits: C could yet fail to pay
    expect(await t.svc.inventory.waitlistSize()).toBe(1);
    const c = await t.svc.inventory.myStatus('C');
    await payFor('C', c.reservationId);                             // C pays: now everything is sold
    expect(await state('D')).toBe('NONE');
    expect(await t.svc.inventory.waitlistSize()).toBe(0);
  });

  test('stock still available: nothing closes and nobody is turned away', async () => {
    t = await build({ totalStock: 3 });
    const a = await t.cart('A');
    await payFor('A', a.body.reservationId);
    expect((await t.cart('B')).status).toBe(201);
    expect(t.svc.inventory.state.lineFull).toBe(false);
  });
});

describe('changing the stock number and restarting (inventory is configurable)', () => {
  // A restart is simulated by changing the setting and running the same boot step again on the
  // SAME Postgres and Redis, which is exactly what `docker compose up` with a new TOTAL_STOCK does.
  const restartWith = async (total) => { t.config.totalStock = total; await t.svc.inventory.initSale(); };
  const row = async () => (await t.db.query('SELECT total, available FROM inventory WHERE sku=$1', [t.config.sku])).rows[0];
  const clickAll = async (n) => (await Promise.all(Array.from({ length: n }, (_, i) => t.cart(pad(i + 50))))).map((r) => r.status);

  test('lowering 10 to 3: the database, Redis and the API agree, and only 3 are sold', async () => {
    t = await build({ totalStock: 10 });
    await restartWith(3);
    expect(await row()).toEqual({ total: 3, available: 3 });
    expect(await t.svc.inventory.stockLeft()).toBe(3);
    const codes = await clickAll(6);
    expect(codes.filter((c) => c === 201)).toHaveLength(3);
    expect(codes.filter((c) => c === 409)).toHaveLength(3);
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('raising 10 to 25 sells 25', async () => {
    t = await build({ totalStock: 10 });
    await restartWith(25);
    expect(await row()).toEqual({ total: 25, available: 25 });
    const codes = await clickAll(30);
    expect(codes.filter((c) => c === 201)).toHaveLength(25);
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('once carts are held the stock number is locked: a restart with a different one changes nothing (see rules.test.js)', async () => {
    t = await build({ totalStock: 10 });
    for (let i = 0; i < 4; i++) expect((await t.cart(pad(i))).status).toBe(201);
    await restartWith(6);
    expect(await row()).toEqual({ total: 10, available: 6 });
    expect(await t.svc.inventory.stockLeft()).toBe(6);
    await restartWith(2);
    expect(await row()).toEqual({ total: 10, available: 6 });
    expect((await t.cart(pad(0))).status).toBe(200);           // customer 0 still holds their unit
    expect((await invariant()).invariantOk).toBe(true);
  });

  test('restarting with the SAME number leaves live stock alone (a rolling restart must not reset it)', async () => {
    t = await build({ totalStock: 10 });
    for (let i = 0; i < 3; i++) await t.cart(pad(i));
    await restartWith(10);
    expect(await t.svc.inventory.stockLeft()).toBe(7);
    expect(await row()).toEqual({ total: 10, available: 7 });
  });
});
