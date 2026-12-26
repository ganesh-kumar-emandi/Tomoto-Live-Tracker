const { redis, connect } = require('./redis');
const geo = require('./geo');

const CHANNEL = 'order-events';
const clients = new Map(); // orderId -> Set<res>
let sub;

async function start() {
  sub = connect();
  await sub.subscribe(CHANNEL);
  sub.on('message', (_, raw) => {
    const { orderId, event, data } = JSON.parse(raw);
    for (const res of clients.get(orderId) || []) send(res, event, data);
  });
}
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const publish = (orderId, event, data) => redis.publish(CHANNEL, JSON.stringify({ orderId, event, data }));

function subscribe(orderId, req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (!clients.has(orderId)) clients.set(orderId, new Set());
  clients.get(orderId).add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(beat);
    clients.get(orderId)?.delete(res);
    if (!clients.get(orderId)?.size) clients.delete(orderId);
  });
}

// Per-rider cache of active orders, so a location ping never touches Postgres.
const key = (riderId) => `rider:${riderId}:orders`;
const meta = (o) => JSON.stringify({ status: o.status, r: { lat: o.r_lat, lng: o.r_lng }, d: { lat: o.drop_lat, lng: o.drop_lng } });

// Call after every committed change to an order.
async function orderChanged(o) {
  if (o.rider_id) {
    if (['DELIVERED', 'CANCELLED'].includes(o.status)) await redis.hdel(key(o.rider_id), o.id);
    else await redis.hset(key(o.rider_id), o.id, meta(o));
  }
  const pos = o.rider_id ? await geo.position(o.rider_id) : null;
  await publish(o.id, 'status', {
    order_id: o.id, status: o.status, rider_id: o.rider_id,
    eta_seconds: geo.eta(pos, JSON.parse(meta(o))),
  });
}

async function riderMoved(riderId, lat, lng) {
  const active = await redis.hgetall(key(riderId));
  await Promise.all(Object.entries(active).map(([orderId, raw]) =>
    publish(orderId, 'location', { order_id: orderId, lat, lng, eta_seconds: geo.eta({ lat, lng }, JSON.parse(raw)), at: new Date().toISOString() })));
}
module.exports = { start, subscribe, send, orderChanged, riderMoved, stop: () => sub?.quit() };
