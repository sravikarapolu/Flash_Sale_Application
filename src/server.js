'use strict';
const { loadConfig } = require('./config');
const { createRedis, createDb } = require('./infra');
const { createMetrics } = require('./metrics');
const { createProducer, startWorker } = require('./queue');
const { createApp } = require('./app');
const { createPersistHandlers } = require('./persist');

async function main() {
  const config = loadConfig();
  const redis = createRedis(config);
  const db = await createDb(config);
  const metrics = createMetrics();
  const queue = createProducer(config);
  const svc = createApp({ config, redis, db, queue, metrics });

  const runApi = config.role === 'api' || config.role === 'all';
  const runWorker = config.role === 'worker' || config.role === 'all';

  await svc.start({ api: runApi, jobs: runWorker });
  const worker = runWorker ? startWorker(config, createPersistHandlers({ db, metrics, strictOrder: config.persistMode === 'async' })) : null;

  let server = null;
  if (runApi) {
    server = svc.app.listen(config.port, () =>
      console.log(`[flash-sale] role=${config.role} listening on :${config.port} sku=${config.sku} stock=${config.totalStock}`));
  }

  const shutdown = async () => {
    console.log('[flash-sale] shutting down');
    await svc.stop();
    if (server) await new Promise((r) => server.close(r));
    if (worker) await worker.close();
    await queue.close();
    await db.end();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
