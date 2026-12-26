const { redis } = require('./redis');
const config = require('./config');

const GEO = 'riders:geo';
const SEEN = 'riders:seen';

async function ping(id, lat, lng) {
  await redis.pipeline().geoadd(GEO, lng, lat, id).zadd(SEEN, Date.now(), id).exec();
}

// Online riders inside the radius, nearest first.
async function nearest(lat, lng, radiusM = config.radiusM) {
  const rows = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', 200, 'WITHCOORD');
  if (!rows.length) return [];
  const seen = await redis.zmscore(SEEN, ...rows.map((r) => r[0]));
  const cutoff = Date.now() - config.offlineAfterS * 1000;
  return rows.filter((_, i) => Number(seen[i]) >= cutoff).map(([id, [x, y]]) => ({ id, lat: +y, lng: +x }));
}

async function position(id) {
  const [[p], seen] = await Promise.all([redis.geopos(GEO, id), redis.zscore(SEEN, id)]);
  if (!p || Number(seen) < Date.now() - config.offlineAfterS * 1000) return null;
  return { lat: +p[1], lng: +p[0] };
}

async function sweepOffline() {
  const stale = await redis.zrangebyscore(SEEN, 0, Date.now() - config.offlineAfterS * 1000);
  if (stale.length) await redis.pipeline().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

// Straight line x 1.3 (road detour) at 6 m/s, plus 60 s handover when not yet picked up.
function eta(rider, { status, r, d }) {
  if (!rider || status === 'DELIVERED' || status === 'CANCELLED') return null;
  const secs = (a, b) => (metres(a, b) * 1.3) / 6;
  return Math.round(status === 'PICKED_UP' ? secs(rider, d) : secs(rider, r) + 60 + secs(r, d));
}
module.exports = { ping, nearest, position, sweepOffline, metres, eta };
