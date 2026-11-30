/* eslint-disable camelcase */

exports.shorthands = undefined;

// Confirmation / reminder text-message DRAFTS. Nothing here sends anything: there is no SMS
// provider wired in yet (see docs/MESSAGES.md). A draft is the exact text a future sender would
// deliver, stored in a READY state, so the whole flow can be demonstrated and reviewed first.
//
// `send_at` follows the rest of the schema (docs/DATABASE.md): a restaurant-local wall-clock
// timestamp WITHOUT time zone, never a real-world instant. A future sender compares it to "now in
// the restaurant's timezone" the same way openingHoursService.nowInTimezone already does.
exports.up = (pgm) => {
  pgm.addColumns('restaurants', {
    // Language of guest-facing texts: English or Nepali.
    message_language: { type: 'text', notNull: true, default: 'en', check: "message_language IN ('en','ne')" },
    // Tables are often re-arranged during service, so naming one in a text can create a promise
    // the restaurant cannot keep. Off unless the restaurant opts in.
    message_show_table: { type: 'boolean', notNull: true, default: false },
    // How long before the booking the reminder is meant to go out.
    reminder_lead_minutes: {
      type: 'integer',
      notNull: true,
      default: 180,
      check: 'reminder_lead_minutes BETWEEN 15 AND 1440',
    },
  });

  pgm.createTable('message_drafts', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    restaurant_id: { type: 'uuid', notNull: true, references: 'restaurants', onDelete: 'CASCADE' },
    reservation_id: { type: 'uuid', notNull: true, references: 'reservations', onDelete: 'CASCADE' },
    customer_id: { type: 'uuid', notNull: true, references: 'customers', onDelete: 'CASCADE' },
    kind: { type: 'text', notNull: true, check: "kind IN ('CONFIRMATION','REMINDER')" },
    channel: { type: 'text', notNull: true, default: 'SMS', check: "channel IN ('SMS')" },
    to_phone: { type: 'text', notNull: true },
    language: { type: 'text', notNull: true, check: "language IN ('en','ne')" },
    body: { type: 'text', notNull: true },
    send_at: { type: 'timestamp', notNull: true },
    // READY      - drafted, waiting for a sender (the only state anything sets today).
    // SENT/FAILED - reserved for the future sender.
    // SUPERSEDED - replaced because the booking changed, or dropped because it was cancelled.
    status: {
      type: 'text',
      notNull: true,
      default: 'READY',
      check: "status IN ('READY','SENT','FAILED','SUPERSEDED')",
    },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  // At most one READY draft of each kind per reservation. Superseding the old one first (in the
  // same transaction) is what lets a changed booking get a fresh draft. SENT drafts are not
  // covered on purpose: once a text has gone out, a changed booking needs a new one.
  pgm.createIndex('message_drafts', ['reservation_id', 'kind'], {
    name: 'message_drafts_one_ready_per_kind',
    unique: true,
    where: "status = 'READY'",
  });
  pgm.createIndex('message_drafts', ['restaurant_id', 'status', 'send_at']);
  pgm.createTrigger('message_drafts', 'message_drafts_set_updated_at', {
    when: 'BEFORE',
    operation: 'UPDATE',
    level: 'ROW',
    function: 'set_updated_at',
  });
};

exports.down = (pgm) => {
  pgm.dropTable('message_drafts');
  pgm.dropColumns('restaurants', ['message_language', 'message_show_table', 'reminder_lead_minutes']);
};
