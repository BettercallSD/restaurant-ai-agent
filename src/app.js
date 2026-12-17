const path = require('path');
const express = require('express');
const pinoHttp = require('pino-http');
const routes = require('./routes');
const { errorHandler } = require('./middleware/errorHandler');
const { rejectNullChars } = require('./middleware/rejectNullChars');
const { publicReadLimiter } = require('./middleware/rateLimiters');
const { readiness } = require('./services/healthCheck');
const { notFound } = require('./errors/AppError');
const { logger } = require('./config/logger');
const env = require('./config/env');

const app = express();

// Found during the Phase 17 audit: Express sets this by default, handing out the exact framework
// in every response header for free — no reason to make that easier than it needs to be.
app.disable('x-powered-by');

// Behind a hosting proxy the real visitor address is in X-Forwarded-For; the rate limiters need it.
if (env.TRUST_PROXY > 0) app.set('trust proxy', env.TRUST_PROXY);

// Structured, request-scoped logging (docs/SECURITY.md "unsafe logs"): every request gets a log
// line with method/path/status/duration and a request id, and `req.log` is available to any
// downstream handler (the error handler uses it) as a logger already bound to that request id —
// no need to thread request context through manually. Request *bodies* are never logged by
// pino-http's defaults, which is what keeps customer phone numbers/names out of logs without
// needing a redaction rule for every possible field name.
app.use(pinoHttp({ logger }));

// 32kb is generous for these endpoints — every request body here is a small structured object
// (a reservation, an order's line items, a session patch), never a file upload.
app.use(express.json({ limit: '32kb' }));
app.use(rejectNullChars);

// "Is the process up": always answers, touches nothing. What a host's health check should use.
app.get('/health', (req, res) => res.json({ success: true, status: 'ok' }));

// "Is it actually working": can it reach its database, and (if automatic sending is configured) is the
// sender still running rounds. 503 when not, so an uptime monitor such as UptimeRobot can alert on it.
// Reveals nothing beyond ok / which part is wrong, and is rate-limited like other public reads.
app.get('/health/ready', publicReadLimiter, async (req, res) => {
  const { healthy, body } = await readiness();
  if (!healthy) req.log.warn({ database: body.database, sender: body.sender }, 'health check: not ready');
  res.status(healthy ? 200 : 503).json(body);
});

app.use('/api/v1', routes);

// Staff dashboard: static files only, talking to the API above with the staff JWT. The strict CSP
// (no inline script/style, same-origin only) backs up the page's own rule of rendering customer
// text via textContent, so a name like "<script>…" can never execute.
const DASHBOARD_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};
app.use(
  '/dashboard',
  (req, res, next) => {
    res.set(DASHBOARD_HEADERS);
    next();
  },
  express.static(path.join(__dirname, '..', 'public', 'dashboard'))
);
app.get('/', (req, res) => res.redirect('/dashboard/'));

// Any route that doesn't match becomes a clean 404 through the same error envelope, instead of
// Express's default HTML error page.
app.use((req, res, next) => next(notFound('Route')));

app.use(errorHandler);

module.exports = app;
