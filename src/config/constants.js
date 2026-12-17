// Shared business constants that aren't admin-configurable per restaurant (those — opening hours,
// allow_table_combination — live on the `restaurants` row itself; see docs/DATABASE.md).
module.exports = {
  DEFAULT_RESERVATION_DURATION_MINUTES: 90,
  ALTERNATIVE_TIME_SEARCH_INTERVAL_MINUTES: 30,
  MAX_COMBINED_TABLES: 3,
  // Automated calls only go out inside this restaurant-local window (not at night). A call that
  // would be due outside it waits for the next window start.
  CALL_WINDOW_START: '08:00:00',
  CALL_WINDOW_END: '20:00:00',
  // A call that failed in a way the provider says is safe to retry is tried again after this long,
  // up to the maximum number of attempts.
  CALL_RETRY_DELAY_MINUTES: 10,
  MAX_NOTIFICATION_ATTEMPTS: 3,
};
