/* eslint-disable camelcase */

exports.shorthands = undefined;

// When a message or call was actually handed to a provider and accepted, so the dashboard can say
// "sent at ..." for each guest. Set by the dispatcher (src/services/notificationDispatcher.js); stays
// empty while nothing sends.
exports.up = (pgm) => {
  pgm.addColumn('message_drafts', { sent_at: { type: 'timestamptz' } });
};

exports.down = (pgm) => {
  pgm.dropColumn('message_drafts', 'sent_at');
};
