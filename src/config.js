const env = process.env;
const need = (k) => {
  if (!env[k]) throw new Error(`Missing env var ${k}`);
  return env[k];
};
module.exports = {
  port: Number(env.PORT || 3000),
  databaseUrl: need('DATABASE_URL'),
  redisUrl: need('REDIS_URL'),
  jwtSecret: need('JWT_SECRET'),
  webhookSecret: need('WEBHOOK_SECRET'),
  evalEnabled: env.EVAL_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  anthropicKey: env.ANTHROPIC_API_KEY,
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  radiusM: Number(env.DISPATCH_RADIUS_M || 5000),
  offerTtlS: Number(env.OFFER_TTL_S || 30),
  offlineAfterS: Number(env.OFFLINE_AFTER_S || 60),
};
