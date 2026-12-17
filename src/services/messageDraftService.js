const messageDraftRepository = require('../repositories/messageDraftRepository');
const { render } = require('./messageTemplates');
const { renderVoice } = require('./voiceTemplates');
const { nowInTimezone } = require('./openingHoursService');
const { toTimestampString, addMinutes } = require('../utils/dateTime');
const { CALL_WINDOW_START, CALL_WINDOW_END } = require('../config/constants');

/**
 * Decides which texts a booking should get and what they say. Pure apart from reading the clock
 * (injectable as `now` for tests); `replaceForReservation` is the only part that writes.
 *
 * Nothing is sent. Drafts are stored as READY for a future sender (docs/MESSAGES.md), one per
 * channel: text messages, and (for restaurants that opt in) a confirmation call.
 */

/** The restaurant's local "now" as the same 'YYYY-MM-DD HH:mm:ss' string send_at is stored in. */
function localNowString(restaurant, now) {
  const n = now ?? nowInTimezone(restaurant.timezone);
  return toTimestampString(n.date, n.time);
}

/**
 * When a call may be placed: now if that is inside the calling window, otherwise the next time the
 * window opens. Both are 'YYYY-MM-DD HH:mm:ss' restaurant-local strings.
 */
function nextCallTime(nowStr) {
  const [date, time] = nowStr.split(' ');
  if (time < CALL_WINDOW_START) return `${date} ${CALL_WINDOW_START}`;
  if (time >= CALL_WINDOW_END) {
    const tomorrow = addMinutes(date, '00:00:00', 24 * 60).date;
    return `${tomorrow} ${CALL_WINDOW_START}`;
  }
  return nowStr;
}

/**
 * @returns {Array<{kind, channel, language, toPhone, body, segments?, sendAt}>}
 *  - CONFIRMATION (SMS): due immediately.
 *  - CONFIRMATION (VOICE), only when the restaurant has switched confirmation calls on: due now, or
 *    when the calling window next opens. If that moment is not before the booking starts, there is
 *    no call (the text already covers it).
 *  - REMINDER: due `reminderLeadMinutes` before the booking. If that moment has already passed
 *    (a booking made shortly before it starts), there is no reminder: the confirmation that goes
 *    out right now already is one.
 */
function buildDrafts({ restaurant, customer, reservation, tableLabels = [], updated = false, now }) {
  const nowStr = localNowString(restaurant, now);
  const shared = {
    language: restaurant.messageLanguage,
    restaurantName: restaurant.name,
    restaurantPhone: restaurant.phone,
    restaurantAddress: restaurant.address,
    customerName: customer.name,
    date: reservation.date,
    time: reservation.time,
    partySize: reservation.partySize,
    tableLabels,
    showTable: restaurant.messageShowTable,
  };
  const draft = (kind, sendAt, extra = {}) => ({
    kind,
    channel: 'SMS',
    language: shared.language,
    toPhone: customer.phone,
    body: render({ ...shared, kind, ...extra }),
    sendAt,
  });

  const drafts = [draft('CONFIRMATION', nowStr, { updated })];

  if (restaurant.confirmationCallEnabled) {
    const callAt = nextCallTime(nowStr);
    if (callAt < toTimestampString(reservation.date, reservation.time)) {
      // "today" / "tomorrow" in the script are relative to the day the call is placed.
      const script = renderVoice({
        language: shared.language,
        restaurantName: restaurant.name,
        date: reservation.date,
        time: reservation.time,
        partySize: reservation.partySize,
        updated,
        today: callAt.split(' ')[0],
      });
      drafts.push({
        kind: 'CONFIRMATION',
        channel: 'VOICE',
        language: shared.language,
        toPhone: customer.phone,
        body: script.text,
        segments: script.segments,
        sendAt: callAt,
      });
    }
  }

  const start = addMinutes(reservation.date, reservation.time, 0);
  const reminder = addMinutes(start.date, start.time, -restaurant.reminderLeadMinutes);
  const reminderAt = toTimestampString(reminder.date, reminder.time);
  if (reminderAt > nowStr) drafts.push(draft('REMINDER', reminderAt));

  return drafts;
}

/**
 * Retire whatever is still waiting for this reservation and write the current set. Meant to be
 * called with the booking's own transaction `client`, so a booking and its drafts commit (or roll
 * back) together.
 */
async function replaceForReservation(client, { restaurant, customer, reservation, tableLabels, updated, now }) {
  await messageDraftRepository.supersedeReady(reservation.id, client);
  const drafts = buildDrafts({ restaurant, customer, reservation, tableLabels, updated, now });
  const saved = [];
  for (const d of drafts) {
    // eslint-disable-next-line no-await-in-loop -- at most two rows, order matters for readability
    saved.push(
      await messageDraftRepository.insert(
        { restaurantId: restaurant.id, reservationId: reservation.id, customerId: customer.id, ...d },
        client
      )
    );
  }
  return saved;
}

/** A cancelled booking must not send its reminder. */
async function dropForReservation(client, reservationId) {
  return messageDraftRepository.supersedeReady(reservationId, client);
}

module.exports = { buildDrafts, nextCallTime, replaceForReservation, dropForReservation };
