-- One ACTIVE reservation per (sku, user): last line of defence behind the Redis user key.
CREATE UNIQUE INDEX IF NOT EXISTS reservations_one_active_per_user
  ON reservations (sku, user_id) WHERE status IN ('HELD','CONFIRMED');
