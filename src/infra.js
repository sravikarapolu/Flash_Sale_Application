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

async function createDb(config, { mock = false } = {}) {
  let pool;
  if (mock) {
    const { newDb } = require('pg-mem');
    const mem = newDb();
    const { Pool } = mem.adapters.createPg();
    pool = new Pool();
  } else {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: config.databaseUrl, max: 20 });
  }
  // Several containers boot at once: serialise schema setup with an advisory lock
  // (CREATE ... IF NOT EXISTS is NOT safe against concurrent creators).
  const c = await pool.connect();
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

module.exports = { createRedis, createDb };
