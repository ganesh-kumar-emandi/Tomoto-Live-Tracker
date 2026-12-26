// BASE_URL=... WEBHOOK_SECRET=... ORDERS=200 RIDERS=100 SECONDS=120 npm run simulate
const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const SECONDS = Number(process.env.SECONDS || 120);
const centre = { lat: 17.385, lng: 78.4867 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { delivered: 0, accepts: 0, rejected: 0, errors: 0, doubleAssigned: 0, overCapacity: 0 };
const assigned = new Map(); // orderId -> riderId

async function call(path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  if (res.status >= 500 || res.status === 429) stats.errors++;
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

(async () => {
  const a = (await call('/api/eval/actors', null, { riders: RIDERS, restaurants: 10, customers: 50, near: centre, rider_capacity: 2 })).body;
  let done = false;

  const riders = a.riders.map(async (r) => {
    const pos = { lat: centre.lat + (Math.random() - 0.5) * 0.02, lng: centre.lng + (Math.random() - 0.5) * 0.02 };
    const carrying = new Map(); // orderId -> accepted at
    let lastPing = 0;
    while (!done) {
      if (Date.now() - lastPing >= 5000) {
        pos.lat += (Math.random() - 0.5) * 0.001;
        pos.lng += (Math.random() - 0.5) * 0.001;
        lastPing = Date.now();
        await call(`/api/riders/${r.id}/location`, r.token, pos);
      }
      const { body } = await call(`/api/riders/${r.id}/offers`, r.token);
      for (const o of body.offers || []) {
        const res = await call(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
        if (res.status !== 200) { stats.rejected++; continue; }
        stats.accepts++;
        if (assigned.has(o.order_id) && assigned.get(o.order_id) !== r.id) stats.doubleAssigned++;
        assigned.set(o.order_id, r.id);
        carrying.set(o.order_id, Date.now());
        if (carrying.size > r.capacity) stats.overCapacity++;
      }
      for (const [id, since] of carrying) {
        if (Date.now() - since < 8000) continue; // simulated ride
        await call(`/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
        // Free the local slot first: the server frees it during the request.
        carrying.delete(id);
        if ((await call(`/api/orders/${id}/status`, r.token, { status: 'DELIVERED' })).status === 200) stats.delivered++;
      }
      await sleep(1000);
    }
  });

  const flows = [];
  for (let i = 0; i < ORDERS; i++) {
    flows.push((async () => {
      const c = a.customers[i % a.customers.length], rest = a.restaurants[i % a.restaurants.length];
      const order = (await call('/api/orders', c.token, { restaurant_id: rest.id, total: 250 }, { 'idempotency-key': crypto.randomUUID() })).body;
      const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
      const t = Math.floor(Date.now() / 1000);
      const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
      await call('/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${v1}` });
      await call(`/api/orders/${order.id}/status`, rest.token, { status: 'ACCEPTED' });
      await call(`/api/orders/${order.id}/status`, rest.token, { status: 'READY' });
    })());
    await sleep((SECONDS * 1000) / ORDERS);
  }
  await Promise.all(flows);
  const deadline = Date.now() + 90000;
  while (stats.delivered < ORDERS && Date.now() < deadline) await sleep(1000);
  done = true;
  await Promise.all(riders);
  console.log({ orders: ORDERS, ...stats });
  process.exit(stats.doubleAssigned || stats.overCapacity || stats.errors ? 1 : 0);
})();
