'use strict';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : v === 'true');

// A sale time must name its timezone. "2026-11-08T12:00:00" with no zone would silently be read in the
// server's own zone (UTC inside Docker, which is 5:30 PM in India), so the "12 PM" opening would be wrong
// with no warning. Refuse it at startup instead, with a working example.
const SALE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;
function saleTime(name, value, whenEmpty) {
  if (value === undefined || String(value).trim() === '') return whenEmpty;
  const text = String(value).trim();
  const at = SALE_TIME.test(text) ? Date.parse(text) : NaN;
  if (!Number.isFinite(at)) {
    throw new Error(`${name} must be a real date and time with a timezone, for example 2026-11-08T12:00:00+05:30 (or ending in Z for UTC); got "${text}"`);
  }
  return at;
}

function loadConfig(overrides = {}) {
  const e = process.env;
  const isProd = e.NODE_ENV === 'production';
  const config = {
    env: e.NODE_ENV || 'development',
    port: num(e.PORT, 3000),
    role: e.ROLE || 'all', // api | worker | all

    redisUrl: e.REDIS_URL || 'redis://localhost:6379',
    databaseUrl: e.DATABASE_URL || 'postgres://flash:flash@localhost:5432/flashsale',
    dbConnectTimeoutMs: num(e.DB_CONNECT_TIMEOUT_MS, 2000), // give up on an unreachable Postgres after this long (503, retry)
    queueMode: e.QUEUE_MODE || 'bullmq', // bullmq | inline (tests)
    workerConcurrency: num(e.WORKER_CONCURRENCY, 1), // jobs one worker process runs at once
    auditConcurrency: num(e.AUDIT_CONCURRENCY, 2),   // background audit writes at once (keeps winners' DB writes unstarved)
    // sync  = winners are written to Postgres BEFORE the 201 is returned (default, crash-safe)
    // async = queue the write (faster, but a Redis loss can lose un-persisted holds)
    persistMode: e.PERSIST_MODE || 'sync',

    // The sale (Diwali Mega Sale)
    sku: e.SKU || 'phone',
    totalStock: num(e.TOTAL_STOCK, 10),
    originalPrice: num(e.ORIGINAL_PRICE, 20000),
    discountPercent: num(e.DISCOUNT_PERCENT, 50),
    saleStartAt: saleTime('SALE_START_AT', e.SALE_START_AT, Date.now()), // e.g. 2026-11-08T12:00:00+05:30 (empty = open now)
    saleEndAt: saleTime('SALE_END_AT', e.SALE_END_AT, 0),               // empty = never ends
    saleStartExplicit: String(e.SALE_START_AT || '').trim() !== '',     // an operator chose the start (not the "open now" boot default)


    holdTtlSec: num(e.HOLD_TTL_SEC, 300), // unpaid cart hold
    sweepIntervalMs: num(e.SWEEP_INTERVAL_MS, 1000),
    reconcileIntervalMs: num(e.RECONCILE_INTERVAL_MS, 60000),
    waitlistCap: num(e.WAITLIST_CAP, 5000),
    useRedisClock: true, // tests with the in-memory Redis turn this off

    // Protection
    rateLimitPerUser: num(e.RATE_LIMIT_PER_USER, 10), // requests / window
    rateLimitPerIp: num(e.RATE_LIMIT_PER_IP, 600),
    rateLimitWindowSec: num(e.RATE_LIMIT_WINDOW_SEC, 10),
    maxInflight: num(e.MAX_INFLIGHT, 5000), // load shedding
    redisCommandTimeoutMs: num(e.REDIS_COMMAND_TIMEOUT_MS, 500),
    turnstileSecret: e.TURNSTILE_SECRET || '',     // Cloudflare Turnstile (bot check) - off if empty
    turnstileSiteKey: e.TURNSTILE_SITE_KEY || '',
    turnstileVerifyUrl: e.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify',

    // Auth
    jwtSecret: e.JWT_SECRET || 'dev-jwt-secret-change-me',
    jwtTtlSec: num(e.JWT_TTL_SEC, 12 * 3600),
    allowDemoHeader: bool(e.ALLOW_DEMO_HEADER, !isProd), // trust x-user-id (demo only)

    // Payments
    paymentProvider: e.PAYMENT_PROVIDER || 'mock', // mock | razorpay
    paymentWebhookSecret: e.PAYMENT_WEBHOOK_SECRET || 'dev-webhook-secret',
    razorpayKeyId: e.RAZORPAY_KEY_ID || '',
    razorpayKeySecret: e.RAZORPAY_KEY_SECRET || '',
    razorpayBaseUrl: e.RAZORPAY_BASE_URL || 'https://api.razorpay.com',

    // Notifications (in addition to the live SSE stream)
    notifyWebhookUrl: e.NOTIFY_WEBHOOK_URL || '',

    adminToken: e.ADMIN_TOKEN || 'dev-admin-token',
    enableDevRoutes: bool(e.ENABLE_DEV_ROUTES, !isProd),
    autoSeed: e.AUTO_SEED !== 'false',
    ...overrides,
  };

  if (!Number.isInteger(config.workerConcurrency) || config.workerConcurrency < 1) {
    throw new Error(`WORKER_CONCURRENCY must be a whole number of 1 or more; got "${e.WORKER_CONCURRENCY}"`);
  }
  if (!Number.isInteger(config.totalStock) || config.totalStock < 0) {
    throw new Error(`TOTAL_STOCK must be a whole number of 0 or more; got "${e.TOTAL_STOCK}"`);
  }

  if (isProd) {
    // refuse to boot a production instance with development secrets
    const bad = [];
    if (config.jwtSecret === 'dev-jwt-secret-change-me') bad.push('JWT_SECRET');
    if (config.paymentWebhookSecret === 'dev-webhook-secret') bad.push('PAYMENT_WEBHOOK_SECRET');
    if (config.adminToken === 'dev-admin-token') bad.push('ADMIN_TOKEN');
    if (bad.length && !overrides.__allowDevSecrets) {
      throw new Error(`Refusing to start in production with default secrets: ${bad.join(', ')}`);
    }
  }
  return config;
}

const salePrice = (c) => Math.round(c.originalPrice * (1 - c.discountPercent / 100));

module.exports = { loadConfig, salePrice };
