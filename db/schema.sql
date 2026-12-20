-- Postgres = durable source of truth. Redis is the hot path; this is the safety net.

CREATE TABLE IF NOT EXISTS inventory (
  sku        TEXT PRIMARY KEY,
  total      INTEGER NOT NULL CHECK (total >= 0),
  -- units not held and not sold. CHECK makes oversell impossible even if Redis is wrong.
  available  INTEGER NOT NULL CHECK (available >= 0 AND available <= total),
  price      INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reservations (
  id          TEXT PRIMARY KEY,
  sku         TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('HELD','CONFIRMED','EXPIRED','CANCELLED','REJECTED')),
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reservations_sku_status ON reservations (sku, status);
CREATE INDEX IF NOT EXISTS reservations_user ON reservations (sku, user_id);
-- (partial unique index "one active reservation per user" lives in db/constraints.sql,
--  applied by src/db.js when the engine supports it)

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id             TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL,      -- no FK on purpose: reservations are persisted asynchronously
  user_id        TEXT NOT NULL,
  sku            TEXT NOT NULL,
  amount         INTEGER NOT NULL,
  payment_id     TEXT NOT NULL UNIQUE,   -- our payment id (mock) or the provider's order id (Razorpay)
  provider_payment_id TEXT,              -- provider's payment id, needed for refunds
  status         TEXT NOT NULL CHECK (status IN ('PENDING','PAID','FAILED','REFUNDED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_reservation ON orders (reservation_id);

-- Webhook de-duplication: gateways deliver at-least-once.
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id    TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- migration for databases created before provider ids existed
ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_payment_id TEXT;

-- one paid order per reservation: a second captured payment for the same cart must be refunded
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_paid_per_reservation ON orders (reservation_id) WHERE status = 'PAID';

-- FR14: the allocation rules the sale runs under. They stay editable until the first customer
-- reserves; from then on they are locked and a restart with different settings cannot change them.
CREATE TABLE IF NOT EXISTS sale_rules (
  sku        TEXT PRIMARY KEY,
  total      INTEGER NOT NULL CHECK (total >= 0),
  start_at   TIMESTAMPTZ NOT NULL,
  end_at     TIMESTAMPTZ,
  locked_at  TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- FR11: the allocation audit log. Append-only by design: the code only ever inserts, and event_key
-- makes a replayed write (a queue retry) a no-op. `at` is the instant Redis made the decision, and
-- `seq` (RESERVED only) is Redis's own decision counter, so same-millisecond winners keep their order.
CREATE TABLE IF NOT EXISTS allocation_log (
  id             BIGSERIAL PRIMARY KEY,
  at             TIMESTAMPTZ NOT NULL,
  sku            TEXT NOT NULL,
  event          TEXT NOT NULL CHECK (event IN ('RESERVED','WAITLISTED','PROMOTED','RELEASED','CONFIRMED','REJECTED','RULES_LOCKED','RULE_CHANGE_IGNORED')),
  user_id        TEXT,
  reservation_id TEXT,
  seq            BIGINT,
  detail         JSONB NOT NULL DEFAULT '{}',
  event_key      TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS allocation_log_sku_id ON allocation_log (sku, id);
