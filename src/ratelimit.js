const { redis } = require('./redis');
const { fail } = require('./errors');

// Fixed one-minute window per user (or IP).
const limit = (name, max) => async (req, res, next) => {
  const key = `rl:${name}:${req.user?.id || req.ip}:${Math.floor(Date.now() / 60000)}`;
  const [[, n]] = await redis.multi().incr(key).expire(key, 60).exec();
  if (n > max) fail(429, 'RATE_LIMITED', 'Too many requests, retry in a minute');
  next();
};
module.exports = { limit };
