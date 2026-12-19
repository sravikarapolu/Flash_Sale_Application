'use strict';
// Postgres persistence handlers. They run WRITE-THROUGH for winners (before the API answers
// 201) so Postgres is never behind Redis. If that write fails the hold is rolled back and the
// customer is told to retry; a unit can never exist only in Redis.
// Every handler is idempotent, so retries and duplicate deliveries (queue fallback) are harmless.

function createPersistHandlers({ db, metrics, log = console }) {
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

  return {
    /** HELD reservation created in Redis. Returns 'OK' | 'DUP' | 'REJECTED'. */
    reserve: (j) => tx(async (c) => {
      try {
        await c.query(
          `INSERT INTO reservations (id, sku, user_id, status, expires_at) VALUES ($1,$2,$3,'HELD',$4)`,
          [j.id, j.sku, j.userId, new Date(j.expiresAt)]);
      } catch (e) {
        if (e.code === '23505') {
          // partial unique index = this user already has an ACTIVE reservation in Postgres
          if (String(e.constraint || e.message).includes('one_active')) {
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
        log.error(`[persist] OVERSELL GUARD tripped for reservation ${j.id}`);
        await c.query(`UPDATE reservations SET status='REJECTED', updated_at=now() WHERE id=$1`, [j.id]);
        return 'REJECTED';
      }
      return 'OK';
    }),

    // HELD -> EXPIRED | CANCELLED : unit goes back
    release: (j) => tx(async (c) => {
      const r = await c.query(
        `UPDATE reservations SET status=$2, updated_at=now() WHERE id=$1 AND status='HELD' RETURNING sku`,
        [j.id, j.status]);
      if (r.rowCount === 0) return;
      await c.query(
        `UPDATE inventory SET available = LEAST(available + 1, total), updated_at=now() WHERE sku=$1`, [j.sku]);
    }),

    // HELD -> CONFIRMED : unit is sold, stock stays decremented
    confirm: (j) => tx(async (c) => {
      await c.query(
        `UPDATE reservations SET status='CONFIRMED', updated_at=now() WHERE id=$1 AND status='HELD'`, [j.id]);
    }),
  };
}

module.exports = { createPersistHandlers };
