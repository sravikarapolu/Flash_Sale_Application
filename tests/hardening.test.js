'use strict';
const http = require('http');
const crypto = require('crypto');
const request = require('supertest');
const { build, pad } = require('./helpers');
const { signJwt } = require('../src/auth');
const { loadConfig } = require('../src/config');

let t;
let servers = [];
afterEach(async () => {
  if (t) await t.close();
  t = null;
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const me = (t_, u) => request(t_.app).get('/api/sale/phone/me').set('x-user-id', u).then((r) => r.body);

function fakeServer(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => handler(req, res, body, calls));
    });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve({ calls, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

// ------------------------------------------------------------------------------------------
describe('write-through persistence (Postgres is never behind Redis)', () => {
  test('the reservation is in Postgres by the time the customer hears "reserved"', async () => {
    t = await build({ totalStock: 3 });
    const r = await t.cart('wt1'); // NOTE: no drain()
    expect(r.status).toBe(201);
    const { rows } = await t.db.query('SELECT status FROM reservations WHERE id=$1', [r.body.reservationId]);
    expect(rows[0].status).toBe('HELD');
    const { rows: inv } = await t.db.query('SELECT available FROM inventory');
    expect(inv[0].available).toBe(2);
  });

  test('if Postgres is down the hold is rolled back: customer gets 503, no unit is lost', async () => {
    t = await build({ totalStock: 2 });
    const real = t.svc.handlers.reserve;
    t.svc.handlers.reserve = async () => { throw new Error('db down'); };
    const bad = await t.cart('dbdown');
    expect(bad.status).toBe(503);
    expect(await t.svc.inventory.stockLeft()).toBe(2); // unit returned
    expect((await me(t, 'dbdown')).state).toBe('NONE'); // and no phantom hold

    t.svc.handlers.reserve = real; // database is back
    expect((await t.cart('dbdown')).status).toBe(201);
    expect(await t.svc.inventory.stockLeft()).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------
describe('Redis loss: automatic recovery from Postgres', () => {
  test('Redis wiped mid-sale: holds and paid orders come back, stock is exact, no oversell', async () => {
    t = await build({ totalStock: 10 });
    const winners = [];
    for (let i = 0; i < 6; i++) winners.push(await t.cart(pad(i)));
    // two of them pay
    for (const i of [0, 1]) {
      const o = await request(t.app).post(`/api/checkout/${winners[i].body.reservationId}`).set('x-user-id', pad(i)).send();
      await request(t.app).post(`/api/dev/pay/${o.body.paymentId}`).send({});
    }

    await t.redis.flushall(); // Redis crashes and comes back empty
    expect(await t.svc.inventory.stockLeft()).toBe(0); // looks sold out: fails CLOSED, never open

    await t.svc.inventory.refreshSoldOut(); // what the 250 ms poller does
    expect(await t.svc.inventory.stockLeft()).toBe(4); // 10 - 6 active

    expect((await me(t, pad(0))).state).toBe('CONFIRMED'); // paid customers keep their phone
    expect((await me(t, pad(3))).state).toBe('HELD');      // holders keep their hold
    expect((await t.cart(pad(3))).status).toBe(200);       // and cannot double-buy

    // 10 new customers: exactly the 4 remaining units are sold
    const late = await Promise.all(Array.from({ length: 10 }, (_, i) => t.cart(pad(100 + i))));
    expect(late.filter((r) => r.status === 201)).toHaveLength(4);
    expect(await t.svc.inventory.stockLeft()).toBe(0);
    expect(await t.svc.inventory.reconcile()).toMatchObject({ drift: 0, invariantOk: true });
  });

  test('holds that timed out while Redis was down are released on recovery', async () => {
    t = await build({ totalStock: 5, holdTtlSec: 0.3 });
    for (let i = 0; i < 3; i++) await t.cart(pad(i));
    await t.redis.flushall();
    await sleep(400);
    await t.svc.inventory.refreshSoldOut();
    expect(await t.svc.inventory.stockLeft()).toBe(5);
    const { rows } = await t.db.query(`SELECT COUNT(*)::int AS n FROM reservations WHERE status='EXPIRED'`);
    expect(rows[0].n).toBe(3);
  });

  test('two replicas noticing the loss at once rebuild it only once', async () => {
    t = await build({ totalStock: 10 });
    await t.cart('keep');
    await t.redis.flushall();
    const [a, b] = await Promise.all([t.svc.inventory.refreshSoldOut(), t.svc.inventory.refreshSoldOut()]);
    expect(a).toBe(9); expect(b).toBe(9);
    expect(await t.svc.inventory.reconcile()).toMatchObject({ invariantOk: true });
  });
});

// ------------------------------------------------------------------------------------------
describe('idempotency replay', () => {
  test('a stale "reserved" answer is not replayed after the hold expired', async () => {
    t = await build({ totalStock: 1, holdTtlSec: 0.3 });
    const a = await t.cart('replay', { 'Idempotency-Key': 'K' });
    expect(a.status).toBe(201);
    const same = await t.cart('replay', { 'Idempotency-Key': 'K' });
    expect(same.body.reservationId).toBe(a.body.reservationId); // still alive: replayed

    await sleep(400);
    await t.svc.inventory.sweepExpired();
    const again = await t.cart('replay', { 'Idempotency-Key': 'K' });
    expect(again.status).toBe(201);
    expect(again.body.reservationId).not.toBe(a.body.reservationId); // a NEW reservation, not the dead one
  });
});

// ------------------------------------------------------------------------------------------
describe('real authentication (JWT)', () => {
  const post = (t_, path, body) => request(t_.app).post(path).send(body);

  test('register -> token -> add to cart without any x-user-id header', async () => {
    t = await build();
    const reg = await post(t, '/api/auth/register', { email: 'Asha@Example.com', password: 'correct horse' });
    expect(reg.status).toBe(201);
    const cart = await request(t.app).post('/api/sale/phone/cart').set('Authorization', `Bearer ${reg.body.token}`).send();
    expect(cart.status).toBe(201);
  });

  test('login works, wrong password and unknown email look identical, duplicates and weak passwords refused', async () => {
    t = await build();
    await post(t, '/api/auth/register', { email: 'a@b.co', password: 'password123' });
    expect((await post(t, '/api/auth/login', { email: 'a@b.co', password: 'password123' })).status).toBe(200);
    const wrong = await post(t, '/api/auth/login', { email: 'a@b.co', password: 'nope-nope-nope' });
    const none = await post(t, '/api/auth/login', { email: 'zz@b.co', password: 'nope-nope-nope' });
    expect(wrong.status).toBe(401);
    expect(none.status).toBe(401);
    expect(none.body).toEqual(wrong.body); // no account enumeration
    expect((await post(t, '/api/auth/register', { email: 'a@b.co', password: 'password123' })).status).toBe(409);
    expect((await post(t, '/api/auth/register', { email: 'c@d.co', password: 'short' })).status).toBe(400);
    expect((await post(t, '/api/auth/register', { email: 'not-an-email', password: 'password123' })).status).toBe(400);
  });

  test('passwords are stored hashed, never in plain text', async () => {
    t = await build();
    await post(t, '/api/auth/register', { email: 'h@h.co', password: 'my-secret-pass' });
    const { rows } = await t.db.query('SELECT password_hash FROM users');
    expect(rows[0].password_hash).toMatch(/^scrypt\$/);
    expect(rows[0].password_hash).not.toContain('my-secret-pass');
  });

  test('forged, tampered, expired and alg=none tokens are all refused', async () => {
    t = await build();
    const good = signJwt({ sub: 'victim' }, t.config.jwtSecret, 3600);
    const [h, p, s] = good.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url');
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const cases = {
      tampered: `${h}.${forgedPayload}.${s}`,
      wrongSecret: signJwt({ sub: 'x' }, 'another-secret', 3600),
      expired: signJwt({ sub: 'x' }, t.config.jwtSecret, -10),
      algNone: `${noneHeader}.${p}.`,
      garbage: 'not.a.token',
    };
    for (const [name, tok] of Object.entries(cases)) {
      const r = await request(t.app).post('/api/sale/phone/cart').set('Authorization', `Bearer ${tok}`).send();
      expect([name, r.status]).toEqual([name, 401]);
    }
  });

  test('production mode: the x-user-id header is NOT trusted', async () => {
    t = await build({ allowDemoHeader: false });
    const r = await request(t.app).post('/api/sale/phone/cart').set('x-user-id', 'anyone').send();
    expect(r.status).toBe(401);
    const tok = signJwt({ sub: 'real' }, t.config.jwtSecret, 3600);
    const ok = await request(t.app).post('/api/sale/phone/cart').set('x-user-id', 'spoofed').set('Authorization', `Bearer ${tok}`).send();
    expect(ok.status).toBe(201);
    expect((await t.svc.inventory.myStatus('spoofed')).state).toBe('NONE'); // header ignored: identity is the token's
    expect((await t.svc.inventory.myStatus('real')).state).toBe('HELD');
  });

  test("one customer's token cannot read or cancel another's reservation", async () => {
    t = await build({ allowDemoHeader: false });
    const ta = signJwt({ sub: 'alice' }, t.config.jwtSecret, 3600);
    const tb = signJwt({ sub: 'bob' }, t.config.jwtSecret, 3600);
    const a = await request(t.app).post('/api/sale/phone/cart').set('Authorization', `Bearer ${ta}`).send();
    const peek = await request(t.app).get(`/api/reservations/${a.body.reservationId}`).set('Authorization', `Bearer ${tb}`);
    expect(peek.status).toBe(404);
  });

  test('a production instance refuses to boot with the development secrets', () => {
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => loadConfig()).toThrow(/default secrets/);
      expect(() => loadConfig({ jwtSecret: 'x'.repeat(32), paymentWebhookSecret: 'y'.repeat(32), adminToken: 'z'.repeat(32) })).not.toThrow();
    } finally { process.env.NODE_ENV = old; }
  });
});

// ------------------------------------------------------------------------------------------
describe('payment provider: Razorpay adapter (against a local fake of its API)', () => {
  const WH = 'whsec_test';
  const payload = (event, orderId, payId = 'pay_ABC') => JSON.stringify({
    event, payload: { payment: { entity: { id: payId, order_id: orderId } } } });
  const hook = (t_, body, eventId, sig) => request(t_.app).post('/api/webhooks/payment')
    .set('content-type', 'application/json').set('x-razorpay-event-id', eventId)
    .set('x-razorpay-signature', sig || crypto.createHmac('sha256', WH).update(body).digest('hex')).send(body);

  async function razorpayApp(extra = {}) {
    const fake = await fakeServer((req, res, body, calls) => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/orders') return res.end(JSON.stringify({ id: 'order_TEST1' }));
      if (req.url.endsWith('/refund')) return res.end(JSON.stringify({ id: 'rfnd_1' }));
      res.statusCode = 404; return res.end('{}');
    });
    t = await build({
      paymentProvider: 'razorpay', razorpayKeyId: 'rzp_test_key', razorpayKeySecret: 'sekret',
      razorpayBaseUrl: fake.url, paymentWebhookSecret: WH, totalStock: 1, ...extra });
    return fake;
  }

  test('creates the order for ₹10,000 = 1,000,000 paise, with basic auth, and returns the browser config', async () => {
    const fake = await razorpayApp();
    const c = await t.cart('rz1');
    const o = await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'rz1').send();
    expect(o.status).toBe(201);
    expect(o.body.paymentId).toBe('order_TEST1');
    expect(o.body.client).toMatchObject({ provider: 'razorpay', keyId: 'rzp_test_key', amount: 1000000, currency: 'INR' });
    expect(fake.calls[0].url).toBe('/v1/orders');
    expect(fake.calls[0].body.amount).toBe(1000000);
    expect(fake.calls[0].auth).toBe(`Basic ${Buffer.from('rzp_test_key:sekret').toString('base64')}`);
  });

  test('payment.captured webhook => PAID; duplicate delivery ignored; bad signature rejected', async () => {
    await razorpayApp();
    const c = await t.cart('rz2');
    await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'rz2').send();
    const body = payload('payment.captured', 'order_TEST1');
    expect((await hook(t, body, 'evt-1')).body.outcome).toBe('PAID');
    expect((await hook(t, body, 'evt-1')).body.outcome).toBe('DUPLICATE_EVENT');
    expect((await hook(t, body, 'evt-2', 'deadbeef')).status).toBe(401);
    expect((await hook(t, payload('refund.created', 'order_TEST1'), 'evt-3')).body.outcome).toBe('IGNORED');
  });

  test('money that arrives after the hold expired is refunded through the provider', async () => {
    const fake = await razorpayApp();          // normal hold time: a 0.5 s timer raced the checkout call on a busy machine
    const c = await t.cart('rz3');
    const co = await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'rz3').send();
    expect(co.status).toBe(201);
    await t.svc.inventory.expireAllNow();      // the hold runs out, exactly as the sweeper would do it
    const r = await hook(t, payload('payment.captured', 'order_TEST1', 'pay_LATE'), 'evt-late');
    expect(r.body.outcome).toBe('REFUNDED_LATE_PAYMENT');
    const refund = fake.calls.find((c_) => c_.url === '/v1/payments/pay_LATE/refund');
    expect(refund.body.amount).toBe(1000000);
  });

  test('payment.failed keeps the hold so the customer can retry', async () => {
    await razorpayApp();
    const c = await t.cart('rz4');
    await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'rz4').send();
    expect((await hook(t, payload('payment.failed', 'order_TEST1'), 'evt-f')).body.outcome).toBe('PAYMENT_FAILED');
    expect((await me(t, 'rz4')).state).toBe('HELD');
  });
});

// ------------------------------------------------------------------------------------------
describe('notifications', () => {
  test('a customer is told the instant a unit is handed to them (and when their own hold expires)', async () => {
    t = await build({ totalStock: 1, holdTtlSec: 0.4 });
    await t.svc.notifier.start();
    const waiterFrames = []; const holderFrames = [];
    t.svc.notifier.attach('waiter', { write: (s) => waiterFrames.push(s), end() {} });
    t.svc.notifier.attach('holder', { write: (s) => holderFrames.push(s), end() {} });

    await t.cart('holder');
    await t.cart('waiter'); // sold out, in line
    await sleep(500);
    await t.svc.inventory.sweepExpired(); // holder never paid
    await sleep(100);

    expect(waiterFrames.join('')).toContain('event: PROMOTED');
    expect(holderFrames.join('')).toContain('event: HOLD_EXPIRED');
  });

  test('paid customers are told, and the webhook channel only ever carries the opaque user id', async () => {
    const hooked = await fakeServer((req, res, body, calls) => { calls.push(JSON.parse(body)); res.end('ok'); });
    t = await build({ totalStock: 1, notifyWebhookUrl: hooked.url });
    const frames = [];
    t.svc.notifier.attach('payer', { write: (s) => frames.push(s), end() {} });
    await t.svc.notifier.start();
    const c = await t.cart('payer');
    const o = await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'payer').send();
    await request(t.app).post(`/api/dev/pay/${o.body.paymentId}`).send({});
    await sleep(150);
    expect(frames.join('')).toContain('event: PAID');
    const sent = hooked.calls.find((m) => m.type === 'PAID');
    expect(sent.userId).toBe('payer');
    expect(Object.keys(sent).sort()).toEqual(['at', 'data', 'type', 'userId']); // nothing else (no email etc.)
  });

  test('live stream endpoint requires authentication', async () => {
    t = await build({ allowDemoHeader: false });
    expect((await request(t.app).get('/api/me/events')).status).toBe(401);
  });
});

// ------------------------------------------------------------------------------------------
describe('bot check (Cloudflare Turnstile)', () => {
  test('requests without a valid challenge token never reach the inventory', async () => {
    const verify = await fakeServer((req, res, body, calls) => {
      const p = new URLSearchParams(body); calls.push(Object.fromEntries(p));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: p.get('response') === 'good-token' }));
    });
    t = await build({ turnstileSecret: 'tsecret', turnstileVerifyUrl: verify.url });

    expect((await t.cart('bot1')).status).toBe(403);                                           // no token
    expect((await t.cart('bot2', { 'cf-turnstile-response': 'forged' })).status).toBe(403);     // bad token
    expect(await t.svc.inventory.stockLeft()).toBe(10);                                         // untouched
    const ok = await t.cart('human', { 'cf-turnstile-response': 'good-token' });
    expect(ok.status).toBe(201);
    expect(verify.calls.at(-1)).toMatchObject({ secret: 'tsecret', response: 'good-token' });
  });

  test('if the verifier is unreachable we fail closed (503), not open', async () => {
    t = await build({ turnstileSecret: 'tsecret', turnstileVerifyUrl: 'http://127.0.0.1:9/nope' });
    expect((await t.cart('x', { 'cf-turnstile-response': 'any' })).status).toBe(503);
    expect(await t.svc.inventory.stockLeft()).toBe(10);
  });
});

// ------------------------------------------------------------------------------------------
describe('edge gate signal', () => {
  test('once sold out AND the line is full, every cart response carries X-Line-Full: 1', async () => {
    t = await build({ totalStock: 1, waitlistCap: 2 });
    expect((await t.cart('w')).headers['x-line-full']).toBe('0');
    await t.cart('l1'); await t.cart('l2'); // line now has 2 = cap
    await t.svc.inventory.refreshSoldOut(); // the poller
    const r = await t.cart('l3');
    expect(r.status).toBe(409);
    expect(r.headers['x-line-full']).toBe('1');
    expect(r.body.waitlisted).toBe(false); // honest: line is full, nothing is stored for this customer
  });

  test('a freed unit clears the flag', async () => {
    t = await build({ totalStock: 1, waitlistCap: 1 });
    const a = await t.cart('a'); await t.cart('b');
    await t.svc.inventory.refreshSoldOut();
    expect(t.svc.inventory.state.lineFull).toBe(true);
    await request(t.app).delete(`/api/reservations/${a.body.reservationId}`).set('x-user-id', 'a'); // b is promoted
    await request(t.app).delete(`/api/reservations/${(await me(t, 'b')).reservationId}`).set('x-user-id', 'b'); // nobody waiting
    expect(t.svc.inventory.state.lineFull).toBe(false);
    expect((await t.cart('c')).status).toBe(201);
  });
});
