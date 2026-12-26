const express = require('express');
const swagger = require('swagger-ui-express');
const config = require('./config');
const { errorHandler, fail } = require('./errors');

const app = express();
app.set('trust proxy', 1);
app.use('/api/payments', require('./routes/payments')); // before express.json: needs raw body
app.use(express.json({ limit: '100kb' }));
app.get('/', (req, res) => res.json({ service: 'tomato-live', docs: '/docs' }));
app.get('/health', (req, res) => res.json({ ok: true }));
app.use('/docs', swagger.serve, swagger.setup(require('./openapi')));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/riders', require('./routes/riders'));
app.use('/api/support', require('./routes/support'));
if (config.evalEnabled) app.use('/api/eval', require('./routes/eval'));
app.use(() => fail(404, 'NOT_FOUND', 'No such route'));
app.use(errorHandler);
module.exports = app;
