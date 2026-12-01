const { v4: uuidv4 } = require('uuid');
const logger = require('../logger');

/**
 * Attaches a unique requestId to every request for tracing.
 */
function requestId(req, res, next) {
  req.requestId = req.headers['x-request-id'] || uuidv4();
  res.setHeader('X-Request-Id', req.requestId);
  next();
}

/**
 * Logs each request.
 */
const SLOW_MS = 3000;
function requestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    // A plain message: an object as the message printed "[object Object]",
    // so no request timings were ever visible (2026-12-01).
    const ms = Date.now() - start;
    const user = req.user ? req.user.username : 'anonymous';
    const line = `${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms ${user}`;
    if (ms >= SLOW_MS) logger.warn(`SLOW ${line}`, { requestId: req.requestId });
    else logger.info(line);
  });
  next();
}

/**
 * Global error handler.
 */
function errorHandler(err, req, res, _next) {
  logger.error(err.message || String(err), { stack: err.stack, requestId: req.requestId });
  const status = err.status || 500;
  res.status(status).json({
    error: status === 500 ? 'Internal server error' : err.message,
    requestId: req.requestId,
  });
}

module.exports = { requestId, requestLogger, errorHandler };
