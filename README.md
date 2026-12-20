# Carelon Marketplace: Flash Sale

## 1. Problem statement

**Real-time inventory allocation for an e-commerce flash sale.**

It is the Diwali Mega Sale. One mobile phone is on offer:

- Original price **₹20,000**, **50% off**, so the sale price is **₹10,000**.
- Only **10 units** in stock.
- The sale starts at exactly **12:00 PM**.
- **20 customers click "Add to Cart" at the same instant.**

The system must be **fair**, **efficient**, and must **never oversell**.

The six questions it has to answer:

1. Which 10 customers get the product?
2. What happens when all 20 click at the same time?
3. How do you make sure only 10 units are allocated?
4. How do you stop the same unit being given to two customers?
5. What if a customer adds to cart but never pays?
6. How do you handle thousands of customers clicking at once?

---

## 2. Proposed solution

**Reserve stock with one atomic operation, hold it briefly, and pass it on if it is not paid for.**

- **Decide in one place, in one step.** The check "is there stock?" and the action "take one" happen together inside Redis as a single script, so two customers can never take the same unit. The first 10 requests Redis processes win, so the allocation is first come, first served.
- **Reserve, then pay.** *Add to cart* reserves a unit for the customer for 5 minutes. They then pay, or the unit is released.
- **Pass unpaid units on.** A customer who finds the phone sold out joins a waiting line. If a cart expires or is cancelled, the unit goes straight to the first person in line, who is told instantly.
- **Keep a durable record.** PostgreSQL stores every reservation and order. A winner is saved there *before* the customer is told "reserved", and the database refuses to go below zero stock as a second guard.
- **Protect the system from the crowd.** A gate in front of the servers limits each address, caches the sale page, and answers "sold out" itself once nothing is left, so most of a stampede never reaches the servers.
- **Fail safe.** If anything is uncertain, the system says "sold out" or "try again". It never oversells.

| # | Question | Answer in short |
|---|---|---|
| 1 | Which 10 get it? | The first 10 requests Redis executes. |
| 2 | 20 click at once? | Redis runs them one at a time: 10 reserved, 10 sold out and put in line. |
| 3 | Only 10 allocated? | An atomic check-and-decrement, plus a database constraint behind it. |
| 4 | No double allocation? | Atomic decrement, one reservation per customer, idempotency keys, unique database indexes. |
| 5 | Adds to cart, never pays? | A 5-minute hold; then the unit goes to the next person in line. |
| 6 | Thousands at once? | An edge gate, rate limits, load shedding and stateless servers you can multiply. |

---

## 3. System architecture

```
 Customer's browser
        │
        ▼
 ┌───────────────────────────────────────────────┐
 │  EDGE GATE  (OpenResty)                       │
 │  per-IP limit · caches the sale page          │
 │  answers "sold out" itself once the line is   │
 │  full                                         │
 └───────────────────────┬───────────────────────┘
                         ▼
 ┌───────────────────────────────────────────────┐
 │  API SERVERS  (Node.js + Express, many copies)│
 │  login · rate limit · bot check · load shed   │
 │  idempotency · live updates                   │
 └──────────┬────────────────────────┬───────────┘
            │                        │
            ▼                        ▼
 ┌────────────────────┐   ┌─────────────────────────┐
 │  REDIS             │   │  POSTGRESQL             │
 │  atomic Lua scripts│──►│  source of truth        │
 │  stock · holds ·   │   │  reservations · orders  │
 │  waiting line      │   │  final oversell guard   │
 └────────────────────┘   └─────────────────────────┘
            ▲
            │
 ┌──────────┴─────────────────────────────────────┐
 │  WORKER  (Node.js)                             │
 │  expires unpaid carts · hands units to the line│
 │  checks Redis against Postgres · retries writes│
 └────────────────────────────────────────────────┘

 Payment gateway ──signed webhook──► API ──► confirm the order, or refund
```

| Part | Responsibility |
|---|---|
| **Edge gate** | Keeps most of a crowd away from the servers. |
| **API servers** | Receive requests, check who the customer is, and call Redis. They hold no state, so more copies can be added. |
| **Redis** | The fast, decisive layer: live stock, holds, expiry times and the waiting line. |
| **PostgreSQL** | The permanent record. Redis can be rebuilt from it. |
| **Worker** | Background jobs: expiring carts, serving the waiting line, and consistency checks. |

---

## 4. How it works

Each step below names the technologies used for it.

### Step 1: The sale opens
Requests before the start time are refused. The opening time, the hold deadlines and the expiry sweep all use **Redis's own clock**, so no server can disagree about when the sale began.

**Technologies:** Redis `TIME`, a configurable start time (`SALE_START_AT`).

### Step 2: A customer presses Add to cart
The request passes the edge gate, then an API server. The server checks the customer's login token, applies per-customer and per-address rate limits, refuses new work if it is overloaded, and optionally runs a bot check. A retried request carrying the same idempotency key cannot reserve twice.

**Technologies:** OpenResty (edge), Node.js and Express (API), JWT login tokens and scrypt password hashing (built-in `crypto`), Redis counters for rate limiting, Cloudflare Turnstile for the optional bot check.

### Step 3: One unit is reserved, atomically
The server runs one script inside Redis. In a single uninterrupted step it checks that the sale is open, checks that this customer holds nothing, checks the stock, takes one unit, and creates a hold that expires in 5 minutes. Twenty simultaneous requests are therefore processed one at a time: the first 10 win and the rest are told "sold out".

**Technologies:** Redis, Lua scripts (`src/lua/reserve.lua`), `ioredis`.

### Step 4: The winner is saved before they are told
Before replying "reserved", the server writes the reservation to the database. The database independently refuses to let stock go below zero, so a bug in the fast layer still cannot oversell. If the database is unavailable, the hold is rolled back and the customer is asked to retry, so no unit is lost.

**Technologies:** PostgreSQL (`pg`), a `CHECK (available >= 0)` constraint, a conditional `UPDATE`, unique indexes (one active reservation per customer, one paid order per reservation). A **BullMQ** queue retries any write that could not be saved at once.

### Step 5: The customer pays
Add to cart turns into **Pay now**, which takes the customer down to the payment section. They confirm the payment there and see **"Purchased. Your order is confirmed."** The server creates the order at its own price (₹10,000); the browser never sends an amount. The gateway confirms through a signed webhook, which is checked and de-duplicated. A payment arriving after the hold expired, or a second payment for the same cart, is refunded automatically.

**Technologies:** Express routes, HMAC-signed webhooks, PostgreSQL for orders. In this demo the gateway is a **built-in simulator**; a **Razorpay** adapter is written for the server but is not connected to the Shop page, so real payments can be added later.

### Step 6: Sold out? Wait in line
A customer who finds no stock joins a first-come waiting line and is shown their position. The page updates by itself, with no refreshing.

**Technologies:** a Redis sorted set for the line (ordered by arrival), **Server-Sent Events** for live updates, Redis pub/sub to reach whichever server holds that customer's connection.

### Step 7: A cart is not paid, and the unit moves on
A worker checks for expired carts every second. When a cart expires or is cancelled, one script frees the unit and, in the same atomic step, hands it to the first person in line, who is notified at once and gets a fresh 5 minutes. With nobody waiting, the unit returns to stock. When every unit is paid for, the line closes, since nothing can free up, and everyone in it is told.

**Technologies:** a Node.js worker, Redis Lua scripts (`release.lua`, `confirm.lua`, `join.lua`), Server-Sent Events.

### Step 8: Thousands click at once
Most of the crowd never reaches the servers. The edge gate limits each address and caches the sale page for one second, and once the sale is sold out and the line is full it answers further clicks itself. Behind it, the servers shed load with a quick "busy" reply when overloaded, and more copies can be started.

**Technologies:** OpenResty (nginx with Lua), rate-limit and load-shedding code in Node.js, Docker Compose (3 API copies), Kubernetes manifests (autoscaling the API).

### Step 9: Failures are survived
If Redis loses all its data, the app rebuilds stock, holds and paid orders from PostgreSQL, and looks "sold out" until then, never oversold. A background check compares Redis with the database and reports any drift.

**Technologies:** PostgreSQL as the source of truth, a recovery routine and reconcile job in Node.js, Prometheus metrics (`prom-client`).

### Step 10: What the customer sees
Four pages served by the same Node server: **How it works** (the six questions from the brief, each with a button that runs a live demo), the **Shop** (a storefront with six product cards, where only the phone is live), **Live demo** (20 named customers competing, with a live ledger) and **Load test** (up to 1,000 virtual customers released at once). The two demo pages share a **Live proof** panel that reads the server every two seconds and shows that nothing is oversold, that Redis and the database agree, that every unit is accounted for, that the audit log is complete, and the latest allocation decisions. Every page carries a strip saying payments are simulated.

**Technologies:** plain HTML, CSS and JavaScript, with no framework and no build step.

### Step 11: Testing and delivery
The 190 tests include 20 and 1,000 simultaneous customers, and they run both on in-memory stand-ins and on real Redis and Postgres. Load tests measured about 14,300 requests per second through the edge gate with exactly 10 winners every time, on one laptop.

**Technologies:** Jest and Supertest, ioredis-mock and pg-mem, Docker and Docker Compose, autocannon and k6 for load, Kubernetes manifests, a GitHub Actions workflow, and a Render blueprint for a public deployment.

### Step 12: Fixed rules and an audit trail
Once the first customer has reserved, the sale's rules (how many units, when it opens and closes) are locked in PostgreSQL. A restart with different settings cannot change them, and each refused change is recorded. Every decision is also written to an append-only audit log, in the same transaction as the reservation it concerns: who was reserved a unit and in what order (Redis's own decision counter), who was put in line, who was released or passed over, and who paid. An audit check on the reconcile report proves that every reservation has an entry. Customers turned away at the edge, or beyond the waiting-line limit, are counted in metrics but not listed one by one.

**Technologies:** PostgreSQL tables `sale_rules` and `allocation_log`, a decision counter inside the Redis Lua reserve script, and read-only endpoints `GET /api/admin/audit` (admin token) and `GET /api/dev/audit` (demo).
