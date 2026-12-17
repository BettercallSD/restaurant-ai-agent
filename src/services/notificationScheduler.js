'use strict';

const { dispatchDue } = require('./notificationDispatcher');

/**
 * Runs the dispatcher on a timer so due messages go out without anyone pressing a button.
 *
 *  - Always dispatches with `onlyEnabled: true`: only restaurants that switched automatic sending on
 *    are touched (restaurants.auto_send_enabled, off by default).
 *  - A tick that is still running is never overlapped by the next one; the next tick is scheduled
 *    only after the last one finishes.
 *  - Safe with several copies of the server running: the dispatcher claims each message atomically.
 *  - A failing tick is logged and the schedule carries on. Counts are logged, never phone numbers
 *    or message text.
 */
function startScheduler({ provider, intervalSeconds = 30, firstRunDelaySeconds = 5, dispatch = dispatchDue, logger, status = null }) {
  let stopped = false;
  let timer = null;
  let running = null;

  const schedule = (seconds) => {
    if (stopped) return;
    timer = setTimeout(tick, seconds * 1000);
    if (timer.unref) timer.unref(); // never keeps the process alive by itself
  };

  async function tick() {
    timer = null;
    running = (async () => {
      let ok = true;
      if (status) status.roundStarted();
      try {
        await dispatch(provider, { onlyEnabled: true });
      } catch (err) {
        ok = false;
        if (logger) logger.error({ err: err.message }, 'automatic sending: a round failed, will keep going');
      }
      if (status) status.roundFinished(ok);
    })();
    await running;
    running = null;
    schedule(intervalSeconds);
  }

  schedule(firstRunDelaySeconds);

  return {
    /** Stops scheduling and waits for a round that is already running to finish. */
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (running) await running;
    },
    /** Runs one round now (used by tests). */
    runOnce: () => dispatch(provider, { onlyEnabled: true }),
  };
}

module.exports = { startScheduler };
