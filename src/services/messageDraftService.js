const messageDraftRepository = require('../repositories/messageDraftRepository');
const { render } = require('./messageTemplates');
const { nowInTimezone } = require('./openingHoursService');
const { toTimestampString, addMinutes } = require('../utils/dateTime');

/**
 * Decides which texts a booking should get and what they say. Pure apart from reading the clock
 * (injectable as `now` for tests); `replaceForReservation` is the only part that writes.
 *
 * Nothing is sent. Drafts are stored as READY for a future SMS sender (docs/MESSAGES.md).
 */

/** The restaurant's local "now" as the same 'YYYY-MM-DD HH:mm:ss' string send_at is stored in. */
function localNowString(restaurant, now) {
  const n = now ?? nowInTimezone(restaurant.timezone);
  return toTimestampString(n.date, n.time);
}

/**
 * @returns {Array<{kind, language, toPhone, body, sendAt}>}
 *  - CONFIRMATION: due immediately.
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
    language: shared.language,
    toPhone: customer.phone,
    body: render({ ...shared, kind, ...extra }),
    sendAt,
  });

  const drafts = [draft('CONFIRMATION', nowStr, { updated })];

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

module.exports = { buildDrafts, replaceForReservation, dropForReservation };
