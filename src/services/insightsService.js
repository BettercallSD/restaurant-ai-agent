const insightsRepository = require('../repositories/insightsRepository');
const { nowInTimezone } = require('./openingHoursService');

const BOOKING_STATUSES = ['PENDING', 'CONFIRMED', 'COMPLETED', 'NO_SHOW', 'CANCELLED'];
const ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'PREPARING', 'COMPLETED', 'CANCELLED'];
const MESSAGE_STATUSES = ['READY', 'SENDING', 'SENT', 'FAILED', 'SUPERSEDED'];

/** 'YYYY-MM-DD' minus n days. Noon UTC avoids any daylight-saving edge. */
function minusDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const zeroed = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));
const round1 = (x) => Math.round(x * 10) / 10;

/**
 * @param {object} restaurant
 * @param {number} days 1 = today only, 7 = the last 7 days including today, 30 likewise.
 */
async function getInsights(restaurant, days) {
  const to = nowInTimezone(restaurant.timezone).date;
  const from = minusDays(to, days - 1);

  const [bookingRows, orderRows, messageRows, newGuests] = await Promise.all([
    insightsRepository.bookingStats(restaurant.id, from, to),
    insightsRepository.orderStats(restaurant.id, from, to),
    insightsRepository.messageStats(restaurant.id, from, to, restaurant.timezone),
    insightsRepository.newGuestCount(restaurant.id, from, to, restaurant.timezone),
  ]);

  const byStatus = zeroed(BOOKING_STATUSES);
  let guestsBooked = 0;
  for (const row of bookingRows.byStatus) {
    byStatus[row.status] = row.bookings;
    // Guests who were expected: everything except cancellations.
    if (row.status !== 'CANCELLED') guestsBooked += row.guests;
  }
  const total = BOOKING_STATUSES.reduce((sum, s) => sum + byStatus[s], 0);
  const active = total - byStatus.CANCELLED;
  const decided = byStatus.COMPLETED + byStatus.NO_SHOW;

  const hourCounts = zeroed(Array.from({ length: 24 }, (_, i) => i));
  for (const row of bookingRows.hours) hourCounts[row.hour] = row.bookings;
  const weekdayCounts = zeroed([0, 1, 2, 3, 4, 5, 6]);
  for (const row of bookingRows.weekdays) weekdayCounts[row.weekday] = row.bookings;

  const orders = zeroed(ORDER_STATUSES);
  for (const row of orderRows) orders[row.status] = row.orders;

  const messages = zeroed(MESSAGE_STATUSES);
  let quickNotices = 0;
  for (const row of messageRows) {
    messages[row.status] += row.messages;
    if (row.manual && row.status === 'SENT') quickNotices += row.messages;
  }

  return {
    range: { from, to, days },
    bookings: {
      total,
      byStatus,
      guests: guestsBooked,
      averagePartySize: active > 0 ? round1(guestsBooked / active) : null,
      // Of the bookings that have a result (the guests came, or did not), how many did not.
      noShowRate: decided > 0 ? round1((byStatus.NO_SHOW / decided) * 100) : null,
      cancellationRate: total > 0 ? round1((byStatus.CANCELLED / total) * 100) : null,
    },
    busiestHours: Object.entries(hourCounts)
      .map(([hour, bookings]) => ({ hour: Number(hour), bookings }))
      .filter((h) => h.bookings > 0),
    byWeekday: Object.entries(weekdayCounts).map(([weekday, bookings]) => ({ weekday: Number(weekday), bookings })),
    orders: { total: ORDER_STATUSES.reduce((sum, s) => sum + orders[s], 0) - orders.CANCELLED, byStatus: orders },
    messages: {
      byStatus: messages,
      sent: messages.SENT,
      pending: messages.READY + messages.SENDING,
      failed: messages.FAILED,
      quickNoticesHandedOff: quickNotices,
    },
    newGuests,
  };
}

module.exports = { getInsights, minusDays };
