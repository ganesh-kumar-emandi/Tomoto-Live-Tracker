const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { pool } = require('../db');
const { sign } = require('../auth');
const { parse, fail } = require('../errors');
const { limit } = require('../ratelimit');

const creds = z.object({ email: z.string().email(), password: z.string().min(8).max(72) });
const register = creds.extend({
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-85).max(85).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine((b) => b.role !== 'restaurant' || (b.lat !== undefined && b.lng !== undefined), { message: 'Restaurants need lat and lng', path: ['lat'] });

router.post('/register', limit('auth', 20), async (req, res) => {
  const b = parse(register, req.body);
  const hash = await bcrypt.hash(b.password, 10);
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (role,email,password_hash,lat,lng) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [b.role, b.email.toLowerCase(), hash, b.lat, b.lng]);
  if (!u) fail(409, 'EMAIL_TAKEN', 'Email already registered');
  res.status(201).json({ id: u.id, role: u.role, token: sign(u) });
});

router.post('/login', limit('auth', 20), async (req, res) => {
  const b = parse(creds, req.body);
  const { rows: [u] } = await pool.query('SELECT * FROM users WHERE email=$1', [b.email.toLowerCase()]);
  if (!u || !(await bcrypt.compare(b.password, u.password_hash))) fail(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  res.json({ id: u.id, role: u.role, token: sign(u) });
});
module.exports = router;
