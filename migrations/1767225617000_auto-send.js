/* eslint-disable camelcase */

exports.shorthands = undefined;

// Automatic sending (confirmations and reminders handed to a provider such as an n8n workflow) is
// off for every restaurant until someone switches it on for that restaurant, and the sender only
// ever works on restaurants where it is on. This is the safety catch: connecting a provider can
// never message the guests of a demo restaurant, or of any restaurant that has not opted in.
exports.up = (pgm) => {
  pgm.addColumn('restaurants', {
    auto_send_enabled: { type: 'boolean', notNull: true, default: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('restaurants', 'auto_send_enabled');
};
