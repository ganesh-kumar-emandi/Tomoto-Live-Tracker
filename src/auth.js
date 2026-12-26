const jwt = require('jsonwebtoken');
const config = require('./config');
const { fail } = require('./errors');

const sign = (u) => jwt.sign({ role: u.role }, config.jwtSecret, { subject: u.id, expiresIn: '60d', algorithm: 'HS256' });

const auth = (...roles) => (req, res, next) => {
  const h = req.get('authorization') || '';
  // EventSource cannot set headers, so the SSE route may pass ?token=
  const token = h.startsWith('Bearer ') ? h.slice(7) : req.path.endsWith('/track') ? req.query.token : null;
  if (!token) fail(401, 'UNAUTHENTICATED', 'Bearer token required');
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    fail(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Your role cannot do this');
  next();
};
module.exports = { auth, sign };
