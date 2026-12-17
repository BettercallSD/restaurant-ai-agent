const { pool } = require('../db/pool');

// send_at is a restaurant-local wall-clock timestamp without time zone (see the migration), so it
// is read back as text instead of letting `pg` turn it into a JS Date with an implicit shift.
const COLUMNS = `id, restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body,
                 segments, send_at::text AS send_at, status, attempts, provider_ref, last_error, sent_at, acknowledged_at, created_at,
                 manual, sent_via, created_by`;
// The same columns qualified with the alias `m`, for the joined outbox query.
const COLUMNS_M = COLUMNS.split(',')
  .map((c) => c.trim())
  .map((col) => (col.startsWith('send_at::text') ? 'm.send_at::text AS send_at' : `m.${col}`))
  .join(', ');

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
  sentAt: row.sent_at,
  acknowledgedAt: row.acknowledged_at,
  createdAt: row.created_at,
  manual: row.manual,
  sentVia: row.sent_via,
});

async function insert(draft, executor = pool) {
  const result = await executor.query(
    `INSERT INTO message_drafts
       (restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body, segments, send_at, manual, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamp, $11, $12)
     RETURNING ${COLUMNS}`,
    [
      draft.restaurantId,
      draft.reservationId ?? null,
      draft.customerId,
      draft.kind,
      draft.channel ?? 'SMS',
      draft.toPhone,
      draft.language,
      draft.body,
      draft.segments ? JSON.stringify(draft.segments) : null,
      draft.sendAt,
      draft.manual === true,
      draft.createdBy ?? null,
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

/** What the staff outbox shows for each draft: who it is for and which booking it belongs to. */
const mapListed = (row) => ({
  ...mapDraft(row),
  guestName: row.guest_name,
  bookingDate: row.booking_date,
  bookingTime: row.booking_time,
  partySize: row.party_size,
});

const PENDING_STATUSES = ['READY', 'SENDING'];

/**
 * Staff outbox: who each text or call is for and where it stands. `statuses` is an optional list
 * (for example ['READY', 'SENDING'] for "pending"). Pending drafts come first, soonest due first;
 * everything else follows, most recent first, so a long history never hides what is still waiting.
 */
async function listForRestaurant(restaurantId, { statuses, channel, date, manual } = {}, executor = pool) {
  const result = await executor.query(
    `SELECT ${COLUMNS_M}, c.name AS guest_name,
            res.reservation_date AS booking_date, res.reservation_time AS booking_time, res.party_size
     FROM message_drafts m
     JOIN customers c ON c.id = m.customer_id
     LEFT JOIN reservations res ON res.id = m.reservation_id
     WHERE m.restaurant_id = $1
       AND ($6::boolean IS NULL OR m.manual = $6::boolean)
       AND ($2::text[] IS NULL OR m.status = ANY($2::text[]))
       AND ($3::date IS NULL OR m.send_at::date = $3::date)
       AND ($4::text IS NULL OR m.channel = $4)
     ORDER BY (m.status = ANY($5::text[])) DESC,
              CASE WHEN m.status = ANY($5::text[]) THEN m.send_at END ASC,
              m.send_at DESC, m.channel ASC, m.kind ASC
     LIMIT 500`,
    [restaurantId, statuses && statuses.length ? statuses : null, date ?? null, channel ?? null, PENDING_STATUSES, manual ?? null]
  );
  return result.rows.map(mapListed);
}

/**
 * How many drafts are in each status (optionally for one channel), for the outbox tabs, plus how
 * many FAILED ones nobody has looked at yet (`unseenFailed`), which is the number shown on the tab.
 */
/**
 * Close a quick notice that is still waiting. Conditional on READY, so two staff pressing at once
 * (or one pressing twice) change it only once; the caller reads the row back to see what happened.
 * `status` is SENT (with `via`) or SUPERSEDED (discarded).
 */
async function finishManual(id, restaurantId, { status, via }, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts
     SET status = $3, sent_via = $4, sent_at = CASE WHEN $3 = 'SENT' THEN now() ELSE NULL END
     WHERE id = $1 AND restaurant_id = $2 AND manual AND status = 'READY'
     RETURNING ${COLUMNS}`,
    [id, restaurantId, status, via ?? null]
  );
  return result.rows[0] ? mapDraft(result.rows[0]) : null;
}

async function findManualForRestaurant(id, restaurantId, executor = pool) {
  const result = await executor.query(
    `SELECT ${COLUMNS} FROM message_drafts WHERE id = $1 AND restaurant_id = $2 AND manual`,
    [id, restaurantId]
  );
  return result.rows[0] ? mapDraft(result.rows[0]) : null;
}

async function countByStatus(restaurantId, { channel } = {}, executor = pool) {
  const result = await executor.query(
    `SELECT status, count(*)::int AS n,
            count(*) FILTER (WHERE status = 'FAILED' AND acknowledged_at IS NULL)::int AS unseen
     FROM message_drafts
     WHERE restaurant_id = $1 AND ($2::text IS NULL OR channel = $2)
     GROUP BY status`,
    [restaurantId, channel ?? null]
  );
  const counts = { READY: 0, SENDING: 0, SENT: 0, FAILED: 0, SUPERSEDED: 0 };
  let unseenFailed = 0;
  for (const row of result.rows) {
    counts[row.status] = row.n;
    unseenFailed += row.unseen;
  }
  return { counts, unseenFailed };
}

/** Staff have looked at the failed list: mark every failed draft not yet seen as seen. */
async function acknowledgeFailed(restaurantId, { channel } = {}, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts SET acknowledged_at = now()
     WHERE restaurant_id = $1 AND status = 'FAILED' AND acknowledged_at IS NULL
       AND ($2::text IS NULL OR channel = $2)`,
    [restaurantId, channel ?? null]
  );
  return result.rowCount;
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
/**
 * A confirmation or reminder for a booking that has already started is no use to anyone, so it is
 * never sent. When automatic sending is on for a restaurant, such drafts are retired here (shown as
 * Replaced, with the reason) instead of waiting as "Pending" forever. Only restaurants with
 * automatic sending on are touched: for the others, drafts stay as they are.
 */
async function expireStarted({ now }, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts m
     SET status = 'SUPERSEDED', last_error = 'Not sent: the booking had already started'
     FROM reservations res, restaurants r
     WHERE res.id = m.reservation_id AND r.id = m.restaurant_id
       AND m.status = 'READY' AND NOT m.manual AND r.auto_send_enabled
       AND (res.reservation_date + res.reservation_time) <= ($1::timestamptz AT TIME ZONE r.timezone)`,
    [now]
  );
  return result.rowCount;
}

async function claimDue({ channels, now, limit, windowStart, windowEnd, onlyEnabled = false }, executor = pool) {
  const result = await executor.query(
    `UPDATE message_drafts AS d
     SET status = 'SENDING', attempts = d.attempts + 1
     WHERE d.id IN (
       SELECT m.id
       FROM message_drafts m
       JOIN restaurants r ON r.id = m.restaurant_id
       JOIN reservations res ON res.id = m.reservation_id
       WHERE m.status = 'READY'
         AND NOT m.manual
         AND m.channel = ANY($1::text[])
         AND (NOT $6::boolean OR r.auto_send_enabled)
         AND res.status IN ('PENDING', 'CONFIRMED')
         AND (res.reservation_date + res.reservation_time) > ($2::timestamptz AT TIME ZONE r.timezone)
         AND m.send_at <= ($2::timestamptz AT TIME ZONE r.timezone)
         AND (m.channel <> 'VOICE'
              OR (($2::timestamptz AT TIME ZONE r.timezone)::time >= $4::time
                  AND ($2::timestamptz AT TIME ZONE r.timezone)::time < $5::time))
       ORDER BY m.send_at ASC
       LIMIT $3
       FOR UPDATE OF m SKIP LOCKED
     )
     RETURNING ${COLUMNS_D}`,
    [channels, now, limit, windowStart, windowEnd, onlyEnabled]
  );
  return result.rows.map(mapDraft);
}

async function markSent(id, providerRef, executor = pool) {
  await executor.query(
    `UPDATE message_drafts SET status = 'SENT', provider_ref = $2, last_error = NULL, sent_at = now() WHERE id = $1 AND status = 'SENDING'`,
    [id, providerRef ?? null]
  );
}

async function markFailed(id, error, executor = pool) {
  await executor.query(
    `UPDATE message_drafts SET status = 'FAILED', last_error = $2, acknowledged_at = NULL WHERE id = $1 AND status = 'SENDING'`,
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

module.exports = { insert, supersedeReady, listForReservation, listForRestaurant, countByStatus, acknowledgeFailed, claimDue, expireStarted, markSent, markFailed, markRetry, finishManual, findManualForRestaurant };
