const express = require('express');
const crypto = require('crypto');
const { z } = require('zod');
const { tx } = require('../db');
const config = require('../config');
const { parse, fail } = require('../errors');

const router = express.Router();
const event = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number() }),
});

function verify(header = '', raw) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header);
  if (!m) fail(401, 'BAD_SIGNATURE', 'Missing or malformed X-Signature');
  const expected = crypto.createHmac('sha256', config.webhookSecret).update(`${m[1]}.`).update(raw).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE', 'Signature mismatch');
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 300) fail(400, 'STALE_EVENT', 'Timestamp outside tolerance');
}

// express.raw: the HMAC must be computed over the exact bytes received.
router.post('/webhook', express.raw({ type: () => true, limit: '100kb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verify(req.get('x-signature'), raw);
  let json;
  try { json = JSON.parse(raw); } catch { fail(400, 'BAD_JSON', 'Malformed JSON'); }
  const e = parse(event, json);
  if (e.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });

  await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT status, total, payment_status FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id]);
    if (!o) fail(404, 'ORDER_NOT_FOUND', 'No such order');
    if (Number(o.total) !== e.data.amount) fail(400, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    const first = await c.query('INSERT INTO payment_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [e.id, e.data.order_id]);
    if (!first.rowCount) fail(409, 'REPLAYED_EVENT', 'Event already processed');
    if (o.payment_status === 'PENDING') {
      await c.query('UPDATE orders SET payment_status=$2, paid_at=now() WHERE id=$1',
        [e.data.order_id, o.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID']);
    }
  });
  res.json({ received: true });
});
module.exports = router;
