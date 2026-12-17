/* eslint-disable camelcase */

exports.shorthands = undefined;

// Staff-side guest profile: a VIP flag and a private note ("allergic to peanuts", "prefers the
// window table"). Staff only: the AI tool layer never reads or writes these, and no endpoint an AI
// session can reach returns them.
exports.up = (pgm) => {
  pgm.addColumns('customers', {
    is_vip: { type: 'boolean', notNull: true, default: false },
    notes: { type: 'text', check: 'char_length(notes) <= 500' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('customers', ['is_vip', 'notes']);
};
