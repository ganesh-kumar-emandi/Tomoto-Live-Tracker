const str = { type: 'string' };
const num = { type: 'number' };
const obj = (properties, required) => ({ type: 'object', properties, ...(required && { required }) });
const point = obj({ lat: num, lng: num }, ['lat', 'lng']);

const op = (summary, { body, open, headers = [] } = {}) => ({
  summary,
  ...(open && { security: [] }),
  parameters: headers.map((name) => ({ name, in: 'header', required: true, schema: str })),
  ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
  responses: { 200: { description: 'Success' }, default: { description: 'Error: { error: { code, message, details? } }' } },
});

const paths = {
  '/api/auth/register': { post: op('Register customer, restaurant or rider', { open: true, body: obj({ email: str, password: str, role: str, lat: num, lng: num }, ['email', 'password', 'role']) }) },
  '/api/auth/login': { post: op('Log in', { open: true, body: obj({ email: str, password: str }, ['email', 'password']) }) },
  '/api/orders': { post: op('Create order (customer)', { headers: ['Idempotency-Key'], body: obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, qty: num, price: num }) }, total: num, dropoff: point }, ['restaurant_id']) }) },
  '/api/orders/{id}': { get: op('Get order') },
  '/api/orders/{id}/status': { post: op('Change status', { body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }, ['status']) }) },
  '/api/orders/{id}/track': { get: op('SSE stream: snapshot, status, location events (Bearer or ?token=)') },
  '/api/riders/{id}/location': { post: op('Location ping (rider), returns 204', { body: point }) },
  '/api/riders/{id}/offers': { get: op('Pending offers (rider)') },
  '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept offer (rider)') },
  '/api/payments/webhook': { post: op('Signed payment webhook', { open: true, headers: ['X-Signature'], body: obj({ id: str, type: str, data: obj({ order_id: str, amount: num }) }) }) },
  '/api/support/ask': { post: op('AI support (customer)', { body: obj({ question: str, order_id: str }, ['question']) }) },
  '/api/support/delays': { get: op('Delay reasons for ops (admin)') },
  '/api/eval/actors': { post: op('Test actors (only when EVAL_ENABLED=true)', { open: true, body: obj({ riders: num, restaurants: num, customers: num, near: point, rider_capacity: num }, ['near']) }) },
};

for (const [path, methods] of Object.entries(paths)) {
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: str }));
  for (const m of Object.values(methods)) m.parameters.push(...params);
}

module.exports = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  security: [{ bearer: [] }],
  paths,
};
