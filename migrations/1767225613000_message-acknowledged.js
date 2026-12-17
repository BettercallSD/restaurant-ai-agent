/* eslint-disable camelcase */

exports.shorthands = undefined;

// When staff opened the Failed list and so saw a failed text. The red number on the dashboard's
// Messages tab counts failed texts with no acknowledged_at, so it clears when someone looks and
// comes back when a new text fails. It is shared by everyone using that restaurant's dashboard.
exports.up = (pgm) => {
  pgm.addColumn('message_drafts', { acknowledged_at: { type: 'timestamptz' } });
};

exports.down = (pgm) => {
  pgm.dropColumn('message_drafts', 'acknowledged_at');
};
