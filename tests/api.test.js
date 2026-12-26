// Needs a disposable Postgres and Redis: DATABASE_URL, REDIS_URL.
process.env.JWT_SECRET ||= 'test-secret';
process.env.WEBHOOK_SECRET ||= 'whsec_aiopen_r2_test';
process.env.EVAL_ENABLED = 'true';
process.env.OFFER_TTL_S = '3';
delete process.env.ANTHROPIC_API_KEY;

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { start } = require('../src/server');
const { redis } = require('../src/redis');
const { pool, migrate } = require('../src/db');

let app, base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = { lat: 17.385, lng: 78.4867 };

before(async () => {
  // Destructive: use a disposable database.
  await migrate();
  await pool.query('TRUNCATE users, orders, offers, payment_events CASCADE');
  await redis.flushdb();
  app = await start(0);
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.stop());

async function call(path, { token, body, headers = {}, method } = {}) {
  const res = await fetch(base + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}
const actors = async (riders, restaurants = 1, customers = 1, cap = 2) =>
  (await call('/api/eval/actors', { body: { riders, restaurants, customers, near, rider_capacity: cap } })).body;

function pay(order, id = crypto.randomUUID(), secret = process.env.WEBHOOK_SECRET) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
}
const setStatus = (order, who, status) => call(`/api/orders/${order.id}/status`, { token: who.token, body: { status } });
const create = (customer, restaurant, key = crypto.randomUUID()) =>
  call('/api/orders', { token: customer.token, headers: { 'idempotency-key': key }, body: { restaurant_id: restaurant.id, total: 250 } });
const pingAll = (riders) => Promise.all(riders.map((r) => call(`/api/riders/${r.id}/location`, { token: r.token, body: near })));
const offers = async (r) => (await call(`/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, offerId) => call(`/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token, method: 'POST' });

test('idempotency, webhook security and state machine', async () => {
  const a = await actors(0);
  const [c] = a.customers, [r] = a.restaurants;
  const same = await Promise.all(Array.from({ length: 5 }, () => create(c, r, 'k1')));
  assert.equal(new Set(same.map((x) => x.body.id)).size, 1);
  const order = same[0].body;
  const evt = crypto.randomUUID();
  assert.equal((await setStatus(order, r, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await pay(order, evt, 'wrong')).status, 401);
  assert.equal((await pay(order, evt)).status, 200);
  assert.equal((await pay(order, evt)).status, 409);
  assert.equal((await setStatus(order, r, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await setStatus(order, r, 'ACCEPTED')).status, 200);
  assert.equal((await call(`/api/orders/${order.id}`)).status, 401);
  const support = await call('/api/support/ask', { token: c.token, body: { question: 'where is my order?' } });
  assert.equal(support.body.data.status, 'ACCEPTED');
});

test('parallel dispatch: one rider per order, never over capacity, timeouts move on', async () => {
  await redis.del('riders:geo', 'riders:seen');
  const a = await actors(10, 2, 5, 2); // 20 slots for 30 orders
  await pingAll(a.riders);
  const orders = [];
  for (let i = 0; i < 30; i++) {
    const r = a.restaurants[i % 2];
    const o = (await create(a.customers[i % 5], r)).body;
    await pay(o);
    await setStatus(o, r, 'ACCEPTED');
    orders.push({ o, r });
  }
  await Promise.all(orders.map(({ o, r }) => setStatus(o, r, 'READY')));
  await sleep(1500);

  // Let the first round expire, then check a late accept is refused.
  const early = (await Promise.all(a.riders.map(async (r) => (await offers(r)).map((x) => ({ r, ...x }))))).flat();
  assert.ok(early.length > 0 && early.length <= 20);
  await sleep(3000);
  assert.equal((await accept(early[0].r, early[0].offer_id)).body.error.code, 'OFFER_EXPIRED');

  const won = new Map();
  for (let round = 0; round < 80 && won.size < 20; round++) {
    await pingAll(a.riders);
    await Promise.all(a.riders.map(async (r) => Promise.all((await offers(r)).map(async (x) => {
      const [first, retry] = await Promise.all([accept(r, x.offer_id), accept(r, x.offer_id)]);
      if (first.status === 200 || retry.status === 200) won.set(x.order_id, r.id);
    }))));
    await sleep(250);
  }
  assert.equal(won.size, 20);
  for (const r of a.riders) assert.ok([...won.values()].filter((id) => id === r.id).length <= 2);
  for (const { o, r } of orders) {
    const now = (await call(`/api/orders/${o.id}`, { token: r.token })).body;
    assert.equal(now.rider_id, won.get(o.id) ?? null);
  }
});

test('tracking stream sends snapshot and live location', { timeout: 15000 }, async () => {
  // Unassigned orders from the previous test would compete for this rider.
  await pool.query(`UPDATE orders SET status='CANCELLED' WHERE status='READY' AND rider_id IS NULL`);
  await redis.del('riders:geo', 'riders:seen');
  const a = await actors(1);
  const [rider] = a.riders, [c] = a.customers, [r] = a.restaurants;
  await pingAll(a.riders);
  const o = (await create(c, r)).body;
  await pay(o);
  await setStatus(o, r, 'ACCEPTED');
  await setStatus(o, r, 'READY');
  await sleep(500);
  const [offer] = await offers(rider);
  assert.equal((await accept(rider, offer.offer_id)).status, 200);
  const abort = new AbortController();
  const res = await fetch(`${base}/api/orders/${o.id}/track?token=${c.token}`, { signal: abort.signal });
  const reader = res.body.getReader();
  let text = '';
  const reading = (async () => {
    while (!text.includes('event: location')) text += Buffer.from((await reader.read()).value);
  })();
  await sleep(200);
  await pingAll(a.riders);
  await reading;
  assert.match(text, /event: snapshot/);
  assert.match(text, /"eta_seconds":\d+/);
  abort.abort();
  assert.equal((await setStatus(o, rider, 'PICKED_UP')).status, 200);
  assert.equal((await setStatus(o, rider, 'DELIVERED')).status, 200);
});
