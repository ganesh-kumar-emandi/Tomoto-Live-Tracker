const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('../db');
const { sign } = require('../auth');
const { parse } = require('../errors');

const count = z.number().int().min(0).max(500).default(0);
const body = z.object({
  riders: count, restaurants: count, customers: count,
  near: z.object({ lat: z.number(), lng: z.number() }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

// Mounted only when EVAL_ENABLED=true. Creates real users with real tokens.
router.post('/actors', async (req, res) => {
  const b = parse(body, req.body);
  const make = async (role, n) => {
    const { rows } = await pool.query(
      `INSERT INTO users (role, lat, lng, capacity)
       SELECT $1, $3 + (random()-0.5)*0.01, $4 + (random()-0.5)*0.01, $5 FROM generate_series(1,$2::int) RETURNING id, role, capacity`,
      [role, n, b.near.lat, b.near.lng, b.rider_capacity]);
    return rows.map((u) => ({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) }));
  };
  res.json({
    riders: await make('rider', b.riders),
    restaurants: await make('restaurant', b.restaurants),
    customers: await make('customer', b.customers),
  });
});
module.exports = router;
