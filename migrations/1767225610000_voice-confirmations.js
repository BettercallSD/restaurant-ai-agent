/* eslint-disable camelcase */

exports.shorthands = undefined;

// Automated confirmation CALLS for table bookings, using the same outbox as the text drafts
// (message_drafts). Nothing places a call yet: no phone provider is connected (docs/MESSAGES.md).
//
//   - channel: 'VOICE' next to 'SMS'. For a call, `body` is the script as text and `segments` is the
//     same script as ordered clips (see src/services/nepaliSpeech.js).
//   - status: 'SENDING' is a claimed draft whose call is being placed. It exists so that a draft is
//     handed to a provider at most once: if a worker dies mid-call the draft stays SENDING instead
//     of being retried, so a guest is never called twice by mistake.
//   - attempts / provider_ref / last_error: set by the dispatcher (src/services/notificationDispatcher.js).
//   - restaurants.confirmation_call_enabled: off by default; a restaurant opts in.
exports.up = (pgm) => {
  pgm.addColumn('restaurants', {
    confirmation_call_enabled: { type: 'boolean', notNull: true, default: false },
  });

  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_channel_check');
  pgm.sql("ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_channel_check CHECK (channel IN ('SMS','VOICE'))");
  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_status_check');
  pgm.sql(
    "ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_status_check CHECK (status IN ('READY','SENDING','SENT','FAILED','SUPERSEDED'))"
  );

  pgm.addColumns('message_drafts', {
    segments: { type: 'jsonb' },
    attempts: { type: 'integer', notNull: true, default: 0 },
    provider_ref: { type: 'text' },
    last_error: { type: 'text' },
  });

  // One waiting draft per kind AND channel: a booking may now have both a text and a call.
  pgm.dropIndex('message_drafts', ['reservation_id', 'kind'], { name: 'message_drafts_one_ready_per_kind' });
  pgm.createIndex('message_drafts', ['reservation_id', 'kind', 'channel'], {
    name: 'message_drafts_one_ready_per_kind',
    unique: true,
    where: "status = 'READY'",
  });
};

exports.down = (pgm) => {
  pgm.sql("DELETE FROM message_drafts WHERE channel = 'VOICE' OR status = 'SENDING'");
  pgm.dropIndex('message_drafts', ['reservation_id', 'kind', 'channel'], { name: 'message_drafts_one_ready_per_kind' });
  pgm.createIndex('message_drafts', ['reservation_id', 'kind'], {
    name: 'message_drafts_one_ready_per_kind',
    unique: true,
    where: "status = 'READY'",
  });
  pgm.dropColumns('message_drafts', ['segments', 'attempts', 'provider_ref', 'last_error']);
  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_status_check');
  pgm.sql("ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_status_check CHECK (status IN ('READY','SENT','FAILED','SUPERSEDED'))");
  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_channel_check');
  pgm.sql("ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_channel_check CHECK (channel IN ('SMS'))");
  pgm.dropColumn('restaurants', 'confirmation_call_enabled');
};
