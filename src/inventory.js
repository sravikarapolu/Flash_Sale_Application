'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const makeKeys = require('./keys');
const { salePrice } = require('./config');

const lua = (f) => fs.readFileSync(path.join(__dirname, 'lua', f), 'utf8');

const RESULT = { 0: 'SOLD_OUT', 1: 'RESERVED', 2: 'ALREADY_RESERVED', 4: 'NOT_STARTED', 5: 'ENDED' };

/**
 * persist = { reserve(job), soft(name, job) }
 *   reserve : strict write-through (throws on failure => the hold is rolled back)
 *   soft    : best effort, falls back to the durable queue on failure
 * notify  = (userId, type, data) => void   (live SSE / webhook)
 */
function createInventory({ redis, db, persist, notify = () => {}, metrics, config, log = console }) {
  const k = makeKeys(config.sku);
  const ttlMs = config.holdTtlSec * 1000;
  const nowArg = () => (config.useRedisClock ? 0 : Date.now()); // 0 => the Lua scripts use Redis TIME

  redis.defineCommand('reserveUnit', { numberOfKeys: 6, lua: lua('reserve.lua') });
  redis.defineCommand('releaseUnit', { numberOfKeys: 4, lua: lua('release.lua') });
  redis.defineCommand('joinLine', { numberOfKeys: 4, lua: lua('join.lua') });
  redis.defineCommand('confirmUnit', { numberOfKeys: 5, lua: lua('confirm.lua') });

  // Cached flags refreshed by a 250 ms poller. soldOut: skip the reserve script.
  // lineFull: sold out AND the waitlist is full => the edge gate can reject everyone cheaply.
  const state = { soldOut: false, lineFull: false };

  /** One clock for every replica: Redis's. */
  async function redisNowMs() {
    if (!config.useRedisClock) return Date.now();
    const [s, us] = await redis.time();
    return Number(s) * 1000 + Math.floor(Number(us) / 1000);
  }

  // ------------------------------------------------------------------ audit log (FR11)

  // Audit writes that are not on the winner's critical path (a customer put in line) run in the
  // background, a couple at a time. Without that limit a stampede of thousands of customers put in line
  // would take every database connection and starve the winners' own write-through reservations.
  // The backlog is bounded by the waiting-line cap. flushAudit() lets shutdown and tests wait for it.
  const pendingAudit = new Set();
  const auditBacklog = [];
  let auditRunning = 0;
  function pumpAudit() {
    while (auditRunning < (config.auditConcurrency || 2) && auditBacklog.length) {
      const { job, resolve } = auditBacklog.shift();
      auditRunning++;
      Promise.resolve().then(job)
        .catch((e) => log.error(`[audit] ${e.message}`))
        .finally(() => { auditRunning--; resolve(); pumpAudit(); });
    }
  }
  function trackAudit(job) {
    const done = new Promise((resolve) => auditBacklog.push({ job, resolve }));
    pendingAudit.add(done);
    done.then(() => pendingAudit.delete(done));
    pumpAudit();
  }
  async function flushAudit() { while (pendingAudit.size) await Promise.allSettled([...pendingAudit]); }

  /** The log, oldest first. `after` is the last id already seen, so a reader can page through it. */
  async function listAudit({ after = 0, limit = 200 } = {}) {
    const { rows } = await db.query(
      `SELECT id, at, event, user_id, reservation_id, seq, detail FROM allocation_log
       WHERE sku=$1 AND id > $2 ORDER BY id LIMIT $3`, [config.sku, after, limit]);
    return rows.map((r) => ({
      id: Number(r.id), at: +new Date(r.at), event: r.event, userId: r.user_id, reservationId: r.reservation_id,
      seq: r.seq == null ? null : Number(r.seq), detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail,
    }));
  }

  /** The latest decisions, newest first, with only what a viewer needs (no reservation ids, no detail). */
  async function recentAudit(limit = 12) {
    const { rows } = await db.query(
      `SELECT id, at, event, user_id, seq FROM allocation_log WHERE sku=$1 ORDER BY id DESC LIMIT $2`,
      [config.sku, Math.min(50, Math.max(1, limit))]);
    return rows.map((r) => ({ id: Number(r.id), at: new Date(r.at).toISOString(), event: r.event, userId: r.user_id,
      seq: r.seq == null ? null : Number(r.seq) }));
  }

  /** Proof the log is complete: every reservation that was given must have a RESERVED or PROMOTED entry. */
  async function auditCheck() {
    const given = (await db.query(`SELECT id FROM reservations WHERE sku=$1 AND status <> 'REJECTED'`, [config.sku])).rows.map((r) => r.id);
    const logged = new Set((await db.query(
      `SELECT reservation_id FROM allocation_log WHERE sku=$1 AND event IN ('RESERVED','PROMOTED')`, [config.sku])).rows.map((r) => r.reservation_id));
    const missing = given.filter((id) => !logged.has(id));
    return { reservations: given.length, logged: given.length - missing.length, missing, ok: missing.length === 0 };
  }

  // ------------------------------------------------------------------ the rules lock (FR14)

  let requestedRules = null;   // what the operator asked for at the latest boot (a dev reset starts from this)

  /**
   * The allocation rules (how many units, when the sale opens and closes) are fixed once anyone has
   * taken part. Before the first reservation they follow the settings freely. After it, the stored
   * rules win: a restart with different settings cannot un-start a running sale, end it early or add
   * stock. Each ignored change is warned about and written to the audit log, once.
   */
  async function applyRules() {
    const sku = config.sku;
    const asked = { totalStock: config.totalStock, startAt: config.saleStartAt, endAt: config.saleEndAt || 0 };
    requestedRules = { ...asked };
    const stored = (await db.query('SELECT total, start_at, end_at, locked_at FROM sale_rules WHERE sku=$1', [sku])).rows[0];
    const taken = Number((await db.query('SELECT count(*) AS n FROM reservations WHERE sku=$1', [sku])).rows[0].n) > 0;
    const when = (ms) => (ms ? new Date(ms) : null);
    const note = async (event, key, detail) => persist.soft('audit', { key, at: await redisNowMs(), sku, event, detail });

    if (!stored) {
      await db.query(
        `INSERT INTO sale_rules (sku, total, start_at, end_at, locked_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (sku) DO NOTHING`,
        [sku, asked.totalStock, new Date(asked.startAt), when(asked.endAt), taken ? new Date() : null]);
      if (taken) await note('RULES_LOCKED', `RULES_LOCKED:${sku}`, { reason: 'reservations already exist', ...asked });
      return;
    }
    if (!taken && !stored.locked_at) {
      await db.query('UPDATE sale_rules SET total=$2, start_at=$3, end_at=$4, updated_at=now() WHERE sku=$1',
        [sku, asked.totalStock, new Date(asked.startAt), when(asked.endAt)]);
      return;
    }

    const kept = { totalStock: stored.total, startAt: +new Date(stored.start_at), endAt: stored.end_at ? +new Date(stored.end_at) : 0 };
    const refused = [];
    if (asked.totalStock !== kept.totalStock) refused.push(['totalStock', asked.totalStock, kept.totalStock]);
    if (config.saleStartExplicit && asked.startAt !== kept.startAt) refused.push(['saleStartAt', asked.startAt, kept.startAt]);
    if (asked.endAt !== kept.endAt) refused.push(['saleEndAt', asked.endAt, kept.endAt]);
    config.totalStock = kept.totalStock; config.saleStartAt = kept.startAt; config.saleEndAt = kept.endAt;

    if (!stored.locked_at) {
      const r = await db.query('UPDATE sale_rules SET locked_at=now() WHERE sku=$1 AND locked_at IS NULL', [sku]);
      if (r.rowCount) await note('RULES_LOCKED', `RULES_LOCKED:${sku}`, { reason: 'first reservation made', ...kept });
    }
    for (const [rule, wanted, keptValue] of refused) {
      log.warn(`[rules] ${rule} is locked because customers have already taken part: ignoring ${wanted}, keeping ${keptValue}`);
      await note('RULE_CHANGE_IGNORED', `RULE_CHANGE_IGNORED:${sku}:${rule}:${wanted}`, { rule, asked: wanted, kept: keptValue });
    }
  }

  // ------------------------------------------------------------------ seeding & recovery

  /** Seed the sale: Postgres is the truth; Redis is derived from it. */
  async function initSale() {
    await applyRules();           // FR14: may replace the settings with the locked ones
    await db.query(
      `INSERT INTO inventory (sku,total,available,price) VALUES ($1,$2,$2,$3)
       ON CONFLICT (sku) DO NOTHING`,
      [config.sku, config.totalStock, salePrice(config)]);
    const changed = await applyConfiguredStock();
    if (!changed && !(await redis.exists(k.stock))) await recoverFromDb('boot');
    await redis.hmset(k.sale, 'startAt', String(config.saleStartAt), 'endAt', String(config.saleEndAt || 0));
  }

  /**
   * TOTAL_STOCK is configurable, so a restart with a different number must take effect on a database
   * that already holds a sale. Without this the row keeps its old total and Redis keeps its old counter:
   * the API reports the new number while the old one is still being sold.
   *
   * Carts that are already held or paid are never cancelled: the new total is never below them, and the
   * units left are the new total minus them. Only a real change does anything, so a rolling restart with
   * the same number leaves live stock alone. Redis is then rebuilt from Postgres under the recovery lock.
   */
  async function applyConfiguredStock() {
    const inv = (await db.query('SELECT total FROM inventory WHERE sku=$1', [config.sku])).rows[0];
    if (!inv || inv.total === config.totalStock) return false;
    const inUse = Number((await db.query(
      `SELECT count(*) AS n FROM reservations WHERE sku=$1 AND status IN ('HELD','CONFIRMED')`, [config.sku])).rows[0].n);
    const total = Math.max(config.totalStock, inUse);
    if (total !== config.totalStock) {
      log.warn(`[stock] TOTAL_STOCK=${config.totalStock} is below the ${inUse} units already held or sold; keeping ${total}`);
    }
    await db.query('UPDATE inventory SET total=$2, available=$3, updated_at=now() WHERE sku=$1',
      [config.sku, total, total - inUse]);
    log.warn(`[stock] TOTAL_STOCK changed ${inv.total} -> ${total}; ${total - inUse} unit(s) available`);
    await recoverFromDb('stock-config-changed');
    return true;
  }

  /**
   * Rebuild ALL sale state in Redis from Postgres (Redis was wiped / failed over / first boot).
   * Because winners are written to Postgres before they are told "reserved", Postgres is never
   * behind: stock = total - (active holds + confirmed sales). The waitlist
   * are not persisted: waiting customers simply click again (they are told so in the UI).
   */
  async function recoverFromDb(reason = 'unknown') {
    const got = await redis.set(k.recoverLock, '1', 'EX', 30, 'NX');
    if (got !== 'OK') return false; // another replica is already recovering
    try {
      const inv = (await db.query('SELECT total FROM inventory WHERE sku=$1', [config.sku])).rows[0];
      if (!inv) return false;
      const now = await redisNowMs();
      // holds whose time ran out while Redis was away
      await db.query(
        `UPDATE reservations SET status='EXPIRED', updated_at=now()
         WHERE sku=$1 AND status='HELD' AND expires_at <= $2`, [config.sku, new Date(now)]);
      const { rows } = await db.query(
        `SELECT id, user_id, status, expires_at FROM reservations
         WHERE sku=$1 AND status IN ('HELD','CONFIRMED')`, [config.sku]);
      const stock = inv.total - rows.length;
      await db.query('UPDATE inventory SET available=$2, updated_at=now() WHERE sku=$1', [config.sku, stock]);

      const p = redis.pipeline();
      for (const r of rows) {
        const exp = +new Date(r.expires_at);
        p.hmset(k.resv(r.id), 'id', r.id, 'userId', r.user_id, 'status', r.status,
          'expiresAt', String(exp), 'createdAt', String(now));
        p.set(k.user(r.user_id), r.id);
        if (r.status === 'HELD') p.zadd(k.expiries, exp, r.id);
      }
      p.hmset(k.sale, 'startAt', String(config.saleStartAt), 'endAt', String(config.saleEndAt || 0));
      p.set(k.stock, String(stock)); // last: until it exists, requests see "sold out" (fail closed)
      await p.exec();
      log.warn(`[recover] Redis rebuilt from Postgres (${reason}): stock=${stock}, active=${rows.length}`);
      metrics.recoveries.inc();
      return true;
    } finally {
      await redis.del(k.recoverLock);
    }
  }

  /** DEV ONLY: wipe all sale state and start again with full stock. */
  async function resetSale() {
    await redis.set(k.recoverLock, '1', 'EX', 30); // keep the auto-recovery out while we reset
    try {
      const found = await redis.keys(`*{${config.sku}}*`);
      const lock = k.recoverLock;
      const del = found.filter((x) => x !== lock);
      if (del.length) await redis.del(...del);
      await db.query('DELETE FROM orders');
      await db.query('DELETE FROM webhook_events');
      await db.query('DELETE FROM reservations');
      await db.query('DELETE FROM allocation_log WHERE sku=$1', [config.sku]);
      await db.query('DELETE FROM sale_rules WHERE sku=$1', [config.sku]);
      await db.query('DELETE FROM inventory WHERE sku=$1', [config.sku]);
      if (requestedRules) {   // a reset starts from what the operator last asked for, not from locked values
        config.totalStock = requestedRules.totalStock; config.saleStartAt = requestedRules.startAt; config.saleEndAt = requestedRules.endAt;
      }
      state.soldOut = false; state.lineFull = false;
      await db.query(
        `INSERT INTO inventory (sku,total,available,price) VALUES ($1,$2,$2,$3)`,
        [config.sku, config.totalStock, salePrice(config)]);
      await redis.set(k.stock, String(config.totalStock));
      await redis.hmset(k.sale, 'startAt', String(config.saleStartAt), 'endAt', String(config.saleEndAt || 0));
      await applyRules();     // a fresh, unlocked rule record for the new sale
    } finally {
      await redis.del(k.recoverLock);
    }
  }

  /** DEV ONLY: who holds what right now (small N). */
  async function listReservations() {
    const ks = await redis.keys(`resv:{${config.sku}}:*`);
    const rows = [];
    for (const key of ks) {
      const h = await redis.hgetall(key);
      if (h && h.id) rows.push({ id: h.id, userId: h.userId, status: h.status, expiresAt: Number(h.expiresAt), createdAt: Number(h.createdAt) });
    }
    rows.sort((a, b) => a.createdAt - b.createdAt);
    return rows;
  }

  // ------------------------------------------------------------------ reserve

  async function dropRejectedHold(id, userId) {
    // Postgres refused (Redis was wrong). Remove the hold; do NOT return stock: it never existed.
    await redis.multi().hset(k.resv(id), 'status', 'REJECTED').zrem(k.expiries, id).del(k.user(userId)).exec();
  }

  async function reserve(userId) {
    const id = crypto.randomUUID();
    const [rawCode, rid, rawExp, rawSeq] = await redis.reserveUnit(
      k.stock, k.sale, k.user(userId), k.resv(id), k.expiries, k.waitlist,
      id, userId, ttlMs, nowArg());
    const code = Number(rawCode);
    const result = RESULT[code];
    const expiresAt = Number(rawExp) || null;

    if (code === 1) {
      // WRITE-THROUGH: the customer is only told "reserved" once Postgres has it.
      let outcome;
      try {
        outcome = await persist.reserve({ id, sku: config.sku, userId, expiresAt, at: expiresAt - ttlMs, seq: Number(rawSeq) || null });
      } catch (e) {
        await release(id, 'CANCELLED').catch(() => {}); // roll the hold back, then let the caller retry
        throw e;
      }
      if (outcome === 'REJECTED') {
        await dropRejectedHold(id, userId);
        state.soldOut = true;
        const line = await joinLine(userId);
        return { result: 'SOLD_OUT', reservationId: null, expiresAt: null, waitlistPosition: line.position, lineClosed: line.closed };
      }
      return { result, reservationId: rid, expiresAt, waitlistPosition: null };
    }

    let waitlistPosition = null; let lineClosed = false;
    if (code === 0) {
      state.soldOut = true;
      const line = await joinLine(userId); // sold out => get in line (unless everything is sold for good)
      waitlistPosition = line.position; lineClosed = line.closed;
    }
    return { result, reservationId: rid || null, expiresAt: null, waitlistPosition, lineClosed };
  }

  // ------------------------------------------------------------------ waitlist

  let wlSeq = 0;

  /** Join the line in ONE round trip (idempotent). { holds, position|null when the line is full } */
  async function joinLine(userId) {
    const score = Date.now() * 1000 + (wlSeq++ % 1000); // arrival order, stable within a millisecond
    const [rawPos, fresh] = await redis.joinLine(
      k.waitlist, k.user(userId), k.expiries, k.stock, userId, config.waitlistCap, score);
    const r = Number(rawPos);
    if (Number(fresh) === 1) {
      // recorded once per customer, off the request path: a stampede of losers must not wait on the database
      trackAudit(async () => persist.soft('audit', {
        key: `WAITLISTED:${userId}:${score}`, at: await redisNowMs(), sku: config.sku, event: 'WAITLISTED', userId, detail: { position: r } }));
    }
    if (r === -2) return { holds: true, position: null, closed: false };
    if (r === -3) return { holds: false, position: null, closed: true };   // everything is sold for good
    return { holds: false, position: r === -1 ? null : r, closed: false };
  }
  const leaveWaitlist = async (userId) => (await redis.zrem(k.waitlist, userId)) === 1;
  const waitlistSize = () => redis.zcard(k.waitlist);
  const waitlistIds = () => redis.zrange(k.waitlist, 0, -1);

  /** Where am I? NONE | WAITING | HELD / CONFIRMED / ... */
  async function myStatus(userId) {
    const rid = await redis.get(k.user(userId));
    if (rid) {
      const r = await getReservation(rid);
      if (r) return { state: r.status, reservationId: r.id, expiresAt: r.expiresAt };
    }
    const rank = await redis.zrank(k.waitlist, userId);
    if (rank !== null) return { state: 'WAITING', position: rank + 1, waitlistSize: await waitlistSize() };
    return { state: 'NONE' };
  }

  async function getReservation(id) {
    const h = await redis.hgetall(k.resv(id));
    if (h && h.id) {
      return { id: h.id, userId: h.userId, status: h.status, expiresAt: Number(h.expiresAt) };
    }
    const { rows } = await db.query(
      'SELECT id, user_id, status, expires_at FROM reservations WHERE id=$1', [id]);
    if (!rows[0]) return null;
    return { id: rows[0].id, userId: rows[0].user_id, status: rows[0].status, expiresAt: +new Date(rows[0].expires_at) };
  }

  // ------------------------------------------------------------------ release / confirm

  /**
   * Free a held unit. If someone is waiting, the SAME atomic script hands the unit to the
   * first person in line (fresh hold). Returns { released, promoted: {userId, reservationId, expiresAt}|null }.
   */
  async function release(id, status) {
    const nextId = crypto.randomUUID();
    const [ok, promotedUser, promotedId, promotedExp, releasedUser] = await redis.releaseUnit(
      k.stock, k.resv(id), k.expiries, k.waitlist,
      id, status, k.userPrefix, nextId, ttlMs, k.resvPrefix, nowArg());

    if (Number(ok) !== 1) return { released: false, promoted: null };
    metrics.released.inc({ reason: status.toLowerCase() });
    await persist.soft('release', { id, sku: config.sku, status, at: await redisNowMs() });
    if (status === 'EXPIRED' && releasedUser) notify(releasedUser, 'HOLD_EXPIRED', { reservationId: id });

    if (promotedUser) {
      // unit went straight to the next customer: stock stays 0, still sold out for everyone else
      const expiresAt = Number(promotedExp);
      metrics.promoted.inc();
      await persist.soft('reserve', { id: promotedId, sku: config.sku, userId: promotedUser, expiresAt, at: expiresAt - ttlMs, promotedFrom: id });
      notify(promotedUser, 'PROMOTED', { reservationId: promotedId, expiresAt });
      return { released: true, promoted: { userId: promotedUser, reservationId: promotedId, expiresAt } };
    }
    state.soldOut = false; state.lineFull = false;
    return { released: true, promoted: null };
  }

  /** Returns 'CONFIRMED' | 'ALREADY' | 'EXPIRED' */
  async function confirm(id) {
    const [rawCode, rawClosed] = await redis.confirmUnit(k.resv(id), k.expiries, k.stock, k.waitlist, k.closedLine, id);
    const r = Number(rawCode);
    if (r === 1) {
      await persist.soft('confirm', { id, at: await redisNowMs() });
      if (Number(rawClosed) > 0) {   // that was the last unpaid cart: nothing can ever free up, so the line closed
        state.lineFull = true;
        const told = await redis.zrange(k.closedLine, 0, -1);
        await redis.del(k.closedLine);
        log.log(`[line] every unit is sold: closed the waiting line (${told.length} customer(s) told)`);
        for (const u of told) notify(u, 'LINE_CLOSED', {});
      }
      return 'CONFIRMED';
    }
    if (r === 2) return 'ALREADY';
    return 'EXPIRED';
  }

  /** Expire every hold whose TTL has passed. Safe to run on many instances at once. */
  async function sweepExpired(limit = 500) {
    const now = await redisNowMs();
    const ids = await redis.zrangebyscore(k.expiries, '-inf', now, 'LIMIT', 0, limit);
    let n = 0;
    for (const id of ids) if ((await release(id, 'EXPIRED')).released) n++;
    return n;
  }

  /** DEV ONLY: pretend every unpaid hold's time ran out right now. */
  async function expireAllNow() {
    const ids = await redis.zrange(k.expiries, 0, -1);
    let released = 0; let promoted = 0;
    for (const id of ids) {
      const r = await release(id, 'EXPIRED');
      if (r.released) released++;
      if (r.promoted) promoted++;
    }
    return { released, promoted };
  }

  // ------------------------------------------------------------------ flags & reconcile

  const holdsUnit = async (userId) => (await redis.exists(k.user(userId))) === 1;

  async function stockLeft() {
    const v = await redis.get(k.stock);
    return v === null ? 0 : Number(v);
  }

  /**
   * Refresh cached flags (called by a 250 ms poller). If the stock key has VANISHED (Redis was
   * wiped or failed over) rebuild everything from Postgres automatically.
   */
  async function refreshSoldOut() {
    let v = await redis.get(k.stock);
    if (v === null) {
      const mine = await recoverFromDb('stock-key-missing');
      v = await redis.get(k.stock);
      // another replica holds the recovery lock: wait (up to ~3 s) for it to publish the stock key
      for (let i = 0; !mine && v === null && i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        v = await redis.get(k.stock);
      }
    }
    const s = v === null ? 0 : Number(v);
    state.soldOut = s <= 0;
    // "line full" for the edge gate: sold out AND (the line is at its cap OR the line is closed because nothing can free up)
    state.lineFull = state.soldOut &&
      ((await redis.zcard(k.waitlist)) >= config.waitlistCap || (await redis.zcard(k.expiries)) === 0);
    metrics.stock.set(s);
    return s;
  }

  /** Compare Redis vs Postgres. Drift != 0 for long = investigate. */
  async function reconcile() {
    const redisStock = await stockLeft();
    const held = await redis.zcard(k.expiries);
    const inv = (await db.query('SELECT total, available FROM inventory WHERE sku=$1', [config.sku])).rows[0];
    const counts = (await db.query(
      `SELECT status, COUNT(*)::int AS n FROM reservations WHERE sku=$1 GROUP BY status`, [config.sku])).rows;
    const by = Object.fromEntries(counts.map((r) => [r.status, r.n]));
    const confirmed = by.CONFIRMED || 0;
    const drift = redisStock - inv.available;
    metrics.drift.set(drift);
    const audit = await auditCheck();
    return {
      total: inv.total,
      redisStock,
      dbAvailable: inv.available,
      heldInRedis: held,
      confirmedInDb: confirmed,
      drift,
      invariantOk: redisStock + held + confirmed === inv.total, // nothing created or lost
      reservationsByStatus: by,
      audit,
    };
  }

  return {
    keys: k, state, redisNowMs, initSale, recoverFromDb, resetSale, listReservations,
    joinLine, leaveWaitlist, waitlistSize, waitlistIds, myStatus,
    expireAllNow, reserve, getReservation, release, confirm, sweepExpired,
    stockLeft, holdsUnit, refreshSoldOut, reconcile, listAudit, recentAudit, flushAudit,
  };
}

module.exports = { createInventory };
