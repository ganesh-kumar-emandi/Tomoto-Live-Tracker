class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
const fail = (status, code, message) => { throw new AppError(status, code, message); };

function parse(schema, value) {
  const r = schema.safeParse(value);
  if (!r.success) {
    const details = r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid input', details);
  }
  return r.data;
}

// Every error leaves in one shape: { error: { code, message, details? } }
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let { status, code, message, details } = err;
  if (err.type === 'entity.parse.failed') [status, code, message] = [400, 'BAD_JSON', 'Malformed JSON'];
  if (err.code === '22P02') [status, code, message] = [400, 'VALIDATION_ERROR', 'Invalid id'];
  if (!status || status >= 500) {
    console.error(err);
    [status, code, message] = [500, 'INTERNAL', 'Something went wrong'];
  }
  res.status(status).json({ error: { code, message, details } });
}
module.exports = { AppError, fail, parse, errorHandler };
