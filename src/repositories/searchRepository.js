const { pool } = require('../db/pool');

const RESULT_LIMIT = 8;

/** Escapes % _ and \ so a search for "50%" matches the text and not "anything". */
const likePattern = (q) => `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

/**
 * One search across a restaurant's guests, bookings and orders (all dates), for the dashboard's
 * search box. `text` matches names, phone numbers, booking notes and menu items; `orderNumber`
 * (from "#12" or "12") additionally matches that day-numbered order on any day. Every value is a
 * query parameter, and the pattern is escaped, so the text can't change the query.
 */
async function search(restaurantId, { text, orderNumber }, executor = pool) {
  const pattern = text ? likePattern(text) : null;
  const [customers, reservations, orders] = await Promise.all([
    pattern
      ? executor.query(
          `SELECT id, name, phone, is_vip FROM customers
           WHERE restaurant_id = $1 AND (name ILIKE $2 ESCAPE '\\' OR phone ILIKE $2 ESCAPE '\\')
           ORDER BY is_vip DESC, created_at DESC LIMIT ${RESULT_LIMIT}`,
          [restaurantId, pattern]
        )
      : { rows: [] },
    pattern
      ? executor.query(
          `SELECT r.id, r.reservation_date::text AS date, r.reservation_time AS time, r.party_size, r.status,
                  c.name AS customer_name, c.phone AS customer_phone
           FROM reservations r JOIN customers c ON c.id = r.customer_id
           WHERE r.restaurant_id = $1
             AND (c.name ILIKE $2 ESCAPE '\\' OR c.phone ILIKE $2 ESCAPE '\\' OR r.special_requests ILIKE $2 ESCAPE '\\')
           ORDER BY r.reservation_date DESC, r.reservation_time DESC LIMIT ${RESULT_LIMIT}`,
          [restaurantId, pattern]
        )
      : { rows: [] },
    executor.query(
      `SELECT o.id, o.order_number, o.order_date::text AS order_date, o.status, o.total_cents,
              c.name AS customer_name, c.phone AS customer_phone
       FROM orders o JOIN customers c ON c.id = o.customer_id
       WHERE o.restaurant_id = $1
         AND (
           ($3::int IS NOT NULL AND o.order_number = $3::int)
           OR ($2::text IS NOT NULL AND (
                c.name ILIKE $2 ESCAPE '\\' OR c.phone ILIKE $2 ESCAPE '\\'
                OR EXISTS (SELECT 1 FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id
                           WHERE oi.order_id = o.id AND mi.name ILIKE $2 ESCAPE '\\')))
         )
       ORDER BY o.created_at DESC LIMIT ${RESULT_LIMIT}`,
      [restaurantId, pattern, orderNumber ?? null]
    ),
  ]);

  return {
    customers: customers.rows.map((c) => ({ id: c.id, name: c.name, phone: c.phone, isVip: c.is_vip })),
    reservations: reservations.rows.map((r) => ({
      id: r.id, date: r.date, time: r.time, partySize: r.party_size, status: r.status,
      customer: { name: r.customer_name, phone: r.customer_phone },
    })),
    orders: orders.rows.map((o) => ({
      id: o.id, orderNumber: o.order_number, orderDate: o.order_date, status: o.status, totalCents: o.total_cents,
      customer: { name: o.customer_name, phone: o.customer_phone },
    })),
  };
}

module.exports = { search, RESULT_LIMIT };
