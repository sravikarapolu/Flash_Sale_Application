'use strict';
const path = require('path');
const express = require('express');
const { salePrice } = require('./config');
const { createInventory } = require('./inventory');
const { createPayments } = require('./payments');
const { createAuth } = require('./auth');
const { createNotifier } = require('./notifier');
const { createMockProvider } = require('./providers/mock');
const { createRazorpayProvider } = require('./providers/razorpay');
const { loadShedder, rateLimiter, makeRequireUser, sign, turnstile } = require('./middleware');
const { createPersistHandlers } = require('./persist');

const HTTP = { RESERVED: 201, ALREADY_RESERVED: 200, SOLD_OUT: 409, NOT_STARTED: 425, ENDED: 410 };

function createApp({ config, redis, db, queue, metrics, log = console }) {
  const price = salePrice(config);

  // ---- persistence: write-through for winners, durable queue as the retry safety net
  const handlers = createPersistHandlers({ db, metrics, log, strictOrder: config.persistMode === 'async' });
  queue.attach(handlers);
  const persist = {
    async soft(name, data) {
      if (config.persistMode === 'async') { await queue.add(name, data); return; }
      try { await handlers[name](data); } catch (e) {
        log.error(`[persist] ${name} failed, queued for retry: ${e.message}`);
        await queue.add(name, data);
      }
    },
    reserve: config.persistMode === 'async'
      ? async (job) => { await queue.add('reserve', job); return 'OK'; }
      : (job) => handlers.reserve(job),
  };

  const notifier = createNotifier({ redis, config, log });
  const inventory = createInventory({ redis, db, persist, notify: notifier.notify, metrics, config, log });
  const auth = createAuth({ db, config });
  const provider = config.paymentProvider === 'razorpay'
    ? createRazorpayProvider({ config, log }) : createMockProvider({ config, log });
  const payments = createPayments({ db, inventory, config, price, provider, notify: notifier.notify, log });
  const keys = inventory.keys;

  const requireUser = makeRequireUser({ config, auth });
  const requireUserSse = makeRequireUser({ config, auth, allowQuery: true });

  const app = express();
  app.set('trust proxy', true); // behind the edge gate / ALB: req.ip = real client
  app.disable('x-powered-by');
  app.use(loadShedder({ maxInflight: config.maxInflight, metrics }));
  app.use(express.json({
    limit: '10kb',
    verify: (req, _res, buf) => { req.rawBody = buf; }, // exact bytes for HMAC check
  }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const checkSku = (req, res, next) =>
    (req.params.sku === config.sku ? next() : res.status(404).json({ error: 'UNKNOWN_SKU' }));
  const limiter = rateLimiter({ redis, keys, config, metrics });
  const byIp = (req, _res, next) => { req.userId = `ip:${req.ip}`; next(); }; // anonymous endpoints
  const botCheck = turnstile({ config, metrics, log });

  // ---------- public, cacheable ----------
  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.get('/api/config', (_req, res) => res.json({
    paymentProvider: config.paymentProvider,
    razorpayKeyId: config.paymentProvider === 'razorpay' ? config.razorpayKeyId : undefined,
    turnstileSiteKey: config.turnstileSecret ? config.turnstileSiteKey : '',
    demoLogin: config.allowDemoHeader,
  }));

  const saleStatus = async () => {
    const stock = await inventory.stockLeft();
    const now = await inventory.redisNowMs();
    let status = 'LIVE';
    if (now < config.saleStartAt) status = 'UPCOMING';
    else if (config.saleEndAt && now > config.saleEndAt) status = 'ENDED';
    else if (stock <= 0) status = 'SOLD_OUT';
    return {
      sku: config.sku, total: config.totalStock, originalPrice: config.originalPrice,
      discountPercent: config.discountPercent, salePrice: price, startsAt: config.saleStartAt,
      serverNow: now, // clients use this to show a countdown on the SERVER's clock, not theirs
      status, stock, lineFull: inventory.state.lineFull, holdSeconds: config.holdTtlSec,
    };
  };

  app.get('/api/sale/:sku', checkSku, async (_req, res, next) => {
    try {
      res.set('Cache-Control', 'public, max-age=1'); // CDN absorbs the browse storm
      res.json(await saleStatus());
    } catch (e) { next(e); }
  });

  // Live stock via Server-Sent Events: one shared timer, many clients.
  const sseClients = new Set();
  app.get('/api/sale/:sku/stream', checkSku, async (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    try { res.write(`data: ${JSON.stringify(await saleStatus())}\n\n`); } catch (_) { /* ignore */ }
  });

  // ---------- accounts ----------
  app.post('/api/auth/register', byIp, limiter, async (req, res, next) => {
    try {
      const r = await auth.register(req.body && req.body.email, req.body && req.body.password);
      if (r.error) return res.status(r.error === 'EMAIL_TAKEN' ? 409 : 400).json({ error: r.error });
      res.status(201).json(r);
    } catch (e) { next(e); }
  });
  app.post('/api/auth/login', byIp, limiter, async (req, res, next) => {
    try {
      const r = await auth.login(req.body && req.body.email, req.body && req.body.password);
      if (r.error) return res.status(401).json({ error: r.error });
      res.json(r);
    } catch (e) { next(e); }
  });

  // ---------- the hot path ----------
  app.post('/api/sale/:sku/cart', checkSku, requireUser, limiter, botCheck, async (req, res, next) => {
    const stop = metrics.latency.startTimer();
    try {
      // Tell the edge gate whether it can answer "sold out" on our behalf (see edge/).
      res.set('X-Line-Full', inventory.state.lineFull ? '1' : '0');

      const idemKey = req.get('idempotency-key');
      const idemRedisKey = idemKey ? keys.idem(req.userId, idemKey.slice(0, 80)) : null;
      if (idemRedisKey) {
        const cached = await redis.get(idemRedisKey);
        if (cached) {
          const c = JSON.parse(cached);
          // replay only while the reservation is still alive; a stale "reserved" must not outlive the hold
          const cur = c.body && c.body.reservationId ? await inventory.getReservation(c.body.reservationId) : null;
          if (cur && (cur.status === 'HELD' || cur.status === 'CONFIRMED')) return res.status(c.status).json(c.body);
        }
      }

      // Short-circuit: known sold out => skip the reserve script. One Redis round trip both
      // checks "do you already hold a unit?" (then fall through so you get your reservation
      // back on reload/retry) and puts everyone else in line.
      if (inventory.state.soldOut) {
        const line = await inventory.joinLine(req.userId);
        if (!line.holds) {
          metrics.reserve.inc({ result: 'sold_out_fast' });
          return res.status(409).json({ error: 'SOLD_OUT', waitlisted: line.position !== null, waitlistPosition: line.position, lineClosed: line.closed });
        }
      }

      const r = await inventory.reserve(req.userId);
      metrics.reserve.inc({ result: r.result.toLowerCase() });

      const status = HTTP[r.result];
      const ok = r.result === 'RESERVED' || r.result === 'ALREADY_RESERVED';
      const body = ok
        ? { reservationId: r.reservationId, status: 'HELD', alreadyReserved: r.result === 'ALREADY_RESERVED',
            expiresAt: r.expiresAt, price }
        : { error: r.result };
      if (r.result === 'SOLD_OUT') {
        body.waitlisted = r.waitlistPosition !== null;
        body.waitlistPosition = r.waitlistPosition;
        body.lineClosed = !!r.lineClosed;   // every unit is sold for good: there is nothing to wait for
      }
      if (r.result === 'ALREADY_RESERVED') {
        const existing = await inventory.getReservation(r.reservationId);
        if (existing) { body.expiresAt = existing.expiresAt; body.status = existing.status; }
      }

      // Only successful answers are replayable. SOLD_OUT / NOT_STARTED must always see live state.
      if (idemRedisKey && ok) await redis.set(idemRedisKey, JSON.stringify({ status, body }), 'EX', 3600);
      res.status(status).json(body);
    } catch (e) { next(e); } finally { stop(); }
  });

  // "Where am I?" Poll this after SOLD_OUT: it turns HELD the moment you are promoted.
  app.get('/api/sale/:sku/me', checkSku, requireUser, async (req, res, next) => {
    try { res.set('Cache-Control', 'no-store'); res.json(await inventory.myStatus(req.userId)); }
    catch (e) { next(e); }
  });

  app.delete('/api/sale/:sku/waitlist', checkSku, requireUser, async (req, res, next) => {
    try { res.json({ left: await inventory.leaveWaitlist(req.userId) }); } catch (e) { next(e); }
  });

  // Live notifications for THIS customer (your turn / expired / paid), pushed over SSE.
  app.get('/api/me/events', requireUserSse, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(`event: hello\ndata: ${JSON.stringify({ userId: req.userId })}\n\n`);
    const detach = notifier.attach(req.userId, res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); detach(); });
  });

  const ownReservation = async (req, res) => {
    const r = await inventory.getReservation(req.params.id);
    if (!r || r.userId !== req.userId) { res.status(404).json({ error: 'NOT_FOUND' }); return null; }
    return r;
  };

  app.get('/api/reservations/:id', requireUser, async (req, res, next) => {
    try {
      const r = await ownReservation(req, res);
      if (r) res.json(r);
    } catch (e) { next(e); }
  });

  // User gives up the cart: unit goes straight to the next customer in line.
  app.delete('/api/reservations/:id', requireUser, async (req, res, next) => {
    try {
      const r = await ownReservation(req, res);
      if (!r) return;
      const out = await inventory.release(r.id, 'CANCELLED');
      res.status(out.released ? 200 : 409).json({
        released: out.released,
        passedTo: out.promoted ? 'next customer on the waitlist' : null, // never reveal who
      });
    } catch (e) { next(e); }
  });

  // ---------- checkout & payment ----------
  app.post('/api/checkout/:id', requireUser, limiter, async (req, res, next) => {
    try {
      const r = await ownReservation(req, res);
      if (!r) return;
      if (r.status !== 'HELD') return res.status(409).json({ error: 'RESERVATION_' + r.status });
      if (r.expiresAt < Date.now()) return res.status(410).json({ error: 'RESERVATION_EXPIRED' });
      const order = await payments.createOrder(r, config.sku);
      res.status(201).json({ ...order, currency: 'INR', expiresAt: r.expiresAt });
    } catch (e) { next(e); }
  });

  // Gateway -> us. Signature-checked and idempotent; the provider decides the format.
  app.post('/api/webhooks/payment', async (req, res, next) => {
    try {
      if (!provider.verifyWebhook(req.rawBody, req.headers)) return res.status(401).json({ error: 'BAD_SIGNATURE' });
      const evt = provider.parseWebhook(req.body || {}, req.headers);
      if (!evt) return res.status(400).json({ error: 'BAD_PAYLOAD' });
      if (evt.status === 'ignore') return res.json({ outcome: 'IGNORED' });
      res.json({ outcome: await payments.handleWebhook(evt) });
    } catch (e) { next(e); }
  });

  // The allocation audit log, oldest first. `after` = last id already seen (paging), `limit` up to 1000.
  const auditPage = async (req, res, next) => {
    try {
      const after = Math.max(0, parseInt(req.query.after, 10) || 0);
      const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
      const events = (await inventory.listAudit({ after, limit })).map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
      res.set('Cache-Control', 'no-store');
      res.json({ events, count: events.length });
    } catch (e) { next(e); }
  };

  if (config.enableDevRoutes) {
    app.get('/api/dev/audit', auditPage);

    // Read-only summary behind the demo pages' proof panel: is anything oversold, do Redis and Postgres agree,
    // is the audit log complete, and what were the latest decisions.
    app.get('/api/dev/proof', async (_req, res, next) => {
      try {
        const r = await inventory.reconcile();
        res.set('Cache-Control', 'no-store');
        res.json({
          total: r.total, available: r.redisStock, held: r.heldInRedis, paid: r.confirmedInDb,
          waiting: await inventory.waitlistSize(),
          oversold: Math.max(0, r.heldInRedis + r.confirmedInDb - r.total),
          storesAgree: r.drift === 0, drift: r.drift, accounted: r.invariantOk,
          audit: { ...r.audit, missing: (r.audit.missing || []).length }, trail: await inventory.recentAudit(12), checkedAt: new Date().toISOString(),
        });
      } catch (e) { next(e); }
    });

    // Demo helper: mint a real JWT for any id (so the demo pages use the same auth path as production).
    app.post('/api/dev/token', (req, res) => {
      const id = req.body && req.body.userId;
      if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'BAD_USER' });
      res.json({ token: auth.tokenFor(id) });
    });

    // Demo helper: the server's live ledger of reservations (powers the Customers page).
    app.get('/api/dev/holders', async (_req, res, next) => {
      try {
        res.set('Cache-Control', 'no-store');
        res.json({ reservations: await inventory.listReservations(), waitlist: await inventory.waitlistIds() });
      } catch (e) { next(e); }
    });

    // Demo helper: skip the hold wait, expire every unpaid hold now.
    app.post('/api/dev/expire', async (_req, res, next) => {
      try { res.json(await inventory.expireAllNow()); } catch (e) { next(e); }
    });

    // Demo helper: back to a fresh sale with full stock.
    app.post('/api/dev/reset', async (_req, res, next) => {
      try { await inventory.resetSale(); res.json({ ok: true, stock: await inventory.stockLeft() }); }
      catch (e) { next(e); }
    });

    // Plays the payment gateway (mock provider): confirms a payment through the same code path.
    app.post('/api/dev/pay/:paymentId', async (req, res, next) => {
      try {
        const status = req.body && req.body.status === 'failed' ? 'failed' : 'success';
        const eventId = (req.body && req.body.eventId) || `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const outcome = await payments.handleWebhook({
          eventId, orderId: req.params.paymentId, providerPaymentId: req.params.paymentId, status });
        res.json({ outcome, eventId });
      } catch (e) { next(e); }
    });
  }

  // ---------- ops ----------
  const admin = (req, res, next) =>
    (req.get('x-admin-token') === config.adminToken ? next() : res.status(403).json({ error: 'FORBIDDEN' }));
  app.get('/api/admin/audit', admin, auditPage);
  app.get('/api/admin/reconcile', admin, async (_req, res, next) => {
    try { res.json(await inventory.reconcile()); } catch (e) { next(e); }
  });
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', metrics.registry.contentType);
    res.end(await metrics.registry.metrics());
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (res.headersSent) return;
    // The client's fault (bad JSON, body too large, ...) is a 4xx, not "we are down".
    const st = err.status || err.statusCode;
    if (st >= 400 && st < 500) {
      return res.status(st).json({ error: st === 413 ? 'BODY_TOO_LARGE' : 'BAD_REQUEST' });
    }
    log.error('[error]', err.message);
    // Redis/Postgres down or timeout => fail closed with a retryable error, never oversell.
    res.status(503).json({ error: 'TEMPORARILY_UNAVAILABLE' });
  });

  // ---------- background jobs ----------
  const timers = [];
  const every = (ms, fn, name) => {
    const t = setInterval(() => fn().catch((e) => log.error(`[${name}]`, e.message)), ms);
    t.unref();
    timers.push(t);
  };

  async function start({ api = true, jobs = true } = {}) {
    if (config.autoSeed) await inventory.initSale();
    await inventory.refreshSoldOut();
    if (api) {
      await notifier.start();
      every(250, () => inventory.refreshSoldOut(), 'stock-poller');
      every(1000, async () => {
        if (!sseClients.size) return;
        const msg = `data: ${JSON.stringify(await saleStatus())}\n\n`;
        for (const c of sseClients) c.write(msg);
      }, 'sse');
    }
    if (jobs) {
      every(config.sweepIntervalMs, () => inventory.sweepExpired(), 'sweeper');
      every(config.reconcileIntervalMs, async () => {
        const r = await inventory.reconcile();
        if (!r.invariantOk) log.error('[reconcile] INVARIANT BROKEN', r);
      }, 'reconcile');
    }
  }

  async function stop() {
    timers.forEach(clearInterval);
    for (const c of sseClients) c.end();
    await inventory.flushAudit();
    await notifier.stop();
  }

  return { app, inventory, payments, auth, notifier, handlers, start, stop,
    sign: (body) => sign(config.paymentWebhookSecret, body) };
}

module.exports = { createApp };
