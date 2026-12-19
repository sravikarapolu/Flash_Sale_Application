# Flash Sale: real-time inventory allocation

Diwali Mega Sale: 10 phones, ₹20,000 → ₹10,000 (50% off), customers click "Add to Cart" at 12:00 PM.

## Run

```bash
docker compose up --build --scale api=3     # redis, postgres, 3 API replicas, worker, OpenResty edge gate
open http://localhost:8080                  # shop (live stock via SSE, instant "your turn" push)
node scripts/race.js 20 http://localhost:8080   # 20 simultaneous clicks -> exactly 10 winners
docker compose down -v                      # stop and wipe
```

Tests:

```bash
npm test             # 58 tests on in-memory Redis/Postgres fakes, no Docker
npm run test:real    # the SAME 58 tests on real Redis + Postgres (starts and removes throwaway containers)
```

Settings (env, see `src/config.js`): `TOTAL_STOCK`, `HOLD_TTL_SEC`, `SALE_START_AT` (`2026-11-08T12:00:00+05:30`),
`WAITLIST_CAP`, `PAYMENT_PROVIDER=mock|razorpay`, `JWT_SECRET`, `TURNSTILE_SECRET`, `NOTIFY_WEBHOOK_URL`.

## Architecture

```
Browser ─► CDN ─► OpenResty EDGE GATE ─► API x N (stateless)
                  per-IP limit              │  JWT auth, bot check, rate limit, load shedding
                  1 s cache of sale page    ▼
                  SOLD-OUT SHORT CIRCUIT  Redis: atomic Lua reserve (Redis clock)  ◄── hot path
                  (answers in memory)       │ write-through, BEFORE the customer hears "reserved"
                                            ▼
                                          Postgres (source of truth + oversell guard)
Worker: expires holds → hands units to the waitlist, reconcile, queue fallback (BullMQ)
```

## The six questions

| # | Question | Answer in this code |
|---|---|---|
| 1 | Which 10 get phones? | First come, first served: the first 10 requests Redis executes. One atomic Lua script decides, so fairness is simply processing order. |
| 2 | 20 click at once? | Requests run in parallel in the API, but `src/lua/reserve.lua` executes one at a time inside Redis: 10 get `201`, 10 get `409 SOLD_OUT` (and join the waitlist). |
| 3 | Only 10 allocated? | Counter checked and decremented in one atomic script; it can never go below 0. Postgres `CHECK` + conditional `UPDATE ... WHERE available > 0` is a second line of defence, and because persistence is write-through, a refusal there turns into `SOLD_OUT` instead of a false "reserved". |
| 4 | Same unit twice? | Atomic decrement; per-user key (one phone per customer); idempotency keys (a stale answer is never replayed after the hold lapsed); unique reservation ids; partial unique index in Postgres. |
| 5 | Added to cart, never pays? | A hold with a TTL. `release.lua` frees an expired/cancelled unit and, in the same atomic step, hands it to the first customer on the waitlist, who is notified instantly (SSE push, optional webhook). With nobody waiting it returns to stock. Late payment ⇒ automatic refund through the payment provider. |
| 6 | Thousands at once? | The edge gate: once the origin reports "sold out and the line is full" the gate answers further clicks itself and only about 1 request/s reaches the origin. Plus per-IP limits, a 1 s cache of the sale page, per-user/IP Redis limits, load shedding (503), bot check, stateless replicas. Measured below. |

## What survives failures

| Failure | What happens |
|---|---|
| Redis loses all data mid-sale | A 250 ms poller sees the stock key is gone, takes a lock, and rebuilds stock, holds, paid orders and expiries from Postgres. Until then the sale looks sold out (fails closed, never oversells). **Verified on real Redis:** after `FLUSHALL`, paid customers kept their phones and holders kept their holds, drift 0. The waitlist is not persisted: those customers click again. |
| Postgres down at the moment of a reservation | The Redis hold is rolled back and the customer gets `503` to retry. No unit is lost and no phantom hold exists. |
| Two replicas notice a Redis loss together | One rebuilds under a lock; the other waits for it. |
| Replicas disagree on the time | They cannot: the opening instant, hold expiry and sweeping all use Redis `TIME`. |
| Payment arrives after the hold expired | Auto-refund (mock, or Razorpay refund API). |
| Payment event crashes half-way (Redis/Postgres blip) | The event is forgotten so the gateway's retry is processed, not swallowed as a duplicate. (Was a bug: found by `tests/edgecases.test.js`.) |
| Two payments captured for one cart (a retried attempt succeeds as well) | A unique index allows one PAID order per reservation; the second is auto-refunded (`REFUNDED_DUPLICATE_PAYMENT`). (Was a bug.) |
| Every unit is paid for while customers are still waiting | The line is useless once nothing can free up, so the last payment closes it in the same atomic Redis step (`confirm.lua`): the waitlist is cleared, each waiting customer gets a `LINE_CLOSED` push, and newcomers are told "sold out" without being queued (`join.lua`). The line stays open while any unpaid cart exists, because that unit could still be released. |
| Malformed JSON / oversized body | `400` / `413`, not a `503` "we are down". (Was a bug.) |
| 30 clicks from one customer at once; paid customer clicks again or tries to cancel; sale ended; waitlist full | One unit only; they get their own order back; cancel of a paid order refused (`409`); `410`; extra customers told "sold out" with no place in line. All in `tests/edgecases.test.js`, plus a chaos test of mixed carts, cancels, payments and expiries racing, checked against the books. |

The unpaid-cart hold defaults to **5 minutes** (`HOLD_TTL_SEC=300`).

## API

| | |
|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | email + password (scrypt hashes) → HS256 JWT |
| `POST /api/sale/phone/cart` | `Authorization: Bearer <jwt>` (dev: `x-user-id`), optional `Idempotency-Key`. `201` reserved, `200` already yours, `202` entered the draw, `409` sold out, `425` not started, `429` throttled, `403` bot check |
| `GET /api/sale/phone/me`, `DELETE /api/sale/phone/waitlist` | `WAITING`, `HELD`, `CONFIRMED`, `NONE`, … / leave the line |
| `GET /api/me/events` | live push to this customer: `PROMOTED`, `HOLD_EXPIRED`, `PAID`, `PAYMENT_REFUNDED` |
| `GET/DELETE /api/reservations/:id`, `POST /api/checkout/:id` | status / cancel (passes to next in line) / pending order at the **server-side** price |
| `POST /api/webhooks/payment` | signature-checked and de-duplicated; format chosen by `PAYMENT_PROVIDER` |
| `GET /api/sale/phone`, `/stream`, `GET /edge/status` | status (+ `serverNow`), SSE live stock, gate counters |
| `GET /metrics`, `GET /api/admin/reconcile` | Prometheus, drift/invariant check (admin token; blocked at the edge) |
| `/api/dev/*` | development only (off when `NODE_ENV=production`): token minting, gateway simulator, reset, expire now, ledger |

A production instance **refuses to start** with the development JWT / webhook / admin secrets, and does not trust `x-user-id`.

## Layout

- `src/lua/*.lua` atomic reserve / release (+ waitlist hand-over) / confirm / join / rate limit
- `src/inventory.js` stock logic, Redis recovery, sweeper, reconcile
- `src/auth.js` JWT + passwords · `src/notifier.js` push · `src/providers/{mock,razorpay}.js` · `src/payments.js`
- `edge/` OpenResty gate (`nginx.conf`, `limits*.conf`, `upstream.docker.conf`) · `k8s/` manifests · `.github/workflows/ci.yml`
- Pages: `/` shop, `/customers.html` per-customer view, `/sim.html` stampede
- `tests/` 58 tests · `load/blast.js` + `scripts/loadtest.sh` parallel load test · `load/flash-sale.k6.js` k6 script

## Measured capacity (one Windows laptop, 16 CPUs; load generators and servers share the machine)

Every request is a different customer. `scripts/loadtest.sh` runs several generator containers in parallel inside the Docker network
(per-IP limits lifted for the test: `RATE_LIMIT_PER_IP=1000000000 EDGE_LIMITS=./edge/limits.loadtest.conf`).

| Test (20 s, 6 generators × 1,000 = 6,000 connections) | Req/s | Timeouts + errors | Winners | Drift |
|---|---|---|---|---|
| Straight at the 3 API replicas | 2,445 | 9,263 | exactly 10 | 0 |
| Through the edge gate | **14,326** | **0** | exactly 10 | 0 |

Also through the edge: **15,000 simultaneous connections, 723,579 requests, ~14.7k req/s, exactly 10 winners, drift 0, no container crashed.**
About 97% of those requests were answered inside the gate; about 3% reached the origin. About 1% of the generators' own connections timed
out, because the generators were competing with the servers for the same CPUs (the 25 s test ran 49 s).

Limits of this evidence: one machine, not a cloud deployment; the generators are not on separate hardware; a request counted as "answered" is
mostly the gate's `409 SOLD_OUT`, which is the correct answer for those customers. A flash sale of millions still needs a CDN or waiting room
in front of the gate and more than one gate instance (`k8s/edge.yaml` runs 3).

## Not done / not verified (read this)

- **Razorpay adapter is tested only against a local fake of its API** (order creation, signature, refund, event mapping). It has not been run against Razorpay's servers; that needs your test keys.
- **Kubernetes manifests render correctly (`kubectl kustomize`) but were never applied to a cluster**; there was none. **The CI workflow has not run** (no GitHub repo here); its commands were run locally one by one.
- **No Terraform**: it needs a cloud account to mean anything. **Kafka was not used**: BullMQ is the fallback queue, and write-through persistence already keeps winners out of the queue's failure path.
- Bot protection is Cloudflare Turnstile verification at the origin, tested with a fake verifier; it is off unless `TURNSTILE_SECRET` is set.
- The waitlist lives only in Redis (not rebuilt after a Redis wipe). Notifications are live push + an optional webhook; there is no email/SMS provider wired in.
- One Redis stock key handles roughly 100k ops/s. Beyond that, shard stock into buckets or add a waiting room.
- The edge answers "sold out" for everyone once the line is full, including a winner who reloads and clicks again. Their page recovers through `GET /me`, which is not gated.
