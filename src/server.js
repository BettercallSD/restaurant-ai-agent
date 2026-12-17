const app = require('./app');
const env = require('./config/env');
const { logger } = require('./config/logger');
const { createN8nProvider } = require('./services/n8nProvider');
const { startScheduler } = require('./services/notificationScheduler');
const senderStatus = require('./services/senderStatus');

const server = app.listen(env.PORT, () => {
  logger.info(`restaurant-ai-agent listening on port ${env.PORT} (${env.NODE_ENV})`);
});

// Automatic sending starts only when an n8n webhook is configured, and then only works on
// restaurants that switched it on (restaurants.auto_send_enabled, off by default).
let scheduler = null;
if (env.N8N_WEBHOOK_URL) {
  try {
    const provider = createN8nProvider({ url: env.N8N_WEBHOOK_URL, secret: env.N8N_WEBHOOK_SECRET, timeoutMs: env.N8N_TIMEOUT_MS });
    senderStatus.configure({ intervalSeconds: env.NOTIFY_INTERVAL_SECONDS });
    scheduler = startScheduler({ provider, intervalSeconds: env.NOTIFY_INTERVAL_SECONDS, logger, status: senderStatus });
    logger.info(`automatic sending through n8n is configured (checks every ${env.NOTIFY_INTERVAL_SECONDS}s); it only works for restaurants with auto_send_enabled`);
  } catch (err) {
    // A misconfigured webhook must not take the whole app down, only the automatic sending.
    logger.error({ err: err.message }, 'automatic sending is OFF: the n8n settings are not usable');
  }
} else {
  logger.info('automatic sending is OFF (no N8N_WEBHOOK_URL); texts stay pending on the Messages tab');
}

async function shutdown(signal) {
  logger.info(`${signal} received, shutting down`);
  if (scheduler) await scheduler.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
