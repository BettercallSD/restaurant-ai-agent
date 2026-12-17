'use strict';

/**
 * Whether the automatic sender is alive, for the monitoring endpoint (GET /health/ready). The
 * scheduler reports each round here; a monitor such as UptimeRobot then notices when texts have
 * stopped going out, which a plain "is the server up" check never would.
 *
 *   off       no n8n webhook is configured, so there is nothing to watch
 *   starting  configured, still waiting for the first round
 *   ok        rounds are finishing on time
 *   failing   the last round failed (usually the database)
 *   stalled   no round has finished for far longer than the interval, or one is stuck
 */
const state = { configured: false, intervalSeconds: 30, since: 0, lastFinishedAt: null, lastOk: null, runningSince: null };

// A round that is waiting on a slow n8n can legitimately take minutes (20 texts at the timeout each),
// so a running round is only "stuck" after this long.
const STUCK_ROUND_MS = 15 * 60 * 1000;

function configure({ intervalSeconds, now = Date.now() }) {
  Object.assign(state, { configured: true, intervalSeconds, since: now, lastFinishedAt: null, lastOk: null, runningSince: null });
}
function reset() {
  Object.assign(state, { configured: false, intervalSeconds: 30, since: 0, lastFinishedAt: null, lastOk: null, runningSince: null });
}
const roundStarted = (now = Date.now()) => { state.runningSince = now; };
const roundFinished = (ok, now = Date.now()) => { state.runningSince = null; state.lastFinishedAt = now; state.lastOk = ok; };

function getStatus(now = Date.now()) {
  if (!state.configured) return 'off';
  const allowedMs = state.intervalSeconds * 3 * 1000 + 120 * 1000;
  if (state.runningSince !== null && now - state.runningSince > STUCK_ROUND_MS) return 'stalled';
  if (state.lastFinishedAt === null) return now - state.since > allowedMs ? 'stalled' : 'starting';
  if (state.runningSince === null && now - state.lastFinishedAt > allowedMs) return 'stalled';
  return state.lastOk ? 'ok' : 'failing';
}

module.exports = { configure, reset, roundStarted, roundFinished, getStatus };
