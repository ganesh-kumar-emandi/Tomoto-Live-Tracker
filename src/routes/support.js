const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('../db');
const { auth } = require('../auth');
const { parse, fail } = require('../errors');
const { limit } = require('../ratelimit');
const { SELECT } = require('../orders');
const config = require('../config');
const geo = require('../geo');

const mins = (from, to = new Date()) => (from ? Math.round((to - from) / 60000) : null);

// Delay reasons come from rules over timestamps, not from the model.
function classify(o) {
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return mins(o.created_at, o.delivered_at) > 45 ? 'DELIVERED_LATE' : 'ON_TIME';
  if (o.status === 'PICKED_UP') return mins(o.picked_up_at) > 25 ? 'SLOW_TRANSIT' : 'ON_TIME';
  if (o.status === 'READY' && o.rider_id) return mins(o.assigned_at) > 10 ? 'PICKUP_DELAY' : 'ON_TIME';
  if (o.status === 'READY') return mins(o.ready_at) >= 2 ? 'NO_RIDER_AVAILABLE' : 'FINDING_RIDER';
  if (o.status === 'ACCEPTED') return mins(o.accepted_at) > 20 ? 'KITCHEN_DELAY' : 'ON_TIME';
  if (o.payment_status === 'PENDING') return 'AWAITING_PAYMENT';
  return mins(o.paid_at) > 5 ? 'RESTAURANT_NOT_RESPONDING' : 'ON_TIME';
}

async function facts(o) {
  const pos = o.rider_id ? await geo.position(o.rider_id) : null;
  return {
    order_id: o.id, status: o.status, payment_status: o.payment_status, rider_assigned: Boolean(o.rider_id),
    eta_seconds: geo.eta(pos, { status: o.status, r: { lat: o.r_lat, lng: o.r_lng }, d: { lat: o.drop_lat, lng: o.drop_lng } }),
    minutes_since_ordered: mins(o.created_at), delay_reason: classify(o),
  };
}

const template = (f) => !f ? 'I could not find an order on your account.'
  : `Order ${f.order_id} is ${f.status}. Reason code: ${f.delay_reason}.` +
    (f.eta_seconds ? ` Estimated arrival in about ${Math.ceil(f.eta_seconds / 60)} min.` : ' No live ETA is available right now.');

const tools = [{
  name: 'get_order_status',
  description: "Real status, ETA and delay reason for one of this customer's orders. Omit order_id for the latest order.",
  input_schema: { type: 'object', properties: { order_id: { type: 'string' } } },
}];

async function askModel(question, lookup) {
  const messages = [{ role: 'user', content: question }];
  let used = false;
  for (let i = 0; i < 4; i++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: config.anthropicModel, max_tokens: 1000, tools, messages,
        system: 'You are food delivery support. Always call get_order_status before answering about an order. State only facts in the tool result. If something is missing, say you do not know. Reply in under 80 words.',
      }),
    });
    if (!r.ok) throw new Error(`model API ${r.status}`);
    const msg = await r.json();
    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (!calls.length) {
      // An answer that never read real data is not trusted.
      return used ? msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('') : null;
    }
    used = true;
    messages.push({ role: 'assistant', content: msg.content });
    messages.push({ role: 'user', content: await Promise.all(calls.map(async (c) => ({
      type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(await lookup(c.input.order_id) || { error: 'order not found' }),
    }))) });
  }
  return null;
}

router.post('/ask', auth('customer'), limit('support', 20), async (req, res) => {
  const b = parse(z.object({ question: z.string().min(1).max(500), order_id: z.string().uuid().optional() }), req.body);
  // Scoped to the caller: the model can never read another customer's order.
  const lookup = async (id) => {
    if (id && !z.string().uuid().safeParse(id).success) return null;
    const { rows: [o] } = await pool.query(
      `${SELECT} WHERE o.customer_id=$1 AND ($2::uuid IS NULL OR o.id=$2) ORDER BY o.created_at DESC LIMIT 1`, [req.user.id, id || null]);
    return o ? facts(o) : null;
  };
  const data = await lookup(b.order_id);
  if (b.order_id && !data) fail(404, 'ORDER_NOT_FOUND', 'No such order');

  let answer = null;
  if (config.anthropicKey && data) {
    const q = b.order_id ? `${b.question}\n(order_id: ${b.order_id})` : b.question;
    answer = await askModel(q, lookup).catch((e) => (console.error('support', e.message), null));
  }
  res.json({ answer: answer || template(data), source: answer ? 'ai' : 'fallback', data });
});

router.get('/delays', auth('admin'), async (req, res) => {
  const { rows } = await pool.query(`${SELECT} WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.created_at LIMIT 500`);
  const orders = rows.map((o) => ({ order_id: o.id, status: o.status, delay_reason: classify(o) }));
  const summary = {};
  for (const o of orders) summary[o.delay_reason] = (summary[o.delay_reason] || 0) + 1;
  res.json({ summary, orders });
});
module.exports = router;
