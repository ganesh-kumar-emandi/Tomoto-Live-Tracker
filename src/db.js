const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });
pool.on('error', (e) => console.error('pg pool', e.message));

// Run fn inside one transaction. Never call pool.query inside fn: use the client.
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_orders int NOT NULL DEFAULT 0,
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users,
  restaurant_id uuid NOT NULL REFERENCES users,
  rider_id uuid REFERENCES users,
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL,
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz, accepted_at timestamptz, ready_at timestamptz,
  assigned_at timestamptz, picked_up_at timestamptz, delivered_at timestamptz, cancelled_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL REFERENCES users,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','WITHDRAWN')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- Database-level guarantee: at most one live or accepted offer per order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status);
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders,
  received_at timestamptz NOT NULL DEFAULT now()
);`;

async function migrate() {
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(42)');
    await c.query(schema);
  });
}
module.exports = { pool, tx, migrate };
