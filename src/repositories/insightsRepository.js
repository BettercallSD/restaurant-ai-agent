const { pool } = require('../db/pool');

/**
 * Counts for the Insights tab, for the restaurant's own calendar days from `from` to `to`
 * (inclusive). Bookings are counted by the day of the booking, orders by the day they were made,
 * messages by the day they were written, new guests by the day they first appeared. No money is
 * summed anywhere: billing and revenue belong to the restaurant's own till or POS.
 */
async function bookingStats(restaurantId, from, to, executor = pool) {
  const [byStatus, hours, weekdays] = await Promise.all([
    executor.query(
      `SELECT status, count(*)::int AS bookings, COALESCE(sum(party_size), 0)::int AS guests
       FROM reservations
       WHERE restaurant_id = $1 AND reservation_date BETWEEN $2::date AND $3::date
       GROUP BY status`,
      [restaurantId, from, to]
    ),
    executor.query(
      `SELECT extract(hour FROM reservation_time)::int AS hour, count(*)::int AS bookings
       FROM reservations
       WHERE restaurant_id = $1 AND reservation_date BETWEEN $2::date AND $3::date AND status <> 'CANCELLED'
       GROUP BY 1 ORDER BY 1`,
      [restaurantId, from, to]
    ),
    executor.query(
      `SELECT extract(dow FROM reservation_date)::int AS weekday, count(*)::int AS bookings
       FROM reservations
       WHERE restaurant_id = $1 AND reservation_date BETWEEN $2::date AND $3::date AND status <> 'CANCELLED'
       GROUP BY 1 ORDER BY 1`,
      [restaurantId, from, to]
    ),
  ]);
  return { byStatus: byStatus.rows, hours: hours.rows, weekdays: weekdays.rows };
}

async function orderStats(restaurantId, from, to, executor = pool) {
  const result = await executor.query(
    `SELECT status, count(*)::int AS orders
     FROM orders
     WHERE restaurant_id = $1 AND order_date BETWEEN $2::date AND $3::date
     GROUP BY status`,
    [restaurantId, from, to]
  );
  return result.rows;
}

async function messageStats(restaurantId, from, to, timezone, executor = pool) {
  const result = await executor.query(
    `SELECT status, manual, count(*)::int AS messages
     FROM message_drafts
     WHERE restaurant_id = $1 AND (created_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
     GROUP BY status, manual`,
    [restaurantId, from, to, timezone]
  );
  return result.rows;
}

async function newGuestCount(restaurantId, from, to, timezone, executor = pool) {
  const result = await executor.query(
    `SELECT count(*)::int AS n FROM customers
     WHERE restaurant_id = $1 AND (created_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date`,
    [restaurantId, from, to, timezone]
  );
  return result.rows[0].n;
}

module.exports = { bookingStats, orderStats, messageStats, newGuestCount };
