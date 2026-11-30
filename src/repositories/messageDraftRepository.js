const { pool } = require('../db/pool');

// send_at is a restaurant-local wall-clock timestamp without time zone (see the migration), so it
// is read back as text instead of letting `pg` turn it into a JS Date with an implicit shift.
const COLUMNS = `id, restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body,
                 send_at::text AS send_at, status, created_at`;

const mapDraft = (row) => ({
  id: row.id,
  restaurantId: row.restaurant_id,
  reservationId: row.reservation_id,
  customerId: row.customer_id,
  kind: row.kind,
  channel: row.channel,
  toPhone: row.to_phone,
  language: row.language,
  body: row.body,
  sendAt: row.send_at,
  status: row.status,
  createdAt: row.created_at,
});

async function insert(draft, executor = pool) {
  const result = await executor.query(
    `INSERT INTO message_drafts
       (restaurant_id, reservation_id, customer_id, kind, to_phone, language, body, send_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamp)
     RETURNING ${COLUMNS}`,
    [
      draft.restaurantId,
      draft.reservationId,
      draft.customerId,
      draft.kind,
      draft.toPhone,
      draft.language,
      draft.body,
      draft.sendAt,
    ]
  );
  return mapDraft(result.rows[0]);
}

/** Retire every draft still waiting to be sent for this reservation. Returns how many changed. */
async function supersedeReady(reservationId, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts SET status = 'SUPERSEDED' WHERE reservation_id = $1 AND status = 'READY'`,
    [reservationId]
  );
  return result.rowCount;
}

async function listForReservation(reservationId, executor = pool) {
  const result = await executor.query(
    `SELECT ${COLUMNS} FROM message_drafts WHERE reservation_id = $1 ORDER BY created_at ASC, kind ASC`,
    [reservationId]
  );
  return result.rows.map(mapDraft);
}

/** Staff outbox view: newest-to-send first within an optional status / send-date filter. */
async function listForRestaurant(restaurantId, { status, date } = {}, executor = pool) {
  const result = await executor.query(
    `SELECT ${COLUMNS}
     FROM message_drafts
     WHERE restaurant_id = $1
       AND ($2::text IS NULL OR status = $2)
       AND ($3::date IS NULL OR send_at::date = $3::date)
     ORDER BY send_at ASC, kind ASC
     LIMIT 500`,
    [restaurantId, status ?? null, date ?? null]
  );
  return result.rows.map(mapDraft);
}

module.exports = { insert, supersedeReady, listForReservation, listForRestaurant };
