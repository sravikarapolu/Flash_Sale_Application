'use strict';
const crypto = require('crypto');

/** Load shedding / backpressure: refuse early instead of melting down. */
function loadShedder({ maxInflight, metrics }) {
  let inflight = 0;
  return (req, res, next) => {
    if (inflight >= maxInflight) {
      metrics.shed.inc();
      res.set('Retry-After', '1');
      return res.status(503).json({ error: 'OVERLOADED', message: 'Too many requests, retry shortly' });
    }
    inflight++;
    let done = false;
    const dec = () => { if (!done) { done = true; inflight--; } };
    res.on('finish', dec);
    res.on('close', dec);
    next();
  };
}

/** Redis fixed-window limiter, per IP and per user (shared across all API instances). One round trip. */
function rateLimiter({ redis, keys, config, metrics }) {
  const w = config.rateLimitWindowSec;
  redis.defineCommand('rateHit', {
    numberOfKeys: 2,
    lua: require('fs').readFileSync(require('path').join(__dirname, 'lua', 'ratelimit.lua'), 'utf8'),
  });
  return async (req, res, next) => {
    try {
      const bucket = Math.floor(Date.now() / 1000 / w);
      const [ipCount, userCount] = await redis.rateHit(
        keys.rl('ip', req.ip, bucket), keys.rl('user', req.userId || 'anon', bucket), w * 2);
      if (ipCount > config.rateLimitPerIp || userCount > config.rateLimitPerUser) {
        metrics.rateLimited.inc();
        res.set('Retry-After', String(w));
        return res.status(429).json({ error: 'RATE_LIMITED' });
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Who is calling?
 *  1. Authorization: Bearer <JWT>  (always accepted; the real thing)
 *  2. x-user-id header             (ONLY when allowDemoHeader is on: dev/demo, never production)
 * `allowQuery` additionally accepts ?token= / ?user= for the SSE stream (EventSource cannot set headers).
 */
function makeRequireUser({ config, auth, allowQuery = false }) {
  return (req, res, next) => {
    const h = req.get('authorization') || '';
    let token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token && allowQuery && typeof req.query.token === 'string') token = req.query.token;
    if (token) {
      const p = auth.verify(token);
      if (!p || !p.sub) return res.status(401).json({ error: 'INVALID_TOKEN' });
      req.userId = String(p.sub);
      return next();
    }
    if (config.allowDemoHeader) {
      const id = req.get('x-user-id') || (allowQuery && typeof req.query.user === 'string' ? req.query.user : '');
      if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) { req.userId = id; return next(); }
    }
    return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'sign in to continue' });
  };
}

function verifySignature(secret, rawBody, signature) {
  if (!signature || !rawBody) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sign = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');

/** Bot check (Cloudflare Turnstile). Off unless TURNSTILE_SECRET is set. */
function turnstile({ config, metrics, log = console }) {
  return async (req, res, next) => {
    if (!config.turnstileSecret) return next();
    const token = req.get('cf-turnstile-response');
    if (!token) { metrics.botBlocked.inc(); return res.status(403).json({ error: 'BOT_CHECK_REQUIRED' }); }
    try {
      const r = await fetch(config.turnstileVerifyUrl, {
        method: 'POST',
        body: new URLSearchParams({ secret: config.turnstileSecret, response: token, remoteip: req.ip }),
        signal: AbortSignal.timeout(3000),
      });
      const j = await r.json();
      if (j.success) return next();
      metrics.botBlocked.inc();
      return res.status(403).json({ error: 'BOT_CHECK_FAILED' });
    } catch (e) {
      log.error('[turnstile] verify failed:', e.message);
      return res.status(503).json({ error: 'TEMPORARILY_UNAVAILABLE' }); // fail closed
    }
  };
}

module.exports = { loadShedder, rateLimiter, makeRequireUser, verifySignature, sign, turnstile };
