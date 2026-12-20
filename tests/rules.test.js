'use strict';
// FR14: the allocation rules (how many units, when the sale opens and closes) cannot change once
// anyone has taken part. A restart with different settings must not be able to un-start a running
// sale, add stock, or end it early. Before anyone has taken part the rules stay freely configurable.
const request = require('supertest');
const { build, pad } = require('./helpers');

let t;
afterEach(async () => { if (t) await t.close(); t = null; });

// A restart is simulated by changing the settings and running the same boot step on the SAME
// Postgres and Redis, which is what `docker compose up` with new environment values does.
const restart = async (changes) => { Object.assign(t.config, changes); await t.svc.inventory.initSale(); };
const rules = async () => (await t.db.query('SELECT total, start_at, end_at, locked_at FROM sale_rules WHERE sku=$1', [t.config.sku])).rows[0];
const status = async () => (await request(t.app).get(`/api/sale/${t.config.sku}`)).body;
const events = async (type) => {
  await t.svc.inventory.flushAudit();
  return (await t.svc.inventory.listAudit({ limit: 1000 })).filter((e) => !type || e.event === type);
};

describe('before anyone has taken part, the rules stay configurable', () => {
  test('they are recorded at boot and left unlocked', async () => {
    t = await build({ totalStock: 10 });
    const r = await rules();
    expect(r.total).toBe(10);
    expect(r.locked_at).toBeNull();
  });

  test('a changed stock number, start time and end time all take effect on restart', async () => {
    t = await build({ totalStock: 10 });
    const start = Date.now() + 3600e3, end = Date.now() + 7200e3;
    await restart({ totalStock: 7, saleStartExplicit: true, saleStartAt: start, saleEndAt: end });
    const s = await status();
    expect(s.total).toBe(7);
    expect(s.status).toBe('UPCOMING');
    expect(+new Date((await rules()).start_at)).toBe(start);
    expect(+new Date((await rules()).end_at)).toBe(end);
  });
});

describe('once the first customer has reserved, the rules are locked', () => {
  test('a smaller stock number is ignored and the sale keeps the number it started with', async () => {
    t = await build({ totalStock: 10 });
    expect((await t.cart(pad(1))).status).toBe(201);
    await restart({ totalStock: 3 });
    expect(t.config.totalStock).toBe(10);
    expect((await status()).total).toBe(10);
    expect((await rules()).total).toBe(10);
    expect((await rules()).locked_at).not.toBeNull();
    expect(await t.svc.inventory.stockLeft()).toBe(9);            // live stock is untouched
  });

  test('a larger stock number is ignored as well (no adding units mid-sale)', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({ totalStock: 50 });
    expect((await status()).total).toBe(10);
    expect(await t.svc.inventory.stockLeft()).toBe(9);
  });

  test('a restart cannot un-start a running sale', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({ saleStartExplicit: true, saleStartAt: Date.now() + 600e3 });
    expect((await status()).status).toBe('LIVE');
    expect((await t.cart(pad(2))).status).toBe(201);              // a new customer is still served
  });

  test('a restart cannot end a running sale early, or give it an end time', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({ saleEndAt: Date.now() - 60_000 });
    expect((await status()).status).toBe('LIVE');
    expect(t.config.saleEndAt).toBe(0);
    expect((await t.cart(pad(2))).status).toBe(201);
  });

  test('without an explicit SALE_START_AT the stored start is simply kept, quietly', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    const before = +new Date((await rules()).start_at);
    await restart({ saleStartAt: Date.now() + 999999 });         // "open now" boot default, not an operator choice
    expect(+new Date((await rules()).start_at)).toBe(before);
    expect((await status()).status).toBe('LIVE');
    expect(await events('RULE_CHANGE_IGNORED')).toHaveLength(0);
  });

  test('restarting with unchanged settings is silent', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({});
    await restart({});
    expect(await events('RULE_CHANGE_IGNORED')).toHaveLength(0);
  });

  test('the lock and every ignored change are written to the audit log once, with what was asked and what was kept', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({ totalStock: 3 });
    await restart({ totalStock: 3 });                             // same attempt again: still one entry
    const locked = await events('RULES_LOCKED');
    expect(locked).toHaveLength(1);
    const ignored = await events('RULE_CHANGE_IGNORED');
    expect(ignored).toHaveLength(1);
    expect(ignored[0].detail).toMatchObject({ rule: 'totalStock', asked: 3, kept: 10 });
  });

  test('a database that already has reservations but no recorded rules is locked on first boot', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await t.db.query('DELETE FROM sale_rules');
    await restart({});
    expect((await rules()).locked_at).not.toBeNull();
  });

  test('the dev reset starts a fresh sale: it unlocks the rules and clears the audit log', async () => {
    t = await build({ totalStock: 10 });
    await t.cart(pad(1));
    await restart({ totalStock: 7 });                             // refused: locked
    expect((await status()).total).toBe(10);
    await t.svc.inventory.resetSale();                            // the operator's latest request (7) is what a reset starts from
    expect((await status()).total).toBe(7);
    expect((await rules()).locked_at).toBeNull();
    expect(await events()).toHaveLength(0);
  });
});
