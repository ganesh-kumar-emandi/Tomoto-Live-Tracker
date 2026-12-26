const bcrypt = require('bcryptjs');
const config = require('./config');
const { pool, migrate } = require('./db');
const { redis } = require('./redis');
const app = require('./app');
const dispatch = require('./dispatch');
const realtime = require('./realtime');
const { SELECT } = require('./orders');

async function start(port = config.port) {
  await migrate();
  if (config.adminEmail && config.adminPassword) {
    await pool.query(`INSERT INTO users (role,email,password_hash) VALUES ('admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
      [config.adminEmail.toLowerCase(), await bcrypt.hash(config.adminPassword, 10)]);
  }
  await realtime.start();
  // Restore the rider -> active orders cache in case Redis restarted.
  const { rows } = await pool.query(`${SELECT} WHERE o.rider_id IS NOT NULL AND o.status IN ('READY','PICKED_UP')`);
  for (const o of rows) await realtime.orderChanged(o);
  await dispatch.start();
  const server = app.listen(port);
  await new Promise((r) => server.once('listening', r));
  console.log(`listening on ${server.address().port}`);
  return {
    server,
    async stop() {
      server.closeAllConnections();
      server.close();
      await dispatch.stop();
      await realtime.stop();
      await redis.quit();
      await pool.end();
    },
  };
}
module.exports = { start };
if (require.main === module) start().catch((e) => { console.error(e); process.exit(1); });
