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
