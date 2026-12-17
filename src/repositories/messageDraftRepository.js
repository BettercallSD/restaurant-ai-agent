const { pool } = require('../db/pool');

// send_at is a restaurant-local wall-clock timestamp without time zone (see the migration), so it
// is read back as text instead of letting `pg` turn it into a JS Date with an implicit shift.
const COLUMNS = `id, restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body,
                 segments, send_at::text AS send_at, status, attempts, provider_ref, last_error, created_at`;
// The same columns qualified with the alias `d`, for UPDATE ... RETURNING.
const COLUMNS_D = COLUMNS.split(',')
  .map((c) => c.trim())
  .map((col) => (col.startsWith('send_at::text') ? 'd.send_at::text AS send_at' : `d.${col}`))
  .join(', ');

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
  segments: row.segments ?? null,
  sendAt: row.send_at,
  status: row.status,
  attempts: row.attempts,
  providerRef: row.provider_ref,
  lastError: row.last_error,
  createdAt: row.created_at,
});

async function insert(draft, executor = pool) {
  const result = await executor.query(
    `INSERT INTO message_drafts
       (restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body, segments, send_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamp)
     RETURNING ${COLUMNS}`,
    [
      draft.restaurantId,
      draft.reservationId,
      draft.customerId,
      draft.kind,
      draft.channel ?? 'SMS',
      draft.toPhone,
      draft.language,
      draft.body,
      draft.segments ? JSON.stringify(draft.segments) : null,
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
    `SELECT ${COLUMNS} FROM message_drafts WHERE reservation_id = $1 ORDER BY created_at ASC, channel ASC, kind ASC`,
    [reservationId]
  );
  return result.rows.map(mapDraft);
}

/** Staff outbox view: soonest first within optional status / channel / send-date filters. */
async function listForRestaurant(restaurantId, { status, channel, date } = {}, executor = pool) {
  const result = await executor.query(
    `SELECT ${COLUMNS}
     FROM message_drafts
     WHERE restaurant_id = $1
       AND ($2::text IS NULL OR status = $2)
       AND ($3::date IS NULL OR send_at::date = $3::date)
       AND ($4::text IS NULL OR channel = $4)
     ORDER BY send_at ASC, channel ASC, kind ASC
     LIMIT 500`,
    [restaurantId, status ?? null, date ?? null, channel ?? null]
  );
  return result.rows.map(mapDraft);
}

/**
 * Atomically hand out due drafts to ONE worker: READY -> SENDING, attempts + 1. `FOR UPDATE SKIP
 * LOCKED` means two workers running at once never receive the same draft, and the status change is
 * what makes the hand-off at-most-once (a draft that stays SENDING is never handed out again).
 *
 * "Due" is judged in each restaurant's own time zone (send_at is a local wall-clock time), `now` is
 * a real instant. A booking that is no longer active is skipped, and VOICE drafts are only handed
 * out inside the calling window.
 */
async function claimDue({ channels, now, limit, windowStart, windowEnd }, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts AS d
     SET status = 'SENDING', attempts = d.attempts + 1
     WHERE d.id IN (
       SELECT m.id
       FROM message_drafts m
       JOIN restaurants r ON r.id = m.restaurant_id
       JOIN reservations res ON res.id = m.reservation_id
       WHERE m.status = 'READY'
         AND m.channel = ANY($1::text[])
         AND res.status IN ('PENDING', 'CONFIRMED')
         AND m.send_at <= ($2::timestamptz AT TIME ZONE r.timezone)
         AND (m.channel <> 'VOICE'
              OR (($2::timestamptz AT TIME ZONE r.timezone)::time >= $4::time
                  AND ($2::timestamptz AT TIME ZONE r.timezone)::time < $5::time))
       ORDER BY m.send_at ASC
       LIMIT $3
       FOR UPDATE OF m SKIP LOCKED
     )
     RETURNING ${COLUMNS_D}`,
    [channels, now, limit, windowStart, windowEnd]
  );
  return result.rows.map(mapDraft);
}

async function markSent(id, providerRef, executor = pool) {
  await executor.query(
    `UPDATE message_drafts SET status = 'SENT', provider_ref = $2, last_error = NULL WHERE id = $1 AND status = 'SENDING'`,
    [id, providerRef ?? null]
  );
}

async function markFailed(id, error, executor = pool) {
  await executor.query(
    `UPDATE message_drafts SET status = 'FAILED', last_error = $2 WHERE id = $1 AND status = 'SENDING'`,
    [id, String(error ?? 'unknown error').slice(0, 500)]
  );
}

/** Put a claimed draft back to READY, due again after `delayMinutes` (restaurant-local clock). */
async function markRetry(id, { now, delayMinutes, error }, executor = pool) {
  await executor.query(
    `UPDATE message_drafts AS d
     SET status = 'READY',
         last_error = $3,
         send_at = ($2::timestamptz AT TIME ZONE r.timezone) + make_interval(mins => $4::int)
     FROM restaurants r
     WHERE d.id = $1 AND r.id = d.restaurant_id AND d.status = 'SENDING'`,
    [id, now, String(error ?? 'unknown error').slice(0, 500), delayMinutes]
  );
}

module.exports = { insert, supersedeReady, listForReservation, listForRestaurant, claimDue, markSent, markFailed, markRetry };
