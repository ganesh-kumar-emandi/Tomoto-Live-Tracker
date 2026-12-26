const { Queue, Worker } = require('bullmq');
const { pool, tx } = require('./db');
const { redis, connect } = require('./redis');
const config = require('./config');
const geo = require('./geo');
const { load } = require('./orders');

const PENDING = 'dispatch:pending'; // orders still needing a rider
let queue, worker, timer;
let connections = [];

// jobId = orderId means one order is never queued twice at the same moment.
const enqueue = (orderId) => queue.add('dispatch', { orderId }, { jobId: orderId, removeOnComplete: true, removeOnFail: true });

async function request(orderId) {
  await redis.sadd(PENDING, orderId);
  await enqueue(orderId);
}

// One step: expire a stale offer, then offer to the nearest eligible rider. Safe to run any number of times.
async function step(orderId) {
  const o = await load(orderId);
  if (!o || o.status !== 'READY' || o.rider_id) return redis.srem(PENDING, orderId);

  const near = await geo.nearest(o.r_lat, o.r_lng);
  await tx(async (c) => {
    const { rows: [cur] } = await c.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (cur.status !== 'READY' || cur.rider_id) return;
    await c.query(`UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires_at <= clock_timestamp()`, [orderId]);
    if ((await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId])).rowCount) return;
    if (!near.length) return;

    // Skip riders who recently ignored this order.
    const tried = new Set((await c.query(
      `SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - interval '90 seconds'`, [orderId])).rows.map((r) => r.rider_id));
    // Batching: prefer a rider already collecting from this restaurant for a nearby drop.
    const batch = new Set((await c.query(
      `SELECT rider_id, drop_lat, drop_lng FROM orders WHERE restaurant_id=$1 AND status='READY' AND rider_id IS NOT NULL`, [o.restaurant_id]))
      .rows.filter((b) => geo.metres({ lat: b.drop_lat, lng: b.drop_lng }, { lat: o.drop_lat, lng: o.drop_lng }) <= 2000).map((b) => b.rider_id));
    const candidates = [...near].filter((r) => !tried.has(r.id)).sort((a, b) => batch.has(b.id) - batch.has(a.id));

    for (const { id } of candidates) {
      // Row lock serialises offers to one rider; SKIP LOCKED moves on instead of waiting.
      const { rows: [rider] } = await c.query(
        `SELECT capacity, active_orders FROM users WHERE id=$1 AND role='rider' AND active_orders < capacity FOR UPDATE SKIP LOCKED`, [id]);
      if (!rider) continue;
      // Pending offers reserve a slot. Counted AFTER the lock so it sees committed offers.
      const { rows: [{ n }] } = await c.query(
        `SELECT count(*)::int AS n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp()`, [id]);
      if (rider.active_orders + n >= rider.capacity) continue;
      await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1,$2, clock_timestamp() + make_interval(secs => $3))`,
        [orderId, id, config.offerTtlS]);
      return;
    }
  });
}

async function start() {
  connections = [connect(), connect()];
  queue = new Queue('dispatch', { connection: connections[0] });
  worker = new Worker('dispatch', (job) => step(job.data.orderId), { connection: connections[1], concurrency: 8 });
  worker.on('failed', (job, e) => console.error('dispatch failed', job?.data, e.message));
  // Rebuild after a restart.
  const { rows } = await pool.query(`SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL`);
  for (const r of rows) await redis.sadd(PENDING, r.id);
  // Ticker drives timeouts and retries. Reads only Redis when idle.
  timer = setInterval(async () => {
    try {
      await geo.sweepOffline();
      for (const id of await redis.smembers(PENDING)) await enqueue(id);
    } catch (e) { console.error('ticker', e.message); }
  }, 1000);
}

async function stop() {
  clearInterval(timer);
  await worker?.close();
  await queue?.close();
  // BullMQ does not close connections that were passed in.
  await Promise.all(connections.map((c) => c.quit().catch(() => {})));
}
module.exports = { start, stop, request, step };
