'use strict';

// Use the Express route template. Raw URLs can include a reset token, a
// customer identifier, or report filters, even when a request failed.
function routeLabel(req) {
  return typeof req.route?.path === 'string' ? req.route.path : '(unmatched)';
}

function productionLog(tokens, req, res) {
  const elapsed = tokens['total-time'](req, res, 1);
  if (res.statusCode < 400 && Number(elapsed) < 3000) return null;
  return `${req.method} ${routeLabel(req)} ${res.statusCode} ${elapsed} ms`;
}

module.exports = { routeLabel, productionLog };
