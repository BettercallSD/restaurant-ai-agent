const { AppError } = require('../errors/AppError');

/**
 * Exactly the state machine documented in docs/AGENT_FLOW.md. Checked here, once, and used by
 * both the dashboard-facing and AI-tool-facing code paths (Phase 7+) so neither can take a
 * shortcut the other doesn't get.
 */
const RESERVATION_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['CANCELLED', 'NO_SHOW', 'COMPLETED'],
  CANCELLED: [],
  COMPLETED: [],
  NO_SHOW: [],
};

const ORDER_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
};

/**
 * SIMPLE flow (small kitchens): an order is New until it is Done. Any order that is still active,
 * including one already moved to CONFIRMED / PREPARING before a restaurant switched flows, can be
 * finished directly. Stepping through the middle statuses is not offered. Cancelling follows the
 * same rules as the full flow. FULL is ORDER_TRANSITIONS above, untouched.
 */
const SIMPLE_FLOW_ACTIVE = ['PENDING', 'CONFIRMED', 'PREPARING'];

function canTransition(transitions, from, to) {
  return (transitions[from] ?? []).includes(to);
}

function canTransitionOrder(from, to, flow) {
  if (flow === 'SIMPLE' && to === 'COMPLETED') return SIMPLE_FLOW_ACTIVE.includes(from);
  if (flow === 'SIMPLE' && (to === 'CONFIRMED' || to === 'PREPARING')) return false;
  return canTransition(ORDER_TRANSITIONS, from, to);
}

/**
 * Cancelling an already-cancelled reservation/order is treated as an idempotent success by the
 * calling service (docs/AI_TOOLS.md), not as a transition at all — callers check for that
 * same-state case themselves before calling this, so this function stays a strict "is X -> Y a
 * real transition" check with no special-casing baked in.
 */
function assertReservationTransition(from, to) {
  if (!canTransition(RESERVATION_TRANSITIONS, from, to)) {
    throw new AppError(
      'INVALID_RESERVATION_TRANSITION',
      `Cannot move a reservation from ${from} to ${to}.`,
      409
    );
  }
}

function assertOrderTransition(from, to, flow = 'FULL') {
  if (!canTransitionOrder(from, to, flow)) {
    const hint = flow === 'SIMPLE' && (to === 'CONFIRMED' || to === 'PREPARING') ? ' This restaurant uses the simple order flow (New, then Done).' : '';
    throw new AppError('INVALID_ORDER_TRANSITION', `Cannot move an order from ${from} to ${to}.${hint}`, 409);
  }
}

module.exports = {
  RESERVATION_TRANSITIONS,
  ORDER_TRANSITIONS,
  assertReservationTransition,
  assertOrderTransition,
};
