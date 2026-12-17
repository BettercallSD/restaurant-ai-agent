const { pool } = require('../db/pool');

const mapCustomer = (row) => ({ id: row.id, restaurantId: row.restaurant_id, phone: row.phone, name: row.name });

/**
 * A customer here is just "a phone number this restaurant has talked to before" — there is no
 * login. `ON CONFLICT ... DO UPDATE` makes this atomic even under concurrent calls from the same
 * number (e.g. a dropped call retried immediately): the unique (restaurant_id, phone) constraint
 * means Postgres resolves the race itself, no extra locking needed for this one.
 */
async function findOrCreate(restaurantId, phone, name, executor = pool) {
  const result = await executor.query(
    `INSERT INTO customers (restaurant_id, phone, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (restaurant_id, phone)
     DO UPDATE SET name = COALESCE(EXCLUDED.name, customers.name)
     RETURNING id, restaurant_id, phone, name`,
    [restaurantId, phone, name ?? null]
  );
  return mapCustomer(result.rows[0]);
}

async function findByPhone(restaurantId, phone, executor = pool) {
  const result = await executor.query(
    `SELECT id, restaurant_id, phone, name FROM customers WHERE restaurant_id = $1 AND phone = $2`,
    [restaurantId, phone]
  );
  return result.rows[0] ? mapCustomer(result.rows[0]) : null;
}

async function findById(id, executor = pool) {
  const result = await executor.query(`SELECT id, restaurant_id, phone, name FROM customers WHERE id = $1`, [id]);
  return result.rows[0] ? mapCustomer(result.rows[0]) : null;
}

// --- staff view: the Customers tab (see customerController.js) ---

/** Escapes % _ and \ so a search for "50%" matches the text and not "anything". */
const likePattern = (q) => `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

const mapProfile = (row) => ({
  id: row.id,
  name: row.name,
  phone: row.phone,
  isVip: row.is_vip,
  notes: row.notes,
  bookings: row.bookings,
  visits: row.visits,
  noShows: row.no_shows,
  cancellations: row.cancellations,
  orders: row.orders,
  lastBookingDate: row.last_booking_date,
  lastOrderDate: row.last_order_date,
  createdAt: row.created_at,
});

const PROFILE_SELECT = `
  SELECT c.id, c.name, c.phone, c.is_vip, c.notes, c.created_at,
         (SELECT count(*) FROM reservations r WHERE r.customer_id = c.id)::int AS bookings,
         (SELECT count(*) FROM reservations r WHERE r.customer_id = c.id AND r.status = 'COMPLETED')::int AS visits,
         (SELECT count(*) FROM reservations r WHERE r.customer_id = c.id AND r.status = 'NO_SHOW')::int AS no_shows,
         (SELECT count(*) FROM reservations r WHERE r.customer_id = c.id AND r.status = 'CANCELLED')::int AS cancellations,
         (SELECT count(*) FROM orders o WHERE o.customer_id = c.id AND o.status <> 'CANCELLED')::int AS orders,
         (SELECT max(r.reservation_date)::text FROM reservations r WHERE r.customer_id = c.id AND r.status <> 'CANCELLED') AS last_booking_date,
         (SELECT max(o.order_date)::text FROM orders o WHERE o.customer_id = c.id AND o.status <> 'CANCELLED') AS last_order_date
  FROM customers c`;

/** Guests of one restaurant, most recently active first. `q` matches name or phone. */
async function listProfiles(restaurantId, { q, vip, limit = 100 } = {}, executor = pool) {
  const result = await executor.query(
    `${PROFILE_SELECT}
     WHERE c.restaurant_id = $1
       AND ($2::text IS NULL OR c.name ILIKE $2 ESCAPE '\\' OR c.phone ILIKE $2 ESCAPE '\\')
       AND ($3::boolean IS NULL OR c.is_vip = $3::boolean)
     ORDER BY GREATEST(
                (SELECT max(r.reservation_date) FROM reservations r WHERE r.customer_id = c.id AND r.status <> 'CANCELLED'),
                (SELECT max(o.order_date) FROM orders o WHERE o.customer_id = c.id AND o.status <> 'CANCELLED')
              ) DESC NULLS LAST, c.created_at DESC
     LIMIT $4`,
    [restaurantId, q ? likePattern(q) : null, vip ? true : null, limit]
  );
  return result.rows.map(mapProfile);
}

async function findProfile(id, restaurantId, executor = pool) {
  const result = await executor.query(`${PROFILE_SELECT} WHERE c.id = $1 AND c.restaurant_id = $2`, [id, restaurantId]);
  return result.rows[0] ? mapProfile(result.rows[0]) : null;
}

/** A guest's recent history for the detail panel: bookings, orders and the messages sent to them. */
async function findHistory(id, restaurantId, executor = pool) {
  const [reservations, orders, messages] = await Promise.all([
    executor.query(
      `SELECT r.id, r.reservation_date::text AS date, r.reservation_time AS time, r.party_size, r.status,
              COALESCE(array_agg(t.label ORDER BY t.label) FILTER (WHERE t.id IS NOT NULL), '{}') AS tables
       FROM reservations r
       LEFT JOIN reservation_tables rt ON rt.reservation_id = r.id
       LEFT JOIN tables t ON t.id = rt.table_id
       WHERE r.customer_id = $1 AND r.restaurant_id = $2
       GROUP BY r.id
       ORDER BY r.reservation_date DESC, r.reservation_time DESC
       LIMIT 10`,
      [id, restaurantId]
    ),
    executor.query(
      `SELECT id, order_number, order_date::text AS order_date, status, total_cents
       FROM orders WHERE customer_id = $1 AND restaurant_id = $2
       ORDER BY created_at DESC LIMIT 10`,
      [id, restaurantId]
    ),
    executor.query(
      `SELECT id, kind, channel, status, manual, sent_via, sent_at
       FROM message_drafts WHERE customer_id = $1 AND restaurant_id = $2 AND status <> 'SUPERSEDED'
       ORDER BY created_at DESC LIMIT 5`,
      [id, restaurantId]
    ),
  ]);
  return {
    reservations: reservations.rows.map((r) => ({ id: r.id, date: r.date, time: r.time, partySize: r.party_size, status: r.status, tables: r.tables })),
    orders: orders.rows.map((o) => ({ id: o.id, orderNumber: o.order_number, orderDate: o.order_date, status: o.status, totalCents: o.total_cents })),
    messages: messages.rows.map((m) => ({ id: m.id, kind: m.kind, channel: m.channel, status: m.status, manual: m.manual, sentVia: m.sent_via, sentAt: m.sent_at })),
  };
}

/**
 * Staff edits. Only the fields present change; an empty string clears the note or the name.
 * Returns null when the guest does not belong to this restaurant.
 */
async function updateProfile(id, restaurantId, { isVip, notes, name }, executor = pool) {
  const result = await executor.query(
    `UPDATE customers
     SET is_vip = COALESCE($3::boolean, is_vip),
         notes = CASE WHEN $4::boolean THEN NULLIF($5::text, '') ELSE notes END,
         name = CASE WHEN $6::boolean THEN NULLIF($7::text, '') ELSE name END
     WHERE id = $1 AND restaurant_id = $2
     RETURNING id`,
    [id, restaurantId, isVip ?? null, notes !== undefined, notes ?? null, name !== undefined, name ?? null]
  );
  return result.rows[0] ? result.rows[0].id : null;
}

module.exports = { findOrCreate, findByPhone, findById, listProfiles, findProfile, findHistory, updateProfile };
