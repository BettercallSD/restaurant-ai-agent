const { withTransaction } = require('../db/pool');
const reservationRepository = require('../repositories/reservationRepository');
const customerRepository = require('../repositories/customerRepository');
const tableRepository = require('../repositories/tableRepository');
const tableAllocationService = require('./tableAllocationService');
const messageDraftService = require('./messageDraftService');
const openingHoursService = require('./openingHoursService');
const auditLogRepository = require('../repositories/auditLogRepository');
const { assertReservationTransition } = require('./stateTransitionService');
const { conflict, notFound, validationError } = require('../errors/AppError');
const { toTimestampString, addMinutes } = require('../utils/dateTime');
const { isUniqueViolation } = require('../utils/pgErrors');
const { DEFAULT_RESERVATION_DURATION_MINUTES } = require('../config/constants');

const formatReservation = (reservation, tables) => ({
  id: reservation.id,
  status: reservation.status,
  date: reservation.date,
  time: reservation.time,
  partySize: reservation.partySize,
  specialRequests: reservation.specialRequests,
  tables: tables?.map((t) => ({ id: t.id, label: t.label, capacity: t.capacity })),
});

/**
 * Same unavailable-with-alternatives shape used by both create and modify (docs/AI_TOOLS.md).
 * Computed with the advisory (non-locking) check — see tableAllocationService — since nothing is
 * being committed here, just a best-effort "here's what else might work" list.
 */
async function buildAlternatives(restaurant, { date, partySize, durationMinutes, excludeReservationId }) {
  const candidateTimes = openingHoursService.listCandidateTimes(restaurant, date, { reservationDurationMinutes: durationMinutes });
  const available = [];
  for (const time of candidateTimes) {
    const startAt = toTimestampString(date, time);
    const { date: endDate, time: endTime } = addMinutes(date, time, durationMinutes);
    const endAt = toTimestampString(endDate, endTime);
    // eslint-disable-next-line no-await-in-loop -- candidate list is small (opening hours / 30min)
    const allocation = await tableAllocationService.checkAvailability(restaurant, {
      partySize,
      startAt,
      endAt,
      excludeReservationId,
    });
    if (allocation) available.push(time);
  }
  return available;
}

function unavailableError(alternatives) {
  return conflict(
    'RESERVATION_UNAVAILABLE',
    'No table is available at the requested time.',
    { alternatives }
  );
}

async function formatByIdWithTables(reservation) {
  const tableIds = await reservationRepository.findTableIdsForReservation(reservation.id);
  const tables = await tableRepository.findByIds(tableIds);
  return formatReservation(reservation, tables);
}

function assertIdempotencyBodyMatches(existing, { date, time, partySize }) {
  if (existing.date !== date || existing.time.slice(0, 5) !== time || existing.partySize !== partySize) {
    throw conflict(
      'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY',
      'This idempotency key was already used for a different reservation request.'
    );
  }
}

async function createReservation(restaurant, { customerPhone, customerName, date, time, partySize, specialRequests, idempotencyKey }) {
  const existing = await reservationRepository.findByIdempotencyKey(restaurant.id, idempotencyKey);
  if (existing) {
    assertIdempotencyBodyMatches(existing, { date, time, partySize });
    return formatByIdWithTables(existing);
  }

  openingHoursService.assertReservationDateTimeIsBookable(restaurant, date, time);

  const customer = await customerRepository.findOrCreate(restaurant.id, customerPhone, customerName);
  const durationMinutes = DEFAULT_RESERVATION_DURATION_MINUTES;
  const startAt = toTimestampString(date, time);
  const { date: endDate, time: endTime } = addMinutes(date, time, durationMinutes);
  const endAt = toTimestampString(endDate, endTime);

  let result;
  try {
    result = await withTransaction(async (client) => {
      const allocation = await tableAllocationService.allocateWithLock(client, {
        restaurant,
        partySize,
        startAt,
        endAt,
      });
      if (!allocation) return null;

      const created = await reservationRepository.insert(
        {
          restaurantId: restaurant.id,
          customerId: customer.id,
          partySize,
          date,
          time,
          durationMinutes,
          specialRequests,
          idempotencyKey,
          status: 'CONFIRMED',
        },
        client
      );
      await reservationRepository.insertTables(created.id, allocation.map((t) => t.id), client);
      await messageDraftService.replaceForReservation(client, {
        restaurant,
        customer,
        reservation: created,
        tableLabels: allocation.map((t) => t.label),
        updated: false,
      });
      return { reservation: created, tables: allocation };
    });
  } catch (err) {
    // Two concurrent requests with the SAME idempotency key both pass the findByIdempotencyKey
    // check above before either has committed (classic check-then-act race), so both reach this
    // INSERT. The unique constraint correctly lets only one through — this is the losing request
    // recovering gracefully instead of surfacing a raw constraint-violation error. See
    // docs/DECISIONS.md.
    if (isUniqueViolation(err, 'reservations_restaurant_idempotency_unique')) {
      const winner = await reservationRepository.findByIdempotencyKey(restaurant.id, idempotencyKey);
      assertIdempotencyBodyMatches(winner, { date, time, partySize });
      return formatByIdWithTables(winner);
    }
    throw err;
  }

  if (!result) {
    const alternatives = await buildAlternatives(restaurant, { date, partySize, durationMinutes });
    throw unavailableError(alternatives);
  }

  return formatReservation(result.reservation, result.tables);
}

async function getReservation(restaurant, { reservationId, customerPhone }) {
  const reservation = reservationId
    ? await reservationRepository.findByIdForRestaurant(reservationId, restaurant.id)
    : await reservationRepository.findMostRecentActiveByPhone(restaurant.id, customerPhone);
  if (!reservation) throw notFound('Reservation');

  // When the caller supplies BOTH a reservationId and a customerPhone (the AI tool always has the
  // caller's phone from the call itself — docs/AI_TOOLS.md), verify the reservation actually
  // belongs to that phone number. Without this, an unguessable-but-known reservation id would be
  // enough on its own to read someone else's booking; a staff/dashboard lookup (reservationId only,
  // no customerPhone) is unaffected, since staff legitimately have broader access within their own
  // restaurant. A mismatch is 404, not 403 (docs/ERROR_HANDLING.md's IDOR note).
  if (reservationId && customerPhone) {
    const customer = await customerRepository.findById(reservation.customerId);
    if (!customer || customer.phone !== customerPhone) {
      throw notFound('Reservation');
    }
  }

  return formatByIdWithTables(reservation);
}

async function modifyReservation(restaurant, reservationId, { partySize, date, time }) {
  const existing = await reservationRepository.findByIdForRestaurant(reservationId, restaurant.id);
  if (!existing) throw notFound('Reservation');
  if (!['PENDING', 'CONFIRMED'].includes(existing.status)) {
    throw conflict(
      'INVALID_RESERVATION_TRANSITION',
      `Cannot modify a reservation that is already ${existing.status}.`
    );
  }

  const newPartySize = partySize ?? existing.partySize;
  const newDate = date ?? existing.date;
  const newTime = time ?? existing.time.slice(0, 5);
  if (!Number.isInteger(newPartySize) || newPartySize <= 0) {
    throw validationError('Party size must be a positive integer.');
  }
  openingHoursService.assertReservationDateTimeIsBookable(restaurant, newDate, newTime);

  const durationMinutes = existing.durationMinutes;
  const startAt = toTimestampString(newDate, newTime);
  const { date: endDate, time: endTime } = addMinutes(newDate, newTime, durationMinutes);
  const endAt = toTimestampString(endDate, endTime);

  const customer = await customerRepository.findById(existing.customerId);

  const result = await withTransaction(async (client) => {
    const allocation = await tableAllocationService.allocateWithLock(client, {
      restaurant,
      partySize: newPartySize,
      startAt,
      endAt,
      excludeReservationId: existing.id,
    });
    if (!allocation) return null;

    await reservationRepository.clearTables(existing.id, client);
    await reservationRepository.insertTables(existing.id, allocation.map((t) => t.id), client);
    const updated = await reservationRepository.updateSchedule(
      existing.id,
      restaurant.id,
      { partySize: newPartySize, date: newDate, time: newTime, durationMinutes },
      client
    );
    await messageDraftService.replaceForReservation(client, {
      restaurant,
      customer,
      reservation: updated,
      tableLabels: allocation.map((t) => t.label),
      updated: true,
    });
    return { reservation: updated, tables: allocation };
  });

  if (!result) {
    const alternatives = await buildAlternatives(restaurant, {
      date: newDate,
      partySize: newPartySize,
      durationMinutes,
      excludeReservationId: existing.id,
    });
    throw unavailableError(alternatives);
  }

  return formatReservation(result.reservation, result.tables);
}

async function cancelReservation(restaurant, reservationId) {
  const existing = await reservationRepository.findByIdForRestaurant(reservationId, restaurant.id);
  if (!existing) throw notFound('Reservation');

  // Idempotent: cancelling an already-cancelled reservation succeeds without erroring
  // (docs/AI_TOOLS.md) rather than treating CANCELLED -> CANCELLED as an invalid transition.
  if (existing.status === 'CANCELLED') {
    return formatReservation(existing);
  }

  assertReservationTransition(existing.status, 'CANCELLED');
  const updated = await withTransaction(async (client) => {
    const cancelled = await reservationRepository.updateStatus(existing.id, restaurant.id, 'CANCELLED', client);
    await messageDraftService.dropForReservation(client, existing.id);
    return cancelled;
  });
  return formatReservation(updated);
}

/**
 * Staff marking what happened to a booking: CONFIRMED (a PENDING one), COMPLETED (guests came) or
 * NO_SHOW (they did not; only once the booking's start time has passed). Cancelling has its own
 * endpoint. Same-status requests succeed without doing anything, and the update is conditional on
 * the status just read (see orderService.updateOrderStatus). Once a booking is COMPLETED or
 * NO_SHOW its waiting reminder text is retired.
 */
async function updateReservationStatus(restaurant, reservationId, status, actor) {
  const existing = await reservationRepository.findByIdForRestaurant(reservationId, restaurant.id);
  if (!existing) throw notFound('Reservation');
  if (existing.status === status) return formatByIdWithTables(existing);

  assertReservationTransition(existing.status, status);
  if (status === 'NO_SHOW' && !openingHoursService.isInPast(restaurant, existing.date, existing.time)) {
    throw conflict('RESERVATION_NOT_STARTED', 'A booking can only be marked no-show after its start time.');
  }

  const updated = await withTransaction(async (client) => {
    const row = await reservationRepository.updateStatus(existing.id, restaurant.id, status, client, existing.status);
    if (!row) return null;
    if (status === 'COMPLETED' || status === 'NO_SHOW') {
      await messageDraftService.dropForReservation(client, existing.id);
    }
    await auditLogRepository.record(
      {
        restaurantId: restaurant.id,
        actorType: 'user',
        actorId: actor.userId,
        action: 'reservation_status_changed',
        resourceType: 'reservation',
        resourceId: existing.id,
        metadata: { from: existing.status, to: status },
      },
      client
    );
    return row;
  });
  if (!updated) {
    throw conflict('RESERVATION_STATUS_CHANGED', 'This booking was just changed by someone else. Refresh and try again.');
  }
  return formatByIdWithTables(updated);
}

module.exports = {
  createReservation,
  getReservation,
  modifyReservation,
  cancelReservation,
  updateReservationStatus,
  buildAlternatives,
};
