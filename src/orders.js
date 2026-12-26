const { pool } = require('./db');

const SELECT = `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng FROM orders o JOIN users r ON r.id = o.restaurant_id`;
const load = async (id, db = pool) => (await db.query(`${SELECT} WHERE o.id = $1`, [id])).rows[0];

const toJson = (o) => ({
  id: o.id, status: o.status, total: Number(o.total), payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, items: o.items,
  dropoff: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at, accepted_at: o.accepted_at, ready_at: o.ready_at,
  picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
});
module.exports = { load, toJson, SELECT };
