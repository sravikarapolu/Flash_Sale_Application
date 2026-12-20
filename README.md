# Carelon Marketplace | Diwali Mega Sale

🚀 Live Demo-https://flash-sale-wxrs.onrender.com/

**A real-time flash sale system for limited inventory, simultaneous shoppers, and fair, first-come-first-served allocation.**

![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white) ![Express](https://img.shields.io/badge/Express-API-222222?logo=express) ![Redis](https://img.shields.io/badge/Redis-Atomic%20Allocation-DC382D?logo=redis&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Durable%20Storage-4169E1?logo=postgresql&logoColor=white) ![BullMQ](https://img.shields.io/badge/BullMQ-Background%20Jobs-B34D85) ![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

[Quick start](#quick-start) · [Live demonstrations](#live-demonstrations) · [Architecture](#system-architecture) · [Testing](#testing--validation) · [Trade-offs](#design-decisions--limitations)

> **Reserve first. Pay next. Pass unpaid stock to the next customer.**

## The challenge

At 12:00 PM, 20 customers click **Add to Cart** for the same mobile phone. Only 10 units are available.

| Product | Original price | Discount | Sale price | Stock | Shoppers |
|---|---:|---:|---:|---:|---:|
| Mobile phone | ₹20,000 | 50% | **₹10,000** | 10 | 20 |

The goal is to allocate inventory consistently, give customers a clearly defined opportunity to buy, and handle a sudden increase in traffic without overselling.


## How it works

```mermaid
flowchart TD
    A[20 customers click Add to Cart] --> B[Validate requests and check stock]
    B --> C{Stock available?}
    C -->|Yes| D[Reserve one phone for 5 minutes]
    C -->|No| E[Join waiting line if space remains]
    D --> F{Payment completed in time?}
    F -->|Yes| G[Confirm order]
    F -->|No or cancelled| H[Release reservation]
    H --> I{Anyone waiting?}
    I -->|Yes| J[Offer phone to next customer]
    J --> D
    I -->|No| K[Return phone to available stock]
```

- The first 10 eligible requests processed by the allocation layer can reserve a phone. Other eligible customers may join the waiting line.
- Each successful customer receives a five-minute payment window by default.
- Expired or cancelled reservations are made available to the next eligible waiting customer, who receives a fresh payment window.
- Live updates show customers their reservation, payment and waiting status without refreshing the page.

Payments in the supplied storefront are **simulated**. No real money is collected.

## Quick start

### Prerequisites

- Git
- Docker Engine or Docker Desktop with Docker Compose v2
- Node.js 22 and npm for running tests or development scripts outside containers

### Run locally

```bash
git clone https://github.com/sravikarapolu/Flash_Sale_Application.git
cd Flash_Sale_Application
docker compose up --build --scale api=3
```

Open **[http://localhost:8080](http://localhost:8080)** once the services are healthy. Compose starts the edge gateway, three API replicas, Redis, PostgreSQL and a background worker.

The default local sale opens immediately for convenient testing. To reproduce a scheduled noon opening, set `SALE_START_AT` to a future date at 12:00 PM with the appropriate time-zone offset before starting a fresh sale.

Stop the services with:

```bash
docker compose down
```

PostgreSQL data is stored in a Docker volume. For a disposable local environment only, `docker compose down -v` removes the Compose volumes and their stored data. Do not use that command against data you need to retain.

## Live demonstrations

| Page | What to explore |
|---|---|
| [How it works](http://localhost:8080/how.html) | Explanation of the six assessment questions |
| [Shop](http://localhost:8080/) | Customer-facing storefront and simulated checkout |
| [20-customer live demo](http://localhost:8080/customers.html?demo=together) | Customers competing for limited stock |
| [Reservation expiry demo](http://localhost:8080/customers.html?demo=expire) | Release unpaid stock and observe reallocation |
| [1,000-customer load demo](http://localhost:8080/sim.html?demo=1000) | Concurrent requests and live consistency checks |

The demo pages provide controls that can reset the sale or expire holds. Use them only in a dedicated demonstration environment.

## System architecture

```mermaid
flowchart LR
    U[Customer browser] --> G[OpenResty gateway]
    G --> A[Node.js / Express API replicas]
    A -->|Atomic stock decision| R[(Redis + Lua)]
    A -->|Persist reservation / order| P[(PostgreSQL)]
    A -->|Retry eligible writes| Q[BullMQ queue]
    Q <-->|Job storage| R
    Q --> W[Background worker]
    W -->|Expire and reallocate| R
    W -->|Persist / reconcile| P
    M[Payment simulator] -->|Payment event| A
    A -.->|SSE live updates| U
```

| Component | Responsibility |
|---|---|
| OpenResty | Distributes traffic, rate-limits requests, caches public sale status and rejects excess sold-out traffic |
| Node.js / Express | Handles authentication, request validation, reservation, checkout and notification APIs |
| Redis / Lua | Executes indivisible stock decisions, manages temporary holds and orders the waiting line |
| PostgreSQL | Stores durable reservations, orders and allocation history; enforces database-level safeguards |
| BullMQ | Schedules eligible persistence work and retries failed background writes using Redis |
| Background worker | Sweeps expired holds, promotes waiting customers and checks inventory consistency |
| Server-Sent Events (SSE) | Pushes stock and customer-specific status updates to browsers |
| Payment simulator | Exercises the payment workflow without actual transactions |

**Important:** BullMQ does not choose the initial winners in the default configuration. Redis Lua performs the immediate allocation; successful holds are saved to PostgreSQL before confirmation. BullMQ supports persistence work and retries.

## The six assessment questions

| Question | Implementation |
|---|---|
| Which 10 customers get the phones? | First 10 eligible successful allocations at Redis, not customer device timestamps. |
| What if all 20 click together? | API replicas handle requests concurrently; Redis serializes the atomic reservation operations. |
| How are only 10 units allocated? | A stock check and decrement occur in a single Lua operation; PostgreSQL adds a conditional update and nonnegative stock constraint. |
| How is duplicate allocation prevented? | Reservation ownership, idempotency checks and database uniqueness rules. |
| What if a customer does not pay? | A worker expires the hold and promotes the next eligible waiting customer, if any. |
| How are thousands of requests handled? | Edge caching, rate limiting, overload rejection, stateless API replicas and a sold-out short circuit. |

## Consistency, fairness and recovery

### Inventory invariant

For a fixed stock quantity, at a reconciled state:

```text
Available + Active reservations + Confirmed purchases = Total inventory
```

Stock must remain nonnegative, and retries must not create additional reservations or paid orders. The Live proof panel and reconciliation endpoint expose checks for stock accounting, drift and audit completeness.

### Fairness policy

This implementation uses **first come, first served at the allocation layer**, rather than a lottery. Requests may reach Redis in a different order from when users clicked, because of network delays and server scheduling. Repeated clicks should not obtain extra stock. The waiting line follows its assigned order; the audit log records allocation decisions and their sequence. Once reservations begin, sale rules are locked against conflicting changes on restart.

### Failure handling

| Condition | Intended behavior |
|---|---|
| Duplicate request or payment event | Reuse or safely deduplicate the existing operation |
| Redis or database unavailable | Fail closed or return a retryable response instead of granting uncertain stock |
| Initial reservation cannot be persisted | Roll back the hold in the default synchronous persistence mode |
| Eligible background write fails | Retry via BullMQ |
| Redis data loss | Reconstruct durable stock and reservation state from PostgreSQL |
| Payment arrives after release | Route through the payment reconciliation/refund logic |

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, vanilla JavaScript |
| Backend | Node.js 22, Express |
| Inventory coordination | Redis 7, Lua, ioredis |
| Database | PostgreSQL 16, pg |
| Background processing | BullMQ |
| Gateway | OpenResty (NGINX + Lua) |
| Authentication | JWT, scrypt; optional Cloudflare Turnstile |
| Notifications | SSE, Redis pub/sub |
| Testing | Jest, Supertest, ioredis-mock, pg-mem, autocannon, k6 |
| Deployment | Docker Compose, Kubernetes manifests, Render blueprint |
| Observability | Prometheus-compatible metrics |

The local stack does not require paid cloud infrastructure.

## Configuration

The main settings are defined in [`src/config.js`](src/config.js) and [`docker-compose.yml`](docker-compose.yml). Set Compose-exposed variables in your shell or a local `.env` file before startup.

| Variable | Default | Purpose |
|---|---|---|
| `TOTAL_STOCK` | `10` | Initial sale inventory |
| `HOLD_TTL_SEC` | `300` | Reservation duration in seconds |
| `SALE_START_AT` | Empty | Start immediately unless a zoned timestamp is provided |
| `SALE_END_AT` | Empty | Optional closing time |
| `WAITLIST_CAP` | `5000` | Maximum waiting-line size |
| `RATE_LIMIT_PER_IP` | `600` | Application-level per-IP request limit per window |
| `MAX_INFLIGHT` | `5000` | Maximum in-flight API requests before load shedding |
| `PAYMENT_PROVIDER` | `mock` | Payment simulator or server-side Razorpay adapter |

Additional server settings include `PERSIST_MODE=sync`, `WORKER_CONCURRENCY=1` and `SWEEP_INTERVAL_MS=1000`. To override settings not exposed by Compose, explicitly pass them into the relevant service environment. `SALE_START_AT` and `SALE_END_AT` require a timezone, for example `2027-01-01T12:00:00+05:30`. Configure stock and sale rules before the first reservation.

## API at a glance

The default SKU is `phone`. Customer-specific endpoints require an authenticated identity. Use the development-only identity mechanism only in a test environment.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Service health |
| POST | `/api/auth/register` | Register account |
| POST | `/api/auth/login` | Authenticate |
| GET | `/api/sale/phone` | Sale details and available stock |
| POST | `/api/sale/phone/cart` | Attempt reservation |
| GET | `/api/sale/phone/me` | Current customer state |
| DELETE | `/api/sale/phone/waitlist` | Leave waiting line |
| GET | `/api/reservations/:id` | View own reservation |
| DELETE | `/api/reservations/:id` | Cancel own reservation |
| POST | `/api/checkout/:id` | Create payment order |
| POST | `/api/webhooks/payment` | Process verified payment event |
| GET | `/api/sale/phone/stream` | Live stock stream |
| GET | `/api/me/events` | Customer-specific SSE |
| GET | `/api/dev/proof` | Demo inventory and audit checks |
| GET | `/metrics` | Prometheus metrics |

Reservation responses include `201` (new hold), `200` (existing hold), `409` (sold out), `425` (not started), `410` (ended), `429` (rate limited) and `503` (temporarily unavailable). A sold-out response may include the customer's waiting position. Administrative endpoints `/api/admin/audit` and `/api/admin/reconcile` require an admin token and are blocked by the default edge gateway.

## Testing & validation

Install test dependencies in the repository root:

```bash
npm ci
npm test                # Jest suite using test stand-ins by default
npm run test:coverage   # Coverage report
npm run test:real       # Runs suite with temporary real Redis and PostgreSQL containers
```

For the 20-customer race, start the application with Compose and run against the gateway from another terminal:

```bash
npm run demo:race -- 20 http://localhost:8080
```

Use a fresh sale for each independent run. The race script uses demo identities and reports reservation, sold-out and other response counts. Gateway throttling may reject some requests; larger load tests need an isolated environment with suitable test limits. For sustained load testing, see [`load/`](load/) and the test-specific edge configuration [`edge/limits.loadtest.conf`](edge/limits.loadtest.conf).

### Acceptance scenarios

| Scenario | Expected result |
|---|---|
| 20 eligible requests, 10 available phones | 10 holds, 10 unsuccessful initial allocations |
| 1,000 eligible requests, 10 available phones | At most 10 initial holds; remaining requests wait or receive a controlled rejection |
| Repeated clicks by one customer | No extra active reservation |
| Concurrent requests for the last phone | At most one successful allocation |
| Unpaid hold expires | Stock is released or transferred to next eligible waiting customer |
| Duplicate payment event | No additional confirmed order |
| Payment competes with expiry | No double allocation; late payment handled safely |
| Redis/database failure | Safe rejection or recovery without exceeding stock |

Expected results are not substitutes for recorded test evidence.

### Performance evidence

The previous repository documentation reports a 190-test suite and approximately **14,300 requests/second** through the edge on one laptop, with 10 winners. The existing How it works page reports a different range (16,000–28,000 requests/second). These are historical repository-reported figures, not independently reproduced results; the precise workload, hardware and latency distribution should be recorded before comparing them.

For a reproducible assessment, report offered load, achieved throughput, status-code counts (including edge rejections), P50/P95/P99 latency, worker/API replica count, queue backlog, CPU/memory, and reconciled overselling/duplicate counts. Distinguish gateway responses from completed reservations; a fast sold-out response is not a successful purchase.

## Project structure

```text
Flash_Sale_Application/
├── public/                 # Shop, walkthrough and live demos
├── src/                    # API, inventory, payments, jobs and infrastructure
│   ├── lua/                # Atomic Redis operations
│   ├── app.js              # Express routes and background scheduling
│   ├── config.js           # Application configuration
│   └── server.js           # Service startup
├── db/                     # Database resources
├── edge/                   # OpenResty configuration
├── tests/                  # Automated tests
├── scripts/                # Race and real-infrastructure test runners
├── load/                   # Load testing resources
├── k8s/                    # Kubernetes deployment manifests
├── .github/workflows/       # CI workflows
├── Dockerfile
├── docker-compose.yml
├── docker-compose.test.yml
├── render.yaml
└── README.md
```

## Design decisions & limitations

| Decision | Trade-off |
|---|---|
| Redis for the allocation hot path | Low-latency atomic decisions; requires durable persistence and reconciliation with PostgreSQL |
| Synchronous persistence by default | Adds database latency but reduces the risk of acknowledging an unpersisted hold |
| FIFO at Redis | Clear, auditable policy; not equal lottery odds and may favor faster connections |
| Bounded waiting line and rate limits | Protect capacity; some shoppers may be turned away without a waiting position |
| SSE for status updates | Simple server-to-browser streaming; connection capacity still requires testing |

The application demonstrates one active flash-sale SKU. The storefront includes other product cards, but they do not represent independent live flash sales. The supplied Kubernetes and Render files are deployment options, not proof of a particular production capacity. A single Redis allocation layer remains a coordination bottleneck; production availability, backup and failover behavior require additional validation. The optional asynchronous persistence mode has a larger data-loss window than the default mode. Audit coverage excludes individual requests rejected at the edge or beyond the waiting-list limit.

### Before a real deployment

Disable `ALLOW_DEMO_HEADER` and `ENABLE_DEV_ROUTES`, replace all development secrets and database credentials, restrict internal service access, enable TLS, and review authentication, abuse prevention, persistence, recovery and payment security. The Razorpay server adapter is not connected to the demo Shop checkout. Render plan availability and hosting charges should be checked separately.

## Future enhancements

- Independent inventory and waiting lines for multiple live products.
- Independently auditable lottery allocation as an alternative to FIFO.
- Reproducible published performance results and multi-node failure testing.
- Production payment integration, operational alerting and recovery drills.

---

**Carelon Marketplace — built to demonstrate concurrent inventory allocation, controlled traffic, and transparent customer outcomes.**

Repository metadata declares the ISC license in `package.json`; confirm the intended distribution terms and add a standalone license file if appropriate.

