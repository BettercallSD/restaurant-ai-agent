/* eslint-disable camelcase */

exports.shorthands = undefined;

// How a restaurant moves orders along (docs/DECISIONS.md):
//   SIMPLE - New -> Done. For small kitchens where nobody taps "accepted" / "cooking".
//   FULL   - New -> Accepted -> Cooking -> Completed. For restaurants with a separate kitchen
//            that wants every step tracked.
// The stored order statuses are the same in both; the flow only decides which changes are allowed.
exports.up = (pgm) => {
  pgm.addColumn('restaurants', {
    order_flow: { type: 'text', notNull: true, default: 'SIMPLE', check: "order_flow IN ('SIMPLE','FULL')" },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('restaurants', 'order_flow');
};
