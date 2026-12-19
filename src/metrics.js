'use strict';
const client = require('prom-client');

function createMetrics() {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });
  const m = {
    registry,
    reserve: new client.Counter({
      name: 'flashsale_reserve_total', help: 'Cart reservation attempts by result',
      labelNames: ['result'], registers: [registry],
    }),
    latency: new client.Histogram({
      name: 'flashsale_reserve_seconds', help: 'Reserve latency',
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1], registers: [registry],
    }),
    released: new client.Counter({
      name: 'flashsale_released_total', help: 'Units returned to stock',
      labelNames: ['reason'], registers: [registry],
    }),
    botBlocked: new client.Counter({
      name: 'flashsale_bot_blocked_total', help: 'Requests refused by the bot check', registers: [registry],
    }),
    recoveries: new client.Counter({
      name: 'flashsale_redis_recoveries_total', help: 'Times Redis state was rebuilt from Postgres', registers: [registry],
    }),
    promoted: new client.Counter({
      name: 'flashsale_waitlist_promoted_total', help: 'Units handed straight to a waiting customer', registers: [registry],
    }),
    shed: new client.Counter({ name: 'flashsale_shed_total', help: 'Requests shed (overload)', registers: [registry] }),
    rateLimited: new client.Counter({ name: 'flashsale_rate_limited_total', help: 'Rate limited requests', registers: [registry] }),
    oversellGuard: new client.Counter({
      name: 'flashsale_oversell_guard_total', help: 'DB guard rejected a reservation (should be 0)', registers: [registry],
    }),
    drift: new client.Gauge({
      name: 'flashsale_stock_drift', help: 'Redis stock minus DB available (0 when healthy & drained)', registers: [registry],
    }),
    stock: new client.Gauge({ name: 'flashsale_stock_remaining', help: 'Redis stock counter', registers: [registry] }),
  };
  return m;
}

module.exports = { createMetrics };
