'use strict';
// Postgres persistence handlers. They run WRITE-THROUGH for winners (before the API answers
// 201) so Postgres is never behind Redis. If that write fails the hold is rolled back and the
// customer is told to retry; a unit can never exist only in Redis.
// Every handler is idempotent, so retries and duplicate deliveries (queue fallback) are harmless.

// FR11: one row in the allocation log. event_key is unique, so replaying the same write (a queue
// retry, a duplicate delivery) is a no-op. `c` is a transaction client or the pool.
async function logEvent(c, e) {
  await c.query(
    `INSERT INTO allocation_log (at, sku, event, user_id, reservation_id, seq, detail, event_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (event_key) DO NOTHING`,
    [new Date(e.at || Date.now()), e.sku, e.event, e.userId || null, e.reservationId || null,
      e.seq == null ? null : e.seq, JSON.stringify(e.detail || {}), e.key]);
}

function createPersistHandlers({ db, metrics, log = console, strictOrder = false }) {
  async function tx(fn) {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // With several workers a cancel or payment can be picked up before the reserve it belongs to has been
  // saved. Updating nothing then would leave that reserve HELD forever, so in async mode we fail instead:
  // the queue retries the job a moment later, when the reserve has landed. The check must come BEFORE the
  // update: checked afterwards, a reserve that commits in between makes the miss look like a replay and the
  // cancel is silently lost. A reservation that exists but is already released or confirmed is a harmless
  // replay and returns quietly.
  async function requireSaved(c, id) {
    if (!strictOrder) return;
    const r = await c.query('SELECT 1 FROM reservations WHERE id=$1', [id]);
    if (r.rowCount === 0) throw new Error(`reservation ${id} is not saved yet, retrying`);
  }

  // A rejection is logged AFTER its transaction ends: Postgres aborts a transaction once a statement
  // fails, so it cannot be logged inside it. `why` is per call (reserves run concurrently).
  const rejectedLog = async (j, why, work) => {
    const outcome = await work;
    if (outcome === 'REJECTED') {
      await logEvent(db, { at: j.at, sku: j.sku, event: 'REJECTED', userId: j.userId, reservationId: j.id,
        detail: { reason: why.reason || 'rejected' }, key: `REJECTED:${j.id}` }).catch((e) => log.error(`[audit] ${e.message}`));
    }
    return outcome;
  };

  return {
    /** HELD reservation created in Redis. Returns 'OK' | 'DUP' | 'REJECTED'. */
    reserve: (j) => { const why = {}; return rejectedLog(j, why, tx(async (c) => {
      try {
        await c.query(
          `INSERT INTO reservations (id, sku, user_id, status, expires_at) VALUES ($1,$2,$3,'HELD',$4)`,
          [j.id, j.sku, j.userId, new Date(j.expiresAt)]);
      } catch (e) {
        if (e.code === '23505') {
          // partial unique index = this user already has an ACTIVE reservation in Postgres
          if (String(e.constraint || e.message).includes('one_active')) {
            why.reason = 'duplicate active reservation';
            metrics.oversellGuard.inc();
            log.error(`[persist] duplicate active reservation refused for ${j.userId}`);
            return 'REJECTED';
          }
          return 'DUP'; // same reservation id delivered twice
        }
        throw e;
      }
      // FINAL oversell guard: conditional update. If Redis were ever wrong, this refuses.
      const upd = await c.query(
        `UPDATE inventory SET available = available - 1, updated_at = now()
         WHERE sku = $1 AND available > 0`, [j.sku]);
      if (upd.rowCount === 0) {
        metrics.oversellGuard.inc();
        why.reason = 'oversell guard';
        log.error(`[persist] OVERSELL GUARD tripped for reservation ${j.id}`);
        await c.query(`UPDATE reservations SET status='REJECTED', updated_at=now() WHERE id=$1`, [j.id]);
        return 'REJECTED';
      }
      // the audit entry commits with the reservation row: a unit is never given without a record of it
      const event = j.promotedFrom ? 'PROMOTED' : 'RESERVED';
      await logEvent(c, {
        at: j.at, sku: j.sku, event, userId: j.userId, reservationId: j.id, seq: j.seq,
        detail: j.promotedFrom ? { from: j.promotedFrom, expiresAt: j.expiresAt } : { expiresAt: j.expiresAt },
        key: `${event}:${j.id}`,
      });
      return 'OK';
    })); },

    // HELD -> EXPIRED | CANCELLED : unit goes back
    release: (j) => tx(async (c) => {
      await requireSaved(c, j.id);
      const r = await c.query(
        `UPDATE reservations SET status=$2, updated_at=now() WHERE id=$1 AND status='HELD' RETURNING sku, user_id`,
        [j.id, j.status]);
      if (r.rowCount === 0) return;
      await logEvent(c, { at: j.at, sku: j.sku, event: 'RELEASED', userId: r.rows[0].user_id, reservationId: j.id,
        detail: { status: j.status }, key: `RELEASED:${j.id}` });
      await c.query(
        `UPDATE inventory SET available = LEAST(available + 1, total), updated_at=now() WHERE sku=$1`, [j.sku]);
    }),

    // HELD -> CONFIRMED : unit is sold, stock stays decremented
    confirm: (j) => tx(async (c) => {
      await requireSaved(c, j.id);
      const r = await c.query(
        `UPDATE reservations SET status='CONFIRMED', updated_at=now() WHERE id=$1 AND status='HELD' RETURNING sku, user_id`, [j.id]);
      if (r.rowCount === 0) return;
      await logEvent(c, { at: j.at, sku: r.rows[0].sku, event: 'CONFIRMED', userId: r.rows[0].user_id, reservationId: j.id,
        detail: {}, key: `CONFIRMED:${j.id}` });
    }),

    /** A free-standing audit entry (a customer put in line, the rules locked, a rule change refused). */
    audit: (j) => logEvent(db, j),
  };
}

module.exports = { createPersistHandlers };
