'use strict';
// Connection factories. Real Redis/Postgres by default; in-memory fakes for tests
// (ioredis-mock executes our Lua, pg-mem speaks SQL) so the suite needs no Docker.

const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'db', f), 'utf8');

function createRedis(config, { mock = false } = {}) {
  if (mock) {
    const RedisMock = require('ioredis-mock');
    return new RedisMock();
  }
  const Redis = require('ioredis');
  return new Redis(config.redisUrl, {
    commandTimeout: config.redisCommandTimeoutMs, // fail fast instead of piling up
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
}

/** Real-Postgres pool settings. A connection that cannot be had within the limit is an error, not an endless wait. */
function poolOptions(config) {
  return { connectionString: config.databaseUrl, max: 20, connectionTimeoutMillis: config.dbConnectTimeoutMs || 2000 };
}

/**
 * Postgres restarts, fails over or drops an idle connection: the pool emits 'error'. Node treats an
 * 'error' event with no listener as fatal, so without this the whole API process dies (one replica did).
 * The pool already discards the dead connection and opens a new one on the next query.
 */
function hardenPool(pool, log = console) {
  pool.on('error', (e) => log.error(`[db] idle connection lost: ${e.message}`));
  return pool;
}

async function createDb(config, { mock = false, log = console } = {}) {
  let pool;
  if (mock) {
    const { newDb } = require('pg-mem');
    const mem = newDb();
    const { Pool } = mem.adapters.createPg();
    pool = new Pool();
  } else {
    const { Pool } = require('pg');
    pool = hardenPool(new Pool(poolOptions(config)), log);
  }
  // Several containers boot at once: serialise schema setup with an advisory lock
  // (CREATE ... IF NOT EXISTS is NOT safe against concurrent creators).
  const c = await pool.connect().catch(async (e) => { await pool.end().catch(() => {}); throw e; });
  try {
    if (!mock) await c.query('SELECT pg_advisory_lock(727001)');
    await c.query(read('schema.sql'));
    try {
      await c.query(read('constraints.sql'));
    } catch (err) {
      console.warn('[db] partial unique index not applied:', err.message);
    }
  } finally {
    if (!mock) await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    c.release();
  }
  return pool;
}

module.exports = { createRedis, createDb, hardenPool, poolOptions };
