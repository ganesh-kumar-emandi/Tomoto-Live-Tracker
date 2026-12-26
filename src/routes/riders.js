const router = require('express').Router();
const { z } = require('zod');
const { pool, tx } = require('../db');
const { auth } = require('../auth');
const { parse, fail } = require('../errors');
const { load, toJson } = require('../orders');
const geo = require('../geo');
const realtime = require('../realtime');

const self = (req, res, next) => {
  if (req.params.id !== req.user.id) fail(403, 'FORBIDDEN', 'Riders can only act for themselves');
  next();
};
const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });

router.post('/:id/location', auth('rider'), self, async (req, res) => {
  const { lat, lng } = parse(point, req.body);
  await geo.ping(req.user.id, lat, lng);
  await realtime.riderMoved(req.user.id, lat, lng);
  res.status(204).end();
});

router.get('/:id/offers', auth('rider'), self, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [req.user.id]);
  res.json({ offers: rows });
});

router.post('/:id/offers/:offerId/accept', auth('rider'), self, async (req, res) => {
  const { offerId } = parse(z.object({ offerId: z.string().uuid() }), req.params);
  const orderId = await tx(async (c) => {
    const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, req.user.id]);
    if (!found) fail(404, 'OFFER_NOT_FOUND', 'No such offer');
    // Lock order: order row first, then rider row (same order as dispatch).
    const { rows: [o] } = await c.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [offer] } = await c.query(
      'SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
    if (offer.status === 'ACCEPTED') return found.order_id; // client retry
    if (offer.status !== 'PENDING' || !offer.live) fail(409, 'OFFER_EXPIRED', 'This offer is no longer available');
    if (o.status !== 'READY' || o.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'Order cannot be assigned');
    const got = await c.query('UPDATE users SET active_orders = active_orders + 1 WHERE id=$1 AND active_orders < capacity', [req.user.id]);
    if (!got.rowCount) fail(409, 'CAPACITY_FULL', 'You are at capacity');
    await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    await c.query('UPDATE orders SET rider_id=$2, assigned_at=clock_timestamp() WHERE id=$1', [found.order_id, req.user.id]);
    return found.order_id;
  });
  const o = await load(orderId);
  await realtime.orderChanged(o);
  res.json(toJson(o));
});
module.exports = router;
