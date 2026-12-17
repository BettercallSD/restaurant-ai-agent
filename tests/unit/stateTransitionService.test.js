const {
  assertReservationTransition,
  assertOrderTransition,
} = require('../../src/services/stateTransitionService');

describe('reservation state transitions', () => {
  test('PENDING -> CONFIRMED is allowed', () => {
    expect(() => assertReservationTransition('PENDING', 'CONFIRMED')).not.toThrow();
  });

  test('CONFIRMED -> CANCELLED is allowed', () => {
    expect(() => assertReservationTransition('CONFIRMED', 'CANCELLED')).not.toThrow();
  });

  test('CONFIRMED -> NO_SHOW is allowed', () => {
    expect(() => assertReservationTransition('CONFIRMED', 'NO_SHOW')).not.toThrow();
  });

  test('CANCELLED -> CONFIRMED is rejected (the canonical invalid transition)', () => {
    expect(() => assertReservationTransition('CANCELLED', 'CONFIRMED')).toThrow(
      expect.objectContaining({ code: 'INVALID_RESERVATION_TRANSITION' })
    );
  });

  test('COMPLETED is terminal', () => {
    expect(() => assertReservationTransition('COMPLETED', 'CANCELLED')).toThrow();
    expect(() => assertReservationTransition('COMPLETED', 'CONFIRMED')).toThrow();
  });

  test('NO_SHOW is terminal', () => {
    expect(() => assertReservationTransition('NO_SHOW', 'CONFIRMED')).toThrow();
  });
});

describe('order state transitions', () => {
  test('PENDING -> CONFIRMED -> PREPARING -> COMPLETED is a valid chain', () => {
    expect(() => assertOrderTransition('PENDING', 'CONFIRMED')).not.toThrow();
    expect(() => assertOrderTransition('CONFIRMED', 'PREPARING')).not.toThrow();
    expect(() => assertOrderTransition('PREPARING', 'COMPLETED')).not.toThrow();
  });

  test('PREPARING cannot be cancelled', () => {
    expect(() => assertOrderTransition('PREPARING', 'CANCELLED')).toThrow(
      expect.objectContaining({ code: 'INVALID_ORDER_TRANSITION' })
    );
  });

  test('COMPLETED is terminal', () => {
    expect(() => assertOrderTransition('COMPLETED', 'CANCELLED')).toThrow();
  });
});

describe('order transitions by flow', () => {
  test('the full flow (the default) steps through every status and rejects shortcuts', () => {
    expect(() => assertOrderTransition('PENDING', 'CONFIRMED')).not.toThrow();
    expect(() => assertOrderTransition('CONFIRMED', 'PREPARING', 'FULL')).not.toThrow();
    expect(() => assertOrderTransition('PREPARING', 'COMPLETED', 'FULL')).not.toThrow();
    expect(() => assertOrderTransition('PENDING', 'COMPLETED', 'FULL')).toThrow(
      expect.objectContaining({ code: 'INVALID_ORDER_TRANSITION' })
    );
  });

  test('the simple flow finishes any active order in one step', () => {
    for (const from of ['PENDING', 'CONFIRMED', 'PREPARING']) {
      expect(() => assertOrderTransition(from, 'COMPLETED', 'SIMPLE')).not.toThrow();
    }
  });

  test('the simple flow does not offer the middle statuses, and nothing leaves a finished order', () => {
    for (const to of ['CONFIRMED', 'PREPARING']) {
      expect(() => assertOrderTransition('PENDING', to, 'SIMPLE')).toThrow(/simple order flow/);
    }
    expect(() => assertOrderTransition('COMPLETED', 'COMPLETED', 'SIMPLE')).toThrow();
    expect(() => assertOrderTransition('CANCELLED', 'COMPLETED', 'SIMPLE')).toThrow();
  });

  test('cancelling follows the same rule in both flows', () => {
    for (const flow of ['FULL', 'SIMPLE']) {
      expect(() => assertOrderTransition('PENDING', 'CANCELLED', flow)).not.toThrow();
      expect(() => assertOrderTransition('PREPARING', 'CANCELLED', flow)).toThrow();
    }
  });
});
