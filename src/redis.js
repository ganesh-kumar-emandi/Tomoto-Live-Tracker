const Redis = require('ioredis');
const config = require('./config');
// maxRetriesPerRequest: null is required by BullMQ workers
const connect = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
module.exports = { redis: connect(), connect };
