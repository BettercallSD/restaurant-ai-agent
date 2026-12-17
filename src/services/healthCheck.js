'use strict';

const { pool } = require('../db/pool');
const senderStatus = require('./senderStatus');

/** True if the database answers a trivial query within `timeoutMs`. Never throws, never says why. */
async function checkDatabase(timeoutMs = 3000, run = () => pool.query('SELECT 1')) {
  let timer;
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The answer for GET /health/ready. Deliberately tells a visitor almost nothing: ok or not, and
 * which of two parts is the problem. No addresses, versions, error text or counts.
 */
async function readiness({ timeoutMs, run, now } = {}) {
  const database = (await checkDatabase(timeoutMs, run)) ? 'ok' : 'down';
  const sender = senderStatus.getStatus(now);
  const healthy = database === 'ok' && sender !== 'stalled' && sender !== 'failing';
  return { healthy, body: { success: healthy, status: healthy ? 'ok' : 'unhealthy', database, sender } };
}

module.exports = { checkDatabase, readiness };
