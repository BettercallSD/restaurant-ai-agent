'use strict';

const messageDraftRepository = require('../repositories/messageDraftRepository');
const { logger } = require('../config/logger');
const {
  CALL_WINDOW_START,
  CALL_WINDOW_END,
  CALL_RETRY_DELAY_MINUTES,
  MAX_NOTIFICATION_ATTEMPTS,
} = require('../config/constants');

/**
 * The seam where a real text or phone provider plugs in. Nothing in the server calls this and no
 * provider ships with it: it exists so that, when a provider is chosen, only an adapter has to be
 * written. A scheduler would call `dispatchDue(provider)` every minute or so.
 *
 * A provider is a plain object:
 *
 *   {
 *     name: 'some-provider',
 *     channels: ['VOICE'],                 // which drafts it can deliver: 'SMS' and / or 'VOICE'
 *     async send(draft) {                  // draft: { id, channel, toPhone, language, body, segments, ... }
 *       return { ok: true, providerRef };  // delivered (or, for a call, placed)
 *       // or { ok: false, retryable: true,  error }  - nothing was placed, safe to try again later
 *       // or { ok: false, retryable: false, error }  - failed for good, or the outcome is unknown
 *     },
 *   }
 *
 * Rules the dispatcher enforces so that a guest is never contacted twice by mistake:
 *  - A draft is claimed (READY -> SENDING) in one atomic step before the provider is called, so two
 *    workers cannot send the same draft, and a draft that stays SENDING (a worker died mid-call) is
 *    never handed out again.
 *  - If `send` throws, the outcome is unknown (a call may have been placed), so it is NOT retried.
 *    Return `retryable: true` only when you know nothing was placed.
 *  - Retries wait CALL_RETRY_DELAY_MINUTES and stop after MAX_NOTIFICATION_ATTEMPTS.
 *  - Calls are only claimed inside the calling window, and never for a booking that is no longer
 *    active.
 *
 * Providers must not log the phone number or message text.
 */
async function dispatchDue(provider, { now = new Date(), limit = 20, onlyEnabled = false } = {}) {
  if (!provider || typeof provider.send !== 'function' || !Array.isArray(provider.channels) || provider.channels.length === 0) {
    throw new Error('A provider needs a send function and a non-empty channels list.');
  }

  // With `onlyEnabled`, only restaurants that switched automatic sending on are touched, and drafts
  // for bookings that already started are retired instead of sent. The scheduler always passes it.
  const expired = onlyEnabled ? await messageDraftRepository.expireStarted({ now }) : 0;
  const claimed = await messageDraftRepository.claimDue({
    channels: provider.channels,
    now,
    limit,
    windowStart: CALL_WINDOW_START,
    windowEnd: CALL_WINDOW_END,
    onlyEnabled,
  });

  const summary = { claimed: claimed.length, sent: 0, retried: 0, failed: 0 };
  if (onlyEnabled) summary.expired = expired;
  for (const draft of claimed) {
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop -- one at a time keeps the order and the load predictable
      result = await provider.send(draft);
    } catch (err) {
      result = { ok: false, retryable: false, error: `provider threw (outcome unknown, not retried): ${err.message}` };
    }

    // eslint-disable-next-line no-await-in-loop
    if (result && result.ok) {
      await messageDraftRepository.markSent(draft.id, result.providerRef);
      summary.sent += 1;
    } else if (result && result.retryable && draft.attempts < MAX_NOTIFICATION_ATTEMPTS) {
      await messageDraftRepository.markRetry(draft.id, { now, delayMinutes: CALL_RETRY_DELAY_MINUTES, error: result.error });
      summary.retried += 1;
    } else {
      await messageDraftRepository.markFailed(draft.id, result && result.error ? result.error : 'provider reported failure');
      summary.failed += 1;
    }
  }

  if (summary.claimed > 0 || summary.expired > 0) logger.info({ provider: provider.name, ...summary }, 'dispatched due notifications');
  return summary;
}

module.exports = { dispatchDue };
