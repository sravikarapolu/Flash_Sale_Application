'use strict';
// Unit tests: each module on its own, with fakes at its edges. No HTTP stack unless the module IS the HTTP layer.
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const request = require('supertest');

const { loadConfig, salePrice } = require('../src/config');
const { signJwt, verifyJwt } = require('../src/auth');
const mw = require('../src/middleware');
const makeKeys = require('../src/keys');
const { createMetrics } = require('../src/metrics');
const { createRedis, createDb, hardenPool, poolOptions } = require('../src/infra');
const { createPersistHandlers } = require('../src/persist');
const { createProducer, startWorker } = require('../src/queue');
const { createNotifier } = require('../src/notifier');
const { createMockProvider } = require('../src/providers/mock');
const { createRazorpayProvider } = require('../src/providers/razorpay');
const { build } = require('./helpers');

const silent = { log() {}, error() {}, warn() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------- helpers
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const CLEAN = ['NODE_ENV', 'PORT', 'ROLE', 'WORKER_CONCURRENCY', 'TOTAL_STOCK', 'HOLD_TTL_SEC', 'SALE_START_AT', 'SALE_END_AT', 'ORIGINAL_PRICE', 'DISCOUNT_PERCENT',
  'WAITLIST_CAP', 'JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET', 'ADMIN_TOKEN', 'ALLOW_DEMO_HEADER', 'ENABLE_DEV_ROUTES', 'AUTO_SEED', 'PERSIST_MODE', 'SKU'];
const cleanEnv = (extra = {}) => Object.fromEntries(CLEAN.map((k) => [k, undefined]).concat(Object.entries(extra)));

function mkRes() {
  const r = new EventEmitter();
  r.statusCode = 200; r.headers = {}; r.body = undefined;
  r.set = (k, v) => { r.headers[k] = v; return r; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
const mkReq = (o = {}) => ({ headers: {}, query: {}, ip: '9.9.9.9', get(h) { return this.headers[h.toLowerCase()]; }, ...o });
const run = async (mwFn, req, res = mkRes()) => { let nexted = false; let err; await mwFn(req, res, (e) => { nexted = true; err = e; }); return { nexted, err, res }; };

// ======================================================================================== config
describe('config', () => {
  test('defaults describe the Diwali sale: 10 phones, ₹20,000 at 50% off, 5-minute hold', () => {
    const c = withEnv(cleanEnv(), () => loadConfig());
    expect(c).toMatchObject({ sku: 'phone', totalStock: 10, originalPrice: 20000, discountPercent: 50, holdTtlSec: 300,
      waitlistCap: 5000, saleEndAt: 0, persistMode: 'sync', allowDemoHeader: true, enableDevRoutes: true, autoSeed: true });
    expect(salePrice(c)).toBe(10000);
  });

  test('environment variables are parsed, empty strings fall back to the default', () => {
    const c = withEnv(cleanEnv({ TOTAL_STOCK: '25', HOLD_TTL_SEC: '60', WAITLIST_CAP: '', AUTO_SEED: 'false', ALLOW_DEMO_HEADER: 'false',
      SALE_START_AT: '2026-11-08T12:00:00+05:30', SALE_END_AT: '2026-11-08T13:00:00+05:30' }), () => loadConfig());
    expect(c.totalStock).toBe(25);
    expect(c.holdTtlSec).toBe(60);
    expect(c.waitlistCap).toBe(5000);
    expect(c.autoSeed).toBe(false);
    expect(c.allowDemoHeader).toBe(false);
    expect(c.saleStartAt).toBe(Date.parse('2026-11-08T06:30:00Z')); // 12:00 IST is 06:30 UTC
    expect(c.saleEndAt - c.saleStartAt).toBe(3600e3);
  });

  test('explicit overrides beat the environment', () => {
    const c = withEnv(cleanEnv({ TOTAL_STOCK: '25' }), () => loadConfig({ totalStock: 3 }));
    expect(c.totalStock).toBe(3);
  });

  describe('sale times must say which timezone they mean', () => {
    const load = (env) => withEnv(cleanEnv(env), () => loadConfig());

    test.each([
      ['2026-11-08T12:00:00Z', '2026-11-08T12:00:00.000Z'],
      ['2026-11-08T12:00:00+05:30', '2026-11-08T06:30:00.000Z'],
      ['2026-11-08T12:00:00.250-04:00', '2026-11-08T16:00:00.250Z'],
    ])('SALE_START_AT=%s is accepted and means one exact instant', (value, utc) => {
      expect(new Date(load({ SALE_START_AT: value }).saleStartAt).toISOString()).toBe(utc);
    });

    test.each([
      '2026-11-08T12:00:00',        // no timezone: it would silently mean the server's own zone (UTC in Docker = 5:30 PM in India)
      '2026-11-08T12:00',
      '2026-11-08 12:00:00',
      '2026-11-08',
      'tomorrow at noon',
      '2026-13-40T12:00:00Z',       // looks right but is not a real date
    ])('SALE_START_AT=%j is refused at startup with a message that shows a working example', (value) => {
      expect(() => load({ SALE_START_AT: value })).toThrow(/SALE_START_AT.*2026-11-08T12:00:00\+05:30/);
    });

    test('SALE_END_AT is checked the same way', () => {
      expect(() => load({ SALE_END_AT: '2026-11-08T13:00:00' })).toThrow(/SALE_END_AT/);
      expect(load({ SALE_END_AT: '2026-11-08T13:00:00+05:30' }).saleEndAt).toBe(Date.parse('2026-11-08T07:30:00Z'));
    });

    test('leaving them empty still means "open now, never ends"', () => {
      const before = Date.now();
      const c = load({ SALE_START_AT: '', SALE_END_AT: '' });
      expect(c.saleStartAt).toBeGreaterThanOrEqual(before);
      expect(c.saleEndAt).toBe(0);
    });
  });

  test.each(['abc', '-1', '2.5', 'Infinity'])('TOTAL_STOCK=%s is refused instead of seeding a broken sale', (value) => {
    expect(() => withEnv(cleanEnv({ TOTAL_STOCK: value }), () => loadConfig())).toThrow(/TOTAL_STOCK/);
  });

  test('queue worker concurrency defaults to 1 and can be set with WORKER_CONCURRENCY', () => {
    expect(withEnv(cleanEnv({}), () => loadConfig()).workerConcurrency).toBe(1);
    expect(withEnv(cleanEnv({ WORKER_CONCURRENCY: '4' }), () => loadConfig()).workerConcurrency).toBe(4);
  });
  test.each(['0', '-2', 'abc', '2.5'])('WORKER_CONCURRENCY=%s is refused', (value) => {
    expect(() => withEnv(cleanEnv({ WORKER_CONCURRENCY: value }), () => loadConfig())).toThrow(/WORKER_CONCURRENCY/);
  });
  test('TOTAL_STOCK=0 is allowed (a sale that is already sold out)', () => {
    expect(withEnv(cleanEnv({ TOTAL_STOCK: '0' }), () => loadConfig()).totalStock).toBe(0);
  });

  test.each([
    [20000, 50, 10000], [999, 10, 899], [20000, 0, 20000], [20000, 100, 0], [1, 50, 1],
  ])('salePrice(%i at %i%% off) = %i', (originalPrice, discountPercent, expected) => {
    expect(salePrice({ originalPrice, discountPercent })).toBe(expected);
  });

  test('production refuses to boot with any development secret, and names every offender', () => {
    expect(() => withEnv(cleanEnv({ NODE_ENV: 'production' }), () => loadConfig()))
      .toThrow(/JWT_SECRET.*PAYMENT_WEBHOOK_SECRET.*ADMIN_TOKEN/);
    expect(() => withEnv(cleanEnv({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(32) }), () => loadConfig()))
      .toThrow(/PAYMENT_WEBHOOK_SECRET, ADMIN_TOKEN/);
  });

  test('production with real secrets boots, and turns the demo header and dev routes OFF', () => {
    const c = withEnv(cleanEnv({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(32), PAYMENT_WEBHOOK_SECRET: 'b'.repeat(32), ADMIN_TOKEN: 'c'.repeat(32) }), () => loadConfig());
    expect(c.allowDemoHeader).toBe(false);
    expect(c.enableDevRoutes).toBe(false);
  });
});

// ======================================================================================== keys
describe('redis keys', () => {
  test('every key of one sale carries the {sku} hash tag, so multi-key Lua scripts work on Redis Cluster', () => {
    const k = makeKeys('phone');
    const all = [k.stock, k.sale, k.expiries, k.waitlist, k.closedLine, k.recoverLock, k.user('u1'), k.resv('r1'), k.idem('u1', 'key'), k.userPrefix, k.resvPrefix];
    for (const key of all) expect(key).toContain('{phone}');
  });
  test('different sales never share a key, and per-user keys are distinct', () => {
    expect(makeKeys('a').stock).not.toBe(makeKeys('b').stock);
    const k = makeKeys('phone');
    expect(k.user('u1')).not.toBe(k.user('u2'));
    expect(k.idem('u1', 'x')).not.toBe(k.idem('u1', 'y'));
  });
});

// ======================================================================================== jwt
describe('JWT helpers', () => {
  const S = 'unit-secret';
  test('sign then verify returns the payload with iat and exp', () => {
    const p = verifyJwt(signJwt({ sub: 'u1' }, S, 60), S);
    expect(p.sub).toBe('u1');
    expect(p.exp - p.iat).toBe(60);
  });
  test('wrong secret, expired, tampered payload, wrong shape and non-strings are all rejected', () => {
    const good = signJwt({ sub: 'u1' }, S, 60);
    expect(verifyJwt(good, 'other')).toBeNull();
    expect(verifyJwt(signJwt({ sub: 'u1' }, S, -10), S)).toBeNull();
    const [h, , s] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url');
    expect(verifyJwt(`${h}.${forged}.${s}`, S)).toBeNull();
    expect(verifyJwt('a.b', S)).toBeNull();
    expect(verifyJwt('', S)).toBeNull();
    expect(verifyJwt(undefined, S)).toBeNull();
    expect(verifyJwt('not.a.token', S)).toBeNull();
  });
  test('alg=none is never accepted, even with a valid-looking structure', () => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(verifyJwt(`${b({ alg: 'none', typ: 'JWT' })}.${b({ sub: 'u1', exp: 9999999999 })}.`, S)).toBeNull();
  });
});

// ======================================================================================== middleware
describe('loadShedder', () => {
  test('refuses with 503 and Retry-After once the in-flight limit is reached, and recovers when requests finish', async () => {
    const metrics = createMetrics();
    const shed = mw.loadShedder({ maxInflight: 2, metrics });
    const [r1, r2, r3] = [mkRes(), mkRes(), mkRes()];
    const next = jest.fn();
    shed(mkReq(), r1, next); shed(mkReq(), r2, next);
    expect(next).toHaveBeenCalledTimes(2);
    shed(mkReq(), r3, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(r3.statusCode).toBe(503);
    expect(r3.headers['Retry-After']).toBe('1');
    expect(r3.body.error).toBe('OVERLOADED');
    r1.emit('finish');                       // one request completes ...
    const r4 = mkRes(); shed(mkReq(), r4, next);
    expect(next).toHaveBeenCalledTimes(3);   // ... so a new one is admitted
  });
  test('finish and close on the same request free the slot only once', () => {
    const shed = mw.loadShedder({ maxInflight: 1, metrics: createMetrics() });
    const r1 = mkRes(); const next = jest.fn();
    shed(mkReq(), r1, next);
    r1.emit('finish'); r1.emit('close'); r1.emit('close');
    const a = mkRes(); const b = mkRes();
    shed(mkReq(), a, next);                 // admitted: slot was freed once
    shed(mkReq(), b, next);                 // refused: it was NOT freed a second time
    expect(next).toHaveBeenCalledTimes(2);
    expect(b.statusCode).toBe(503);
  });
});

describe('rateLimiter', () => {
  const setup = async (cfg) => {
    const redis = createRedis({}, { mock: true });
    await redis.flushall();   // the in-memory Redis is shared between instances: start every test clean
    const config = { rateLimitWindowSec: 3600, rateLimitPerIp: 1000, rateLimitPerUser: 1000, ...cfg };
    return { redis, limiter: mw.rateLimiter({ redis, keys: makeKeys('phone'), config, metrics: createMetrics() }) };
  };
  test('allows up to the per-user limit, then answers 429 with Retry-After', async () => {
    const { redis, limiter } = await setup({ rateLimitPerUser: 3 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await run(limiter, mkReq({ userId: 'u1' })));
    expect(results.map((r) => r.nexted)).toEqual([true, true, true, false, false]);
    expect(results[3].res.statusCode).toBe(429);
    expect(results[3].res.headers['Retry-After']).toBe('3600');
    expect(results[3].res.body.error).toBe('RATE_LIMITED');
    redis.disconnect();
  });
  test('users are counted separately', async () => {
    const { redis, limiter } = await setup({ rateLimitPerUser: 1 });
    expect((await run(limiter, mkReq({ userId: 'a' }))).nexted).toBe(true);
    expect((await run(limiter, mkReq({ userId: 'b' }))).nexted).toBe(true);
    expect((await run(limiter, mkReq({ userId: 'a' }))).nexted).toBe(false);
    redis.disconnect();
  });
  test('the per-IP limit applies across different users on one address', async () => {
    const { redis, limiter } = await setup({ rateLimitPerIp: 2 });
    expect((await run(limiter, mkReq({ userId: 'a' }))).nexted).toBe(true);
    expect((await run(limiter, mkReq({ userId: 'b' }))).nexted).toBe(true);
    expect((await run(limiter, mkReq({ userId: 'c' }))).res.statusCode).toBe(429);
    expect((await run(limiter, mkReq({ userId: 'd', ip: '8.8.8.8' }))).nexted).toBe(true); // another address is fine
    redis.disconnect();
  });
  test('a Redis failure is passed to the error handler, not swallowed', async () => {
    const { redis, limiter } = await setup({});
    redis.rateHit = async () => { throw new Error('redis down'); };
    const r = await run(limiter, mkReq({ userId: 'u' }));
    expect(r.err.message).toBe('redis down');
    redis.disconnect();
  });
});

describe('makeRequireUser', () => {
  const auth = { verify: (t) => (t === 'good' ? { sub: 'u1' } : t === 'nosub' ? {} : null) };
  const req = (o) => mkReq(o);
  const guard = (cfg, opts) => mw.makeRequireUser({ config: { allowDemoHeader: false, ...cfg }, auth, ...opts });

  test('a valid bearer token identifies the user', async () => {
    const r = req({ headers: { authorization: 'Bearer good' } });
    expect((await run(guard({}), r)).nexted).toBe(true);
    expect(r.userId).toBe('u1');
  });
  test('an invalid or subject-less token is 401 INVALID_TOKEN', async () => {
    for (const t of ['bad', 'nosub']) {
      const out = await run(guard({}), req({ headers: { authorization: 'Bearer ' + t } }));
      expect(out.res.statusCode).toBe(401); expect(out.res.body.error).toBe('INVALID_TOKEN');
    }
  });
  test('no credentials is 401 UNAUTHENTICATED', async () => {
    const out = await run(guard({}), req());
    expect(out.res.statusCode).toBe(401); expect(out.res.body.error).toBe('UNAUTHENTICATED');
  });
  test('the x-user-id header is trusted only when demo mode is on, and only for safe ids', async () => {
    const demo = guard({ allowDemoHeader: true });
    const r = req({ headers: { 'x-user-id': 'cust-asha' } });
    expect((await run(demo, r)).nexted).toBe(true); expect(r.userId).toBe('cust-asha');
    for (const bad of ['has space', 'semi;colon', 'x'.repeat(65), '<script>']) {
      expect((await run(demo, req({ headers: { 'x-user-id': bad } }))).res.statusCode).toBe(401);
    }
    expect((await run(guard({ allowDemoHeader: false }), req({ headers: { 'x-user-id': 'cust-asha' } }))).res.statusCode).toBe(401);
  });
  test('?token= and ?user= are accepted only on the SSE variant', async () => {
    const sse = guard({ allowDemoHeader: true }, { allowQuery: true });
    const a = req({ query: { token: 'good' } });
    expect((await run(sse, a)).nexted).toBe(true); expect(a.userId).toBe('u1');
    const b = req({ query: { user: 'viewer-1' } });
    expect((await run(sse, b)).nexted).toBe(true); expect(b.userId).toBe('viewer-1');
    expect((await run(guard({ allowDemoHeader: true }), req({ query: { token: 'good' } }))).res.statusCode).toBe(401);
  });
});

describe('signatures', () => {
  test('sign() is deterministic and verifySignature accepts only the right HMAC', () => {
    const sig = mw.sign('secret', 'payload');
    expect(sig).toBe(mw.sign('secret', 'payload'));
    expect(mw.verifySignature('secret', 'payload', sig)).toBe(true);
    expect(mw.verifySignature('secret', 'payload2', sig)).toBe(false);
    expect(mw.verifySignature('other', 'payload', sig)).toBe(false);
  });
  test('missing or wrong-length signatures are false, never an exception', () => {
    expect(mw.verifySignature('s', 'p', undefined)).toBe(false);
    expect(mw.verifySignature('s', '', 'abc')).toBe(false);
    expect(mw.verifySignature('s', 'p', 'short')).toBe(false);
  });
});

describe('turnstile (bot check)', () => {
  let spy;
  afterEach(() => { if (spy) spy.mockRestore(); spy = null; });
  const cfg = { turnstileSecret: 's', turnstileVerifyUrl: 'http://verify.invalid/' };
  const make = (c = cfg) => mw.turnstile({ config: c, metrics: createMetrics(), log: silent });

  test('is a no-op when no secret is configured', async () => {
    expect((await run(make({ turnstileSecret: '' }), mkReq())).nexted).toBe(true);
  });
  test('a missing token is 403 BOT_CHECK_REQUIRED', async () => {
    const out = await run(make(), mkReq());
    expect(out.res.statusCode).toBe(403); expect(out.res.body.error).toBe('BOT_CHECK_REQUIRED');
  });
  test('the verifier saying success lets the request through; saying failure is 403 BOT_CHECK_FAILED', async () => {
    spy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ json: async () => ({ success: true }) });
    expect((await run(make(), mkReq({ headers: { 'cf-turnstile-response': 'tok' } }))).nexted).toBe(true);
    spy.mockResolvedValueOnce({ json: async () => ({ success: false }) });
    const out = await run(make(), mkReq({ headers: { 'cf-turnstile-response': 'tok' } }));
    expect(out.res.statusCode).toBe(403); expect(out.res.body.error).toBe('BOT_CHECK_FAILED');
  });
  test('an unreachable verifier fails CLOSED with 503', async () => {
    spy = jest.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('network'));
    const out = await run(make(), mkReq({ headers: { 'cf-turnstile-response': 'tok' } }));
    expect(out.res.statusCode).toBe(503); expect(out.nexted).toBe(false);
  });
});

// ======================================================================================== persist
describe('Postgres persistence handlers', () => {
  let db, h, metrics;
  const job = (id, userId, extra = {}) => ({ id, sku: 'phone', userId, expiresAt: Date.now() + 60000, ...extra });
  const avail = async () => (await db.query(`SELECT available FROM inventory WHERE sku='phone'`)).rows[0].available;
  const status = async (id) => (await db.query('SELECT status FROM reservations WHERE id=$1', [id])).rows[0].status;

  beforeEach(async () => {
    db = await createDb({}, { mock: true });
    await db.query(`INSERT INTO inventory (sku, total, available, price) VALUES ('phone', 2, 2, 10000)`);
    metrics = createMetrics();
    jest.spyOn(metrics.oversellGuard, 'inc');
    h = createPersistHandlers({ db, metrics, log: silent });
  });
  afterEach(async () => { await db.end(); });

  describe('ordered writes (async mode with several workers: a cancel can be picked up before its reserve)', () => {
    let strict;
    beforeEach(() => { strict = createPersistHandlers({ db, metrics, log: silent, strictOrder: true }); });
    const ID = '00000000-0000-0000-0000-0000000000aa';

    test('a release for a reservation that is not saved yet fails so the queue retries it', async () => {
      await expect(strict.release({ id: ID, sku: 'phone', status: 'CANCELLED' })).rejects.toThrow(/not saved yet/);
      expect(await avail()).toBe(2);
    });
    test('the retry applies once the reserve has landed, and the stock ends correct', async () => {
      await expect(strict.release({ id: ID, sku: 'phone', status: 'CANCELLED' })).rejects.toThrow(/not saved yet/);
      await strict.reserve(job(ID, 'u1'));
      expect(await avail()).toBe(1);
      await strict.release({ id: ID, sku: 'phone', status: 'CANCELLED' });
      expect(await status(ID)).toBe('CANCELLED');
      expect(await avail()).toBe(2);
    });
    test('a confirm that arrives before its reserve also waits for it', async () => {
      await expect(strict.confirm({ id: ID })).rejects.toThrow(/not saved yet/);
      await strict.reserve(job(ID, 'u1'));
      await strict.confirm({ id: ID });
      expect(await status(ID)).toBe('CONFIRMED');
    });
    test('replaying a release that already applied stays a harmless no-op', async () => {
      await strict.reserve(job(ID, 'u1'));
      await strict.release({ id: ID, sku: 'phone', status: 'CANCELLED' });
      await expect(strict.release({ id: ID, sku: 'phone', status: 'CANCELLED' })).resolves.toBeUndefined();
      expect(await avail()).toBe(2);
    });
    test.each([['release', { id: 'r1', sku: 'phone', status: 'CANCELLED' }], ['confirm', { id: 'r1' }]])(
      'a %s is not lost when the reserve lands between its update and its check (checks first, then updates)', async (name, data) => {
        // a scripted connection: the update misses (the reserve has not committed), and the reserve commits
        // straight after that miss. A handler that updates first and checks afterwards sees the row, decides
        // "already applied" and drops the job; one that checks first sees nothing and retries.
        let landed = false; const seen = [];
        const fakeDb = { connect: async () => ({ release() {}, query: async (q) => {
          seen.push(String(q).trim().split(/\s+/).slice(0, 2).join(' '));
          if (/^\s*SELECT 1 FROM reservations/.test(q)) return { rowCount: landed ? 1 : 0, rows: landed ? [{}] : [] };
          if (/^\s*UPDATE reservations/.test(q)) { landed = true; return { rowCount: 0, rows: [] }; }
          return { rowCount: 0, rows: [] };
        } }), query: async () => ({ rowCount: 0, rows: [] }) };
        const hh = createPersistHandlers({ db: fakeDb, metrics, log: silent, strictOrder: true });
        await expect(hh[name](data)).rejects.toThrow(/not saved yet/);
        expect(seen.filter((s) => /^(SELECT|UPDATE)/.test(s))[0]).toBe('SELECT 1');   // the check comes first
      });
    test('the default (write-through) handlers keep ignoring a release for an unknown reservation', async () => {
      await expect(h.release({ id: ID, sku: 'phone', status: 'CANCELLED' })).resolves.toBeUndefined();
    });
  });

  test('reserve inserts a HELD row and decrements stock', async () => {
    expect(await h.reserve(job('00000000-0000-0000-0000-000000000001', 'u1'))).toBe('OK');
    expect(await avail()).toBe(1);
    expect(await status('00000000-0000-0000-0000-000000000001')).toBe('HELD');
  });
  test('the same reservation delivered twice is a DUP and stock moves once', async () => {
    const j = job('00000000-0000-0000-0000-000000000001', 'u1');
    await h.reserve(j);
    expect(await h.reserve(j)).toBe('DUP');
    expect(await avail()).toBe(1);
  });
  test('the stock row at zero refuses the reservation (final oversell guard) and marks it REJECTED', async () => {
    await db.query(`UPDATE inventory SET available = 0`);
    expect(await h.reserve(job('00000000-0000-0000-0000-000000000002', 'u2'))).toBe('REJECTED');
    expect(await status('00000000-0000-0000-0000-000000000002')).toBe('REJECTED');
    expect(await avail()).toBe(0);
    expect(metrics.oversellGuard.inc).toHaveBeenCalled();
  });
  test('release frees a HELD unit exactly once, never beyond the total', async () => {
    const id = '00000000-0000-0000-0000-000000000003';
    await h.reserve(job(id, 'u3'));
    await h.release({ id, sku: 'phone', status: 'CANCELLED' });
    await h.release({ id, sku: 'phone', status: 'CANCELLED' });     // duplicate delivery
    expect(await avail()).toBe(2);
    expect(await status(id)).toBe('CANCELLED');
    await db.query(`UPDATE inventory SET available = 2`);
    await h.release({ id: '00000000-0000-0000-0000-0000000000ff', sku: 'phone', status: 'EXPIRED' }); // unknown id
    expect(await avail()).toBe(2);
  });
  test('confirm moves HELD to CONFIRMED and is a no-op afterwards', async () => {
    const id = '00000000-0000-0000-0000-000000000004';
    await h.reserve(job(id, 'u4'));
    await h.confirm({ id });
    expect(await status(id)).toBe('CONFIRMED');
    await h.release({ id, sku: 'phone', status: 'EXPIRED' });       // a confirmed unit can never be released
    expect(await status(id)).toBe('CONFIRMED');
    expect(await avail()).toBe(1);
  });
  test('a database error rolls the transaction back and is re-thrown', async () => {
    const bad = createPersistHandlers({ db: { connect: async () => ({ query: async (q) => { if (/INSERT/.test(q)) throw new Error('disk full'); }, release() {} }) }, metrics, log: silent });
    await expect(bad.reserve(job('00000000-0000-0000-0000-000000000005', 'u5'))).rejects.toThrow('disk full');
  });
});

// ======================================================================================== queue (inline)
describe('inline persistence queue', () => {
  let errSpy;
  beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => errSpy.mockRestore());

  test('runs jobs strictly in order, even when an earlier one is slow', async () => {
    const q = createProducer({ queueMode: 'inline' });
    const order = [];
    q.attach({ slow: async () => { await sleep(30); order.push('slow'); }, fast: async () => { order.push('fast'); } });
    q.add('slow', {}); q.add('fast', {});
    await q.drain();
    expect(order).toEqual(['slow', 'fast']);
  });
  test('a failing job is logged and does not stop the jobs behind it', async () => {
    const q = createProducer({ queueMode: 'inline' });
    const done = [];
    q.attach({ boom: async () => { throw new Error('nope'); }, ok: async (d) => { done.push(d.n); } });
    q.add('ok', { n: 1 }); q.add('boom', {}); q.add('ok', { n: 2 });
    await q.close();
    expect(done).toEqual([1, 2]);
    expect(errSpy).toHaveBeenCalled();
  });
  test('the inline worker is a harmless stub', async () => {
    await expect(startWorker({ queueMode: 'inline' }, {}).close()).resolves.toBeUndefined();
  });
});

// BullMQ needs a real Redis: this runs with `npm run test:real` and is skipped otherwise.
(process.env.REAL_INFRA === '1' ? describe : describe.skip)('BullMQ persistence queue (real Redis)', () => {
  test('a job added by the producer is delivered to the worker handler, in order', async () => {
    const url = process.env.TEST_REDIS_URL || 'redis://localhost:6390';
    const Redis = require('ioredis'); const r = new Redis(url); await r.flushall(); r.disconnect();
    const cfg = { queueMode: 'bullmq', redisUrl: url };
    const got = [];
    const handlers = { confirm: async (d) => { got.push(d.id); } };
    const producer = createProducer(cfg);
    const worker = startWorker(cfg, handlers);
    await producer.add('confirm', { id: 'a' }); await producer.add('confirm', { id: 'b' });
    for (let i = 0; i < 100 && got.length < 2; i++) await sleep(50);
    await producer.drain();
    await worker.close(); await producer.close();
    expect(got).toEqual(['a', 'b']);
  }, 20000);

  test('worker concurrency comes from the config: 4 slow jobs overlap instead of running one by one', async () => {
    const url = process.env.TEST_REDIS_URL || 'redis://localhost:6390';
    const Redis = require('ioredis'); const r = new Redis(url); await r.flushall(); r.disconnect();
    const cfg = { queueMode: 'bullmq', redisUrl: url, workerConcurrency: 4 };
    let running = 0, peak = 0; const done = [];
    const handlers = { confirm: async (d) => { running++; peak = Math.max(peak, running); await sleep(300); running--; done.push(d.id); } };
    const producer = createProducer(cfg);
    const worker = startWorker(cfg, handlers);
    expect(worker.concurrency).toBe(4);
    for (const id of ['a', 'b', 'c', 'd']) await producer.add('confirm', { id });
    for (let i = 0; i < 100 && done.length < 4; i++) await sleep(50);
    await producer.drain();
    await worker.close(); await producer.close();
    expect(done).toHaveLength(4);
    expect(peak).toBe(4);
  }, 20000);
});

// ======================================================================================== notifier
describe('notifier', () => {
  let redis, n, servers = [];
  afterEach(async () => {
    if (n) await n.stop();
    if (redis) redis.disconnect();
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r)))); servers = [];
  });
  const fakeSse = () => { const chunks = []; return { chunks, write: (c) => chunks.push(c), end() { this.ended = true; } }; };

  test('delivers an event to the right customer as an SSE frame, and to nobody else', async () => {
    redis = createRedis({}, { mock: true });
    n = createNotifier({ redis, config: {}, log: silent });
    await n.start();
    const a = fakeSse(); const b = fakeSse();
    n.attach('alice', a); n.attach('bob', b);
    n.notify('alice', 'PROMOTED', { reservationId: 'r1' });
    await sleep(60);
    expect(a.chunks).toHaveLength(1);
    expect(a.chunks[0]).toMatch(/^event: PROMOTED\ndata: .*"reservationId":"r1"/);
    expect(b.chunks).toHaveLength(0);
  });
  test('after detaching, a customer receives nothing; several tabs of one customer all receive it', async () => {
    redis = createRedis({}, { mock: true });
    n = createNotifier({ redis, config: {}, log: silent });
    await n.start();
    const t1 = fakeSse(); const t2 = fakeSse();
    const off1 = n.attach('alice', t1); n.attach('alice', t2);
    n.notify('alice', 'PAID'); await sleep(60);
    expect([t1.chunks.length, t2.chunks.length]).toEqual([1, 1]);
    off1(); off1();                                                   // detaching twice is harmless
    n.notify('alice', 'PAID'); await sleep(60);
    expect([t1.chunks.length, t2.chunks.length]).toEqual([1, 2]);
  });
  test('stop() closes every open stream', async () => {
    redis = createRedis({}, { mock: true });
    n = createNotifier({ redis, config: {}, log: silent });
    await n.start();
    const a = fakeSse(); n.attach('alice', a);
    await n.stop();
    expect(a.ended).toBe(true);
    n = null;
  });
  test('the optional webhook receives only the opaque user id and event, and a failing webhook never throws', async () => {
    const bodies = []; let status = 200;
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { bodies.push(JSON.parse(b)); res.statusCode = status; res.end('{}'); }); });
    servers.push(srv); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    redis = createRedis({}, { mock: true });
    n = createNotifier({ redis, config: { notifyWebhookUrl: `http://127.0.0.1:${srv.address().port}/hook` }, log: silent });
    n.notify('alice', 'PAID', { orderId: 'o1' });
    await sleep(150);
    expect(bodies).toHaveLength(1);
    expect(Object.keys(bodies[0]).sort()).toEqual(['at', 'data', 'type', 'userId']);   // no email / name / phone anywhere
    expect(bodies[0]).toMatchObject({ userId: 'alice', type: 'PAID' });
    status = 500;
    expect(() => n.notify('alice', 'PAID')).not.toThrow();
    await sleep(100);
  });
  test('an unreachable webhook and a failing publish are logged, not thrown', async () => {
    redis = createRedis({}, { mock: true });
    const errors = [];
    n = createNotifier({ redis, config: { notifyWebhookUrl: 'http://127.0.0.1:1/never' }, log: { log() {}, error: (...a) => errors.push(a.join(' ')) } });
    redis.publish = async () => { throw new Error('pubsub down'); };
    expect(() => n.notify('alice', 'PAID')).not.toThrow();
    await sleep(200);
    expect(errors.join('\n')).toMatch(/publish failed/);
    expect(errors.join('\n')).toMatch(/webhook failed/);
  });
});

// ======================================================================================== payment providers
describe('mock payment provider', () => {
  const p = createMockProvider({ config: { paymentWebhookSecret: 'wh' }, log: silent });
  test('creates unique order ids and tells the browser how to pay', async () => {
    const a = (await p.createOrder()).providerOrderId; const b = (await p.createOrder()).providerOrderId;
    expect(a).toMatch(/^pay_[0-9a-f]{20}$/); expect(a).not.toBe(b);
    expect(p.clientConfig({ providerOrderId: a, amount: 10000 })).toEqual({ provider: 'mock', paymentId: a, amount: 10000 });
  });
  test('verifies webhook signatures from the x-signature header', () => {
    const body = Buffer.from('{"a":1}');
    expect(p.verifyWebhook(body, { 'x-signature': mw.sign('wh', body) })).toBe(true);
    expect(p.verifyWebhook(body, { 'x-signature': 'nope' })).toBe(false);
    expect(p.verifyWebhook(body, {})).toBe(false);
  });
  test('parses a webhook body, rejecting incomplete ones and treating any non-success as failed', () => {
    expect(p.parseWebhook({ eventId: 'e', paymentId: 'p', status: 'success' })).toEqual({ eventId: 'e', orderId: 'p', providerPaymentId: 'p', status: 'success' });
    expect(p.parseWebhook({ eventId: 'e', paymentId: 'p', status: 'declined' }).status).toBe('failed');
    for (const bad of [null, {}, { eventId: 'e' }, { eventId: 'e', paymentId: 'p' }]) expect(p.parseWebhook(bad)).toBeNull();
  });
  test('refund succeeds', async () => { expect(await p.refund({ providerPaymentId: 'p', amount: 1 })).toEqual({ ok: true }); });
});

describe('Razorpay provider (pure parts)', () => {
  const cfg = { razorpayBaseUrl: 'https://rzp.invalid/', razorpayKeyId: 'rzp_k', razorpayKeySecret: 's', paymentWebhookSecret: 'wh' };
  const p = createRazorpayProvider({ config: cfg, log: silent });
  const evt = (event, extra = {}) => ({ event, payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', ...extra } } } });

  test('client config converts rupees to paise', () => {
    expect(p.clientConfig({ providerOrderId: 'order_1', amount: 10000 })).toEqual({ provider: 'razorpay', keyId: 'rzp_k', orderId: 'order_1', amount: 1000000, currency: 'INR' });
  });
  test('captured and paid events are success, failed is failed, anything else is ignored', () => {
    expect(p.parseWebhook(evt('payment.captured'), {}).status).toBe('success');
    expect(p.parseWebhook(evt('order.paid'), {}).status).toBe('success');
    expect(p.parseWebhook(evt('payment.failed'), {}).status).toBe('failed');
    expect(p.parseWebhook(evt('refund.created'), {}).status).toBe('ignore');
  });
  test('the event id comes from the header, or is derived so a redelivery still de-duplicates', () => {
    expect(p.parseWebhook(evt('payment.captured'), { 'x-razorpay-event-id': 'evt_9' }).eventId).toBe('evt_9');
    expect(p.parseWebhook(evt('payment.captured'), {}).eventId).toBe('payment.captured:pay_1');
  });
  test('payloads without an order id are rejected', () => {
    for (const bad of [null, {}, { event: 'payment.captured' }, evt('payment.captured', { order_id: undefined })]) expect(p.parseWebhook(bad, {})).toBeNull();
  });
  test('signature must be the HMAC of the raw body', () => {
    const body = Buffer.from('{"x":1}');
    const sig = crypto.createHmac('sha256', 'wh').update(body).digest('hex');
    expect(p.verifyWebhook(body, { 'x-razorpay-signature': sig })).toBe(true);
    expect(p.verifyWebhook(body, { 'x-razorpay-signature': sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0') })).toBe(false);
    expect(p.verifyWebhook(body, {})).toBe(false);
  });
});

// ======================================================================================== infra
describe('infra factories', () => {
  test('the in-memory Redis and Postgres come up with the schema applied', async () => {
    const redis = createRedis({}, { mock: true });
    await redis.set('k', 'v'); expect(await redis.get('k')).toBe('v');
    const db = await createDb({}, { mock: true });
    const t = await db.query(`SELECT 1 FROM inventory LIMIT 1`);
    expect(t.rows).toEqual([]);
    await db.end(); redis.disconnect();
  });
});

// ======================================================================================== Postgres outage behaviour
describe('Postgres pool resilience', () => {
  const net = require('net');

  test('a dropped idle connection is logged, and does not kill the process', () => {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: 'postgres://u:p@127.0.0.1:1/x' });
    const dropped = () => pool.emit('error', new Error('terminating connection due to administrator command'));
    expect(dropped).toThrow();                      // an unprotected pool: Node treats the event as fatal (this is what crashed api-2)
    const log = { error: jest.fn() };
    expect(hardenPool(pool, log)).toBe(pool);
    expect(dropped).not.toThrow();                  // protected: it is only logged
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toMatch(/idle connection lost.*terminating connection/);
  });

  test('the pool waits at most 2 seconds for a connection by default, and the limit is configurable', () => {
    expect(poolOptions({ databaseUrl: 'postgres://x', dbConnectTimeoutMs: 2000 })).toMatchObject({ connectionString: 'postgres://x', max: 20, connectionTimeoutMillis: 2000 });
    expect(poolOptions({ databaseUrl: 'postgres://x', dbConnectTimeoutMs: 750 }).connectionTimeoutMillis).toBe(750);
    expect(withEnv(cleanEnv(), () => loadConfig()).dbConnectTimeoutMs).toBe(2000);
    expect(withEnv(cleanEnv({ DB_CONNECT_TIMEOUT_MS: '500' }), () => loadConfig()).dbConnectTimeoutMs).toBe(500);
  });

  test('a database that accepts the connection but never answers fails fast instead of hanging', async () => {
    const held = [];
    const server = net.createServer((sock) => held.push(sock));     // a "frozen" Postgres: connects, then says nothing
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const started = Date.now();
    try {
      await expect(createDb({ databaseUrl: `postgres://u:p@127.0.0.1:${server.address().port}/x`, dbConnectTimeoutMs: 300 }, { log: { error() {}, warn() {} } }))
        .rejects.toThrow(/timeout/i);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      held.forEach((sock) => sock.destroy());
      await new Promise((r) => server.close(r));
    }
  }, 10000);
});

// ======================================================================================== the HTTP layer: routes not covered elsewhere
describe('HTTP routes: health, config, admin, metrics, dev helpers, streams', () => {
  let t, srv;
  afterEach(async () => { if (srv) await new Promise((r) => srv.close(r)); srv = null; if (t) await t.close(); t = null; });
  const listen = () => new Promise((r) => { srv = http.createServer(t.app).listen(0, '127.0.0.1', () => r(srv.address().port)); });
  const firstChunk = (port, path) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => { res.once('data', (d) => { res.destroy(); resolve({ status: res.statusCode, type: res.headers['content-type'], text: String(d) }); }); });
    req.on('error', reject);
  });

  test('/health and /api/config', async () => {
    t = await build();
    expect((await request(t.app).get('/health')).body).toEqual({ ok: true });
    const c = (await request(t.app).get('/api/config')).body;
    expect(c).toMatchObject({ paymentProvider: 'mock', turnstileSiteKey: '', demoLogin: true });
    expect(c.razorpayKeyId).toBeUndefined();
  });

  test('the sale status carries price, hold length and a status that follows the clock', async () => {
    t = await build({ totalStock: 4 });
    expect((await request(t.app).get('/api/sale/phone')).body).toMatchObject({ status: 'LIVE', stock: 4, total: 4, salePrice: 10000, originalPrice: 20000, discountPercent: 50, holdSeconds: 300, lineFull: false });
    await t.close(); t = await build({ saleStartAt: Date.now() + 3600e3 });
    expect((await request(t.app).get('/api/sale/phone')).body.status).toBe('UPCOMING');
    await t.close(); t = await build({ saleEndAt: Date.now() - 60_000 });
    expect((await request(t.app).get('/api/sale/phone')).body.status).toBe('ENDED');
    await t.close(); t = await build({ totalStock: 1 });
    await t.cart('only');
    expect((await request(t.app).get('/api/sale/phone')).body.status).toBe('SOLD_OUT');
    expect((await request(t.app).get('/api/sale/nope')).status).toBe(404);
  });

  test('admin reconcile needs the token; metrics are exposed in Prometheus format', async () => {
    t = await build();
    expect((await request(t.app).get('/api/admin/reconcile')).status).toBe(403);
    expect((await request(t.app).get('/api/admin/reconcile').set('x-admin-token', 'wrong')).status).toBe(403);
    const ok = await request(t.app).get('/api/admin/reconcile').set('x-admin-token', t.config.adminToken);
    expect(ok.body).toMatchObject({ invariantOk: true, drift: 0, total: 10 });
    const m = await request(t.app).get('/metrics');
    expect(m.status).toBe(200);
    expect(m.text).toMatch(/flashsale_stock_remaining/);
    expect(m.text).toMatch(/# HELP flashsale_reserve_total/);
  });

  test('dev helpers: mint a token, list holders, expire, reset, and refuse bad input', async () => {
    t = await build({ totalStock: 3 });
    expect((await request(t.app).post('/api/dev/token').send({ userId: 'bad id!' })).status).toBe(400);
    expect((await request(t.app).post('/api/dev/token').send({})).status).toBe(400);
    const tok = (await request(t.app).post('/api/dev/token').send({ userId: 'dev-user' })).body.token;
    expect(verifyJwt(tok, t.config.jwtSecret).sub).toBe('dev-user');
    // the minted token really authenticates
    const viaToken = await request(t.app).post('/api/sale/phone/cart').set('authorization', 'Bearer ' + tok).send();
    expect(viaToken.status).toBe(201);
    const holders = (await request(t.app).get('/api/dev/holders')).body;
    expect(holders.reservations.map((r) => [r.userId, r.status])).toEqual([['dev-user', 'HELD']]);
    expect((await request(t.app).post('/api/dev/expire')).body).toMatchObject({ released: 1 });
    expect((await request(t.app).post('/api/dev/reset')).body).toEqual({ ok: true, stock: 3 });
    expect((await request(t.app).get('/api/dev/holders')).body.reservations).toEqual([]);
  });

  test('with dev routes off (production) none of the demo helpers exist', async () => {
    t = await build({ enableDevRoutes: false });
    for (const [m, p] of [['post', '/api/dev/token'], ['get', '/api/dev/holders'], ['post', '/api/dev/expire'], ['post', '/api/dev/reset'], ['post', '/api/dev/pay/x']]) {
      expect((await request(t.app)[m](p).send({})).status).toBe(404);
    }
  });

  test('the dev payment simulator reports success, failure and unknown payments', async () => {
    t = await build({ totalStock: 2 });
    const c = await t.cart('payer');
    const o = (await request(t.app).post(`/api/checkout/${c.body.reservationId}`).set('x-user-id', 'payer').send()).body;
    expect((await request(t.app).post('/api/dev/pay/pay_unknown').send({})).body.outcome).toBe('UNKNOWN_PAYMENT');
    expect((await request(t.app).post(`/api/dev/pay/${o.paymentId}`).send({ status: 'failed' })).body.outcome).toBe('PAYMENT_FAILED');
    expect((await request(t.app).post(`/api/dev/pay/${o.paymentId}`).send({})).body.outcome).toBe('PAID');
  });

  test('the webhook endpoint rejects bad signatures, bad bodies, and unknown payments', async () => {
    t = await build();
    const body = JSON.stringify({ eventId: 'e1', paymentId: 'p1', status: 'success' });
    const post = (sig, b = body) => request(t.app).post('/api/webhooks/payment').set('content-type', 'application/json').set('x-signature', sig).send(b);
    expect((await post('bad')).status).toBe(401);
    const incomplete = JSON.stringify({ eventId: 'e1' });
    expect((await post(t.svc.sign(incomplete), incomplete)).status).toBe(400);
    const r = await post(t.svc.sign(body));
    expect(r.status).toBe(200); expect(r.body.outcome).toBe('UNKNOWN_PAYMENT');
  });

  test('reservation endpoints: read your own, cannot read or cancel anyone else\'s, cancel twice is refused', async () => {
    t = await build({ totalStock: 2 });
    const c = await t.cart('owner'); const id = c.body.reservationId;
    expect((await request(t.app).get(`/api/reservations/${id}`).set('x-user-id', 'owner')).body).toMatchObject({ id, userId: 'owner', status: 'HELD' });
    expect((await request(t.app).get(`/api/reservations/${id}`).set('x-user-id', 'other')).status).toBe(404);
    expect((await request(t.app).delete(`/api/reservations/${id}`).set('x-user-id', 'other')).status).toBe(404);
    expect((await request(t.app).delete(`/api/reservations/${id}`).set('x-user-id', 'owner')).body.released).toBe(true);
    expect((await request(t.app).delete(`/api/reservations/${id}`).set('x-user-id', 'owner')).status).toBe(409);
  });

  test('leaving the waiting line is reported truthfully', async () => {
    t = await build({ totalStock: 1 });
    await t.cart('holder'); await t.cart('waiter');
    const leave = () => request(t.app).delete('/api/sale/phone/waitlist').set('x-user-id', 'waiter');
    expect((await leave()).body).toEqual({ left: true });
    expect((await leave()).body).toEqual({ left: false });
  });

  test('an unexpected internal error becomes a retryable 503, never a stack trace', async () => {
    t = await build();
    t.svc.inventory.stockLeft = async () => { throw new Error('redis exploded at /secret/path'); };
    const r = await request(t.app).get('/api/sale/phone');
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
    expect(JSON.stringify(r.body)).not.toMatch(/secret|exploded/);
  });

  test('the live stock stream sends the sale state as server-sent events', async () => {
    t = await build({ totalStock: 7 });
    const port = await listen();
    const c = await firstChunk(port, '/api/sale/phone/stream');
    expect(c.status).toBe(200);
    expect(c.type).toMatch(/text\/event-stream/);
    expect(JSON.parse(c.text.replace(/^data: /, '')).stock).toBe(7);
  });

  test('the per-customer stream needs identity, then greets the customer', async () => {
    t = await build();
    const port = await listen();
    expect((await firstChunk(port, '/api/me/events')).status).toBe(401);
    const c = await firstChunk(port, '/api/me/events?user=viewer-1');
    expect(c.status).toBe(200);
    expect(c.text).toMatch(/^event: hello\ndata: .*"userId":"viewer-1"/);
  });

  test('PERSIST_MODE=async queues the Postgres write instead of doing it before replying', async () => {
    t = await build({ totalStock: 2, persistMode: 'async' });
    const r = await t.cart('fast');
    expect(r.status).toBe(201);
    await t.drain();                                                    // the queue catches up
    const row = await t.db.query('SELECT status FROM reservations WHERE id=$1', [r.body.reservationId]);
    expect(row.rows[0].status).toBe('HELD');
    const c = await request(t.app).delete(`/api/reservations/${r.body.reservationId}`).set('x-user-id', 'fast');
    expect(c.body.released).toBe(true);
    await t.drain();
    expect((await t.db.query('SELECT available FROM inventory')).rows[0].available).toBe(2);
  });

  test('register and login reject bad bodies without leaking which part was wrong', async () => {
    t = await build();
    expect((await request(t.app).post('/api/auth/register').send()).status).toBe(400);
    expect((await request(t.app).post('/api/auth/register').send({ email: 'nope', password: 'longenough1' })).status).toBe(400);
    expect((await request(t.app).post('/api/auth/login').send({})).status).toBe(401);
  });
});
