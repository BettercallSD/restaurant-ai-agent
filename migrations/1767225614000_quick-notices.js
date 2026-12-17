/* eslint-disable camelcase */

exports.shorthands = undefined;

// "Quick notify": a message staff write on the spot ("your order is on its way, about 40 minutes")
// and send by hand from the restaurant's own phone (SMS, WhatsApp or a call). It uses the same
// outbox as the automatic texts, so the Messages tab shows everyone who was contacted.
//
//   - reservation_id becomes optional: a delivery notice belongs to no booking.
//   - kind: DISPATCHED and DELAYED join CONFIRMATION and REMINDER.
//   - manual: true for these. The automatic sender must never pick one up (it also joins on
//     reservations, which a manual notice does not have, so this is a second guard).
//   - sent_via: how staff handed it off. We record the tap, not delivery: nothing tells us whether
//     the staff member actually pressed Send in the other app.
//   - created_by: the staff user who wrote it.
exports.up = (pgm) => {
  pgm.alterColumn('message_drafts', 'reservation_id', { notNull: false });

  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_kind_check');
  pgm.sql(
    "ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_kind_check CHECK (kind IN ('CONFIRMATION','REMINDER','DISPATCHED','DELAYED'))"
  );

  pgm.addColumns('message_drafts', {
    manual: { type: 'boolean', notNull: true, default: false },
    sent_via: { type: 'text', check: "sent_via IN ('SMS','WHATSAPP','CALL','OTHER')" },
    created_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
  });

  // Every automatic draft belongs to a booking; only a manual one may go without.
  pgm.addConstraint('message_drafts', 'message_drafts_booking_or_manual', {
    check: 'reservation_id IS NOT NULL OR manual',
  });
};

exports.down = (pgm) => {
  pgm.dropConstraint('message_drafts', 'message_drafts_booking_or_manual');
  pgm.sql('DELETE FROM message_drafts WHERE manual');
  pgm.dropColumns('message_drafts', ['manual', 'sent_via', 'created_by']);
  pgm.sql('ALTER TABLE message_drafts DROP CONSTRAINT message_drafts_kind_check');
  pgm.sql("ALTER TABLE message_drafts ADD CONSTRAINT message_drafts_kind_check CHECK (kind IN ('CONFIRMATION','REMINDER'))");
  pgm.alterColumn('message_drafts', 'reservation_id', { notNull: true });
};
