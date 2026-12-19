'use strict';

// All keys of one sale share the hash tag {sku}, so they land in the same slot on
// Redis Cluster and multi-key Lua scripts keep working.
module.exports = (sku) => {
  const t = `{${sku}}`;
  return {
    stock: `stock:${t}`,
    sale: `sale:${t}`,
    expiries: `exp:${t}`,
    waitlist: `wait:${t}`,
    closedLine: `wlclosed:${t}`,
    recoverLock: `lock:recover:${t}`,
    resvPrefix: `resv:${t}:`,
    userPrefix: `user:${t}:`,
    user: (userId) => `user:${t}:${userId}`,
    resv: (id) => `resv:${t}:${id}`,
    idem: (userId, key) => `idem:${t}:${userId}:${key}`,
    rl: (kind, id, bucket) => `rl:${kind}:${id}:${bucket}`,
  };
};
