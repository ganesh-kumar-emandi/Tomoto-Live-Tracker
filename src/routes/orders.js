const router = require('express').Router();
const crypto = require('crypto');
const { z } = require('zod');
const { pool, tx } = require('../db');
const { auth } = require('../auth');
const { parse, fail } = require('../errors');
const { load, toJson } = require('../orders');
const { limit } = require('../ratelimit');
const realtime = require('../realtime');
const dispatch = require('../dispatch');
const geo = require('../geo');

const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const create = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({ name: z.string().min(1), qty: z.number().int().positive().max(100), price: z.number().nonnegative().max(100000) })).max(50).default([]),
  total: z.number().positive().max(10000000).optional(),
  dropoff: point.optional(),
});

router.post('/', auth('customer'), limit('orders', 600), async (req, res) => {
  const key = req.get('idempotency-key');
  if (!key || key.length > 200) fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 200 chars)');
  const b = parse(create, req.body);
  const total = b.items.length ? b.items.reduce((s, i) => s + i.qty * i.price, 0) : b.total ?? 100;
  const hash = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex');

  const { rows: [rest] } = await pool.query(`SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id]);
  if (!rest) fail(404, 'RESTAURANT_NOT_FOUND', 'No such restaurant');
  const drop = b.dropoff || { lat: rest.lat + 0.01, lng: rest.lng + 0.01 };

  // The unique constraint decides the winner between concurrent retries.
  const ins = await pool.query(
    `INSERT INTO orders (customer_id,restaurant_id,items,total,drop_lat,drop_lng,idempotency_key,request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id`,
    [req.user.id, b.restaurant_id, JSON.stringify(b.items), total.toFixed(2), drop.lat, drop.lng, key, hash]);
  let id = ins.rows[0]?.id;
  if (!id) {
    const { rows: [old] } = await pool.query('SELECT id, request_hash FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [req.user.id, key]);
    if (old.request_hash !== hash) fail(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
    id = old.id;
  }
  res.status(ins.rowCount ? 201 : 200).json(toJson(await load(id)));
});

async function visible(req) {
  const o = await load(req.params.id);
  const { id, role } = req.user;
  if (!o || (role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(id))) fail(404, 'ORDER_NOT_FOUND', 'No such order');
  return o;
}

router.get('/:id', auth(), async (req, res) => res.json(toJson(await visible(req))));

router.get('/:id/track', auth('customer', 'admin'), async (req, res) => {
  const first = await visible(req);
  realtime.subscribe(first.id, req, res); // subscribe first, then snapshot, so no event is lost
  const o = await load(first.id);
  const pos = o.rider_id ? await geo.position(o.rider_id) : null;
  realtime.send(res, 'snapshot', {
    order_id: o.id, status: o.status, location: pos,
    eta_seconds: geo.eta(pos, { status: o.status, r: { lat: o.r_lat, lng: o.r_lng }, d: { lat: o.drop_lat, lng: o.drop_lng } }),
  });
});

// target status -> allowed source statuses, per role
const RULES = {
  restaurant: { ACCEPTED: ['PLACED'], READY: ['ACCEPTED'], CANCELLED: ['PLACED', 'ACCEPTED'] },
  rider: { PICKED_UP: ['READY'], DELIVERED: ['PICKED_UP'] },
  customer: { CANCELLED: ['PLACED'] },
  admin: { CANCELLED: ['PLACED', 'ACCEPTED', 'READY'] },
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

router.post('/:id/status', auth(), async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(Object.keys(STAMP)) }), req.body);
  const { id: uid, role } = req.user;

  await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    const mine = o && { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id, admin: uid }[role] === uid;
    if (!mine) fail(404, 'ORDER_NOT_FOUND', 'No such order');
    const from = RULES[role][status];
    if (!from) fail(403, 'FORBIDDEN', `A ${role} cannot set ${status}`);
    if (!from.includes(o.status)) fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${status}`);
    if (status === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');

    await c.query(`UPDATE orders SET status=$2, ${STAMP[status]}=clock_timestamp() WHERE id=$1`, [o.id, status]);
    if (status === 'CANCELLED') {
      await c.query(`UPDATE offers SET status='WITHDRAWN' WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED')`, [o.id]);
      await c.query(`UPDATE orders SET payment_status='REFUND_DUE' WHERE id=$1 AND payment_status='PAID'`, [o.id]);
    }
    if (o.rider_id && ['DELIVERED', 'CANCELLED'].includes(status)) {
      await c.query('UPDATE users SET active_orders = active_orders - 1 WHERE id=$1', [o.rider_id]);
    }
  });

  const o = await load(req.params.id);
  await realtime.orderChanged(o);
  if (status === 'READY') await dispatch.request(o.id);
  res.json(toJson(o));
});
module.exports = router;
