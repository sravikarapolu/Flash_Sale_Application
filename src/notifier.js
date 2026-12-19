'use strict';
// Tells customers things the moment they happen ("your turn", "hold expired", "paid").
//  * Live push: every API replica subscribes to a Redis channel and forwards events to the
//    Server-Sent-Events connections it holds, so it works with any number of replicas.
//  * Optional webhook (NOTIFY_WEBHOOK_URL): POST each event to your email/SMS/push gateway.
//    Only the opaque user id is sent, never personal data.

function createNotifier({ redis, config, log = console }) {
  const channel = 'flashsale:notify';
  const local = new Map(); // userId -> Set<res>
  let sub = null;

  function deliverLocal(msg) {
    const set = local.get(msg.userId);
    if (!set) return;
    const frame = `event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const res of set) res.write(frame);
  }

  async function start() {
    sub = redis.duplicate();
    if (sub.status && sub.status !== 'ready') await new Promise((r) => sub.once('ready', r));
    await sub.subscribe(channel);
    sub.on('message', (_c, raw) => { try { deliverLocal(JSON.parse(raw)); } catch (_) { /* ignore */ } });
  }

  async function postWebhook(msg) {
    try {
      const r = await fetch(config.notifyWebhookUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(msg), signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) log.error(`[notify] webhook answered ${r.status}`);
    } catch (e) { log.error('[notify] webhook failed:', e.message); }
  }

  function notify(userId, type, data = {}) {
    const msg = { userId, type, data, at: Date.now() };
    redis.publish(channel, JSON.stringify(msg)).catch((e) => log.error('[notify] publish failed:', e.message));
    if (config.notifyWebhookUrl) postWebhook(msg);
  }

  /** Attach an SSE response to a user. Returns a function that detaches it. */
  function attach(userId, res) {
    if (!local.has(userId)) local.set(userId, new Set());
    local.get(userId).add(res);
    return () => {
      const s = local.get(userId);
      if (s) { s.delete(res); if (!s.size) local.delete(userId); }
    };
  }

  async function stop() {
    for (const set of local.values()) for (const res of set) res.end();
    local.clear();
    if (sub) { sub.disconnect(); sub = null; }
  }

  return { start, stop, notify, attach };
}

module.exports = { createNotifier };
