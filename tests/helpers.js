'use strict';
const request = require('supertest');
const { loadConfig } = require('../src/config');
const { createRedis, createDb } = require('../src/infra');
const { createMetrics } = require('../src/metrics');
const { createProducer } = require('../src/queue');
const { createApp } = require('../src/app');

const silent = { log() {}, error() {}, warn() {} };

async function build(overrides = {}) {
  const config = loadConfig({
    queueMode: 'inline',
    saleStartAt: Date.now() - 60_000,
    rateLimitPerUser: 1000,
    rateLimitPerIp: 1e6,
    maxInflight: 1e6,
    useRedisClock: process.env.REAL_INFRA === '1', // the in-memory Redis cannot run TIME inside Lua; real Redis can
    ...overrides,
  });
  // REAL_INFRA=1 runs the SAME tests against real Redis (real Lua, real TIME) and real Postgres
  // (real constraints and locks) instead of the in-memory fakes. See docker-compose.test.yml.
  const real = process.env.REAL_INFRA === '1';
  if (real) {
    config.useRedisClock = overrides.useRedisClock !== undefined ? overrides.useRedisClock : true;
    config.redisUrl = process.env.TEST_REDIS_URL || 'redis://localhost:6390';
    config.databaseUrl = process.env.TEST_DATABASE_URL || 'postgres://flash:flash@localhost:5440/flashtest';
    config.redisCommandTimeoutMs = 5000;
  }
  const redis = createRedis(config, { mock: !real });
  if (real && redis.status !== 'ready') await new Promise((r) => redis.once('ready', r));
  await redis.flushall();
  const db = await createDb(config, { mock: !real });
  if (real) await db.query('TRUNCATE reservations, orders, webhook_events, users, inventory, sale_rules, allocation_log');
  const metrics = createMetrics();
  const queue = createProducer(config);
  const svc = createApp({ config, redis, db, queue, metrics, log: silent });
  await svc.start({ api: false, jobs: false });

  const cart = (userId, headers = {}) =>
    request(svc.app).post(`/api/sale/${config.sku}/cart`).set('x-user-id', userId).set(headers).send();

  return {
    config, redis, db, queue, metrics, svc, request,
    cart,
    app: svc.app,
    drain: () => queue.drain(),
    close: async () => { await svc.stop(); await db.end(); redis.disconnect(); },
  };
}

const pad = (n) => `user${String(n).padStart(4, '0')}`;

module.exports = { build, pad };
