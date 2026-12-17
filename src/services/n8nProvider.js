'use strict';

/**
 * A notification provider that hands each due text to an n8n workflow (or anything else that can
 * receive a webhook and answer it): Servora POSTs the message to the workflow's webhook URL and
 * waits for the workflow's reply. The workflow sends the SMS or WhatsApp message and answers
 * `{ "ok": true }`. Because the answer comes back on the same request, Servora only needs to reach
 * n8n, never the other way round, so it also works from a laptop.
 *
 * Plugs into the dispatcher (src/services/notificationDispatcher.js), which guarantees a guest is
 * never messaged twice by mistake. This provider keeps that guarantee by only ever saying "safe to
 * try again" when nothing can have been sent:
 *
 *   workflow answered { ok: true }                       -> sent
 *   workflow answered { ok: false, error, retryable? }   -> failed (retried only if it says so)
 *   could not connect at all (refused, DNS) or HTTP 503  -> retry later: the request never ran
 *   HTTP 429                                             -> retry later
 *   anything else (timeout, reset, 5xx, odd answer)      -> failed, NOT retried: the message may
 *                                                           already have gone out, so a person
 *                                                           checks before it is sent again
 *
 * Nothing here logs a phone number, a message, or the secret.
 */

const NOT_REACHED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const MAX_ERROR_LENGTH = 200;

const short = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_LENGTH);

function assertUsableUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('N8N_WEBHOOK_URL is not a valid URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  // The shared secret travels in a header, so anything that leaves this machine must be encrypted.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('N8N_WEBHOOK_URL must start with https:// (http:// is only allowed for localhost).');
  }
  return url;
}

/**
 * @param {object} options
 * @param {string} options.url      the n8n webhook URL (production URL, workflow activated)
 * @param {string} options.secret   shared secret sent as the X-Servora-Secret header
 * @param {number} [options.timeoutMs] how long to wait for the workflow to answer
 * @param {Function} [options.fetchImpl] for tests
 */
function createN8nProvider({ url, secret, timeoutMs = 15000, fetchImpl = globalThis.fetch }) {
  const target = assertUsableUrl(url);
  if (!secret || secret.length < 16) throw new Error('N8N_WEBHOOK_SECRET must be at least 16 characters.');

  return {
    name: 'n8n',
    channels: ['SMS'],

    async send(draft) {
      const body = JSON.stringify({
        event: 'message.send',
        messageId: draft.id,
        kind: draft.kind,
        channel: draft.channel,
        to: draft.toPhone,
        language: draft.language,
        text: draft.body,
        restaurantId: draft.restaurantId,
        reservationId: draft.reservationId,
        attempt: draft.attempts,
      });

      let response;
      try {
        response = await fetchImpl(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Servora-Secret': secret,
            // The same value every time this message is tried, so a workflow can ignore a repeat.
            'Idempotency-Key': draft.id,
            'User-Agent': 'Servora-Notifier/1',
          },
          body,
          // Never follow a redirect: it would carry the secret to whichever address answered.
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const code = err && err.cause && err.cause.code;
        if (NOT_REACHED.has(code)) {
          return { ok: false, retryable: true, error: `could not reach n8n (${code}); will try again` };
        }
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          return { ok: false, retryable: false, error: `n8n did not answer within ${Math.round(timeoutMs / 1000)}s; check whether it was sent before sending again` };
        }
        return { ok: false, retryable: false, error: `lost the connection to n8n (${short(code || err.message)}); check whether it was sent before sending again` };
      }

      const { status } = response;
      if (status === 503 || status === 429) {
        return { ok: false, retryable: true, error: `n8n is busy or waking up (HTTP ${status}); will try again` };
      }
      if (status === 401 || status === 403) {
        return { ok: false, retryable: false, error: 'n8n refused the secret: check that the Header Auth credential matches N8N_WEBHOOK_SECRET' };
      }
      if (status === 404) {
        return { ok: false, retryable: false, error: 'n8n has no such webhook: use the Production URL and make sure the workflow is activated' };
      }
      if (status >= 300 && status < 400) {
        return { ok: false, retryable: false, error: `n8n redirected the request (HTTP ${status}); use the exact webhook URL` };
      }
      if (status < 200 || status >= 300) {
        return { ok: false, retryable: false, error: `n8n answered HTTP ${status}; check whether it was sent before sending again` };
      }

      let reply = null;
      try {
        reply = JSON.parse((await response.text()).slice(0, 10000));
      } catch {
        reply = null;
      }
      if (reply && reply.ok === true) {
        const ref = short(reply.providerRef);
        return { ok: true, providerRef: ref || null };
      }
      if (reply && reply.ok === false) {
        return { ok: false, retryable: reply.retryable === true, error: short(reply.error) || 'n8n reported a failure' };
      }
      // A 2xx without { "ok": true } usually means the workflow answers "Workflow was started" straight
      // away instead of waiting. Calling that "sent" could be a lie, so it is a failure with a clear fix.
      return {
        ok: false,
        retryable: false,
        error: 'n8n answered without {"ok": true}: end the workflow with a "Respond to Webhook" node that returns it',
      };
    },
  };
}

module.exports = { createN8nProvider, assertUsableUrl };
