'use strict';
// Persistence queue. Production: BullMQ on Redis. Tests / quick demo: in-process FIFO.
// Producer = API side (never blocks the hot path), Worker = consumer side.

function createProducer(config) {
  if (config.queueMode === 'inline') {
    let handlers = null;
    let chain = Promise.resolve();
    return {
      attach(h) { handlers = h; },
      add(name, data) {
        chain = chain.then(() => handlers[name](data)).catch((e) => console.error('[inline-queue]', e));
      },
      drain: () => chain,
      async close() { await chain; },
    };
  }

  const { Queue } = require('bullmq');
  const IORedis = require('ioredis');
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue('persist', {
    connection,
    defaultJobOptions: {
      attempts: 8,
      backoff: { type: 'exponential', delay: 500 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  });
  return {
    attach() {},
    add: (name, data) => queue.add(name, data).catch((e) => console.error('[queue] enqueue failed', e)),
    drain: async () => {
      // wait until nothing is waiting/active (used by scripts)
      for (let i = 0; i < 200; i++) {
        const c = await queue.getJobCounts('waiting', 'active', 'delayed');
        if (c.waiting + c.active + c.delayed === 0) return;
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    async close() { await queue.close(); connection.disconnect(); },
  };
}

function startWorker(config, handlers) {
  if (config.queueMode === 'inline') return { close: async () => {}, concurrency: 1 };
  const { Worker } = require('bullmq');
  const IORedis = require('ioredis');
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  // One job at a time per worker keeps writes in order. Raising it (or running several workers) is
  // safe: release/confirm refuse to run before their reserve has landed (see strictOrder in persist.js).
  const concurrency = config.workerConcurrency || 1;
  const worker = new Worker('persist', (job) => handlers[job.name](job.data), { connection, concurrency });
  worker.on('failed', (job, err) => console.error(`[worker] ${job && job.name} failed:`, err.message));
  return { close: async () => { await worker.close(); connection.disconnect(); }, concurrency };
}

module.exports = { createProducer, startWorker };
