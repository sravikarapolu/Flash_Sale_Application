'use strict';
// Raw-throughput blast: every request is a DIFFERENT customer clicking "Add to Cart".
// One blaster = one single-threaded autocannon. To get past what ONE generator can push, run
// several in parallel with scripts/loadtest.sh (it adds up their results).
//   docker build -f load/Dockerfile.blaster -t flashsale-blaster load
// Lift the per-IP limits first (one generator = one IP):
//   RATE_LIMIT_PER_IP=1000000000 EDGE_LIMITS=./edge/limits.loadtest.conf docker compose up -d --scale api=3
const autocannon = require('autocannon');

const url = process.env.TARGET || 'http://edge:80';
let n = 0;
const run = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const started = Date.now();

const inst = autocannon({
  url,
  connections: Number(process.env.CONNECTIONS || 1000),
  duration: Number(process.env.DURATION || 15),
  timeout: 10,
  requests: [{
    method: 'POST',
    path: '/api/sale/phone/cart',
    setupRequest: (req) => { req.headers = { ...req.headers, 'x-user-id': `${run}-${n++}` }; return req; },
  }],
}, (err, r) => {
  if (err) { console.error(err); process.exit(1); }
  const wall = (Date.now() - started) / 1000;
  console.log(JSON.stringify({
    target: url, connections: r.connections,
    testSeconds: r.duration, totalRequests: r.requests.total,
    reqPerSecOverall: Math.round(r.requests.total / r.duration),
    latencyMs: { avg: r.latency.average, p50: r.latency.p50, p97_5: r.latency.p97_5, p99: r.latency.p99, max: r.latency.max },
    got2xx: r['2xx'], non2xx: r.non2xx, errors: r.errors, timeouts: r.timeouts, wallSeconds: Math.round(wall),
  }, null, 2));
});
autocannon.track(inst, { renderProgressBar: false, renderResultsTable: false });
