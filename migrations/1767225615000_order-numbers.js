/* eslint-disable camelcase */

exports.shorthands = undefined;

// Readable order numbers: #1, #2, #3 ... restarting each day, per restaurant, so staff can say
// "order 12" over the phone instead of "A1B2C3". The number is allocated from a counter row inside
// the same transaction that creates the order (see orderRepository.insert): two orders made at the
// same moment queue on that row and get different numbers, and a failed order gives its number back
// (the counter rolls back with it), so there are no gaps.
//
// `order_date` is the restaurant's local calendar day when the order was made. Existing orders are
// numbered by the time they were made.
exports.up = (pgm) => {
  pgm.createTable('order_counters', {
    restaurant_id: { type: 'uuid', notNull: true, references: 'restaurants', onDelete: 'CASCADE' },
    order_date: { type: 'date', notNull: true },
    last_number: { type: 'integer', notNull: true },
  });
  pgm.addConstraint('order_counters', 'order_counters_pkey', { primaryKey: ['restaurant_id', 'order_date'] });

  pgm.addColumns('orders', {
    order_number: { type: 'integer' },
    order_date: { type: 'date' },
  });

  pgm.sql(`
    WITH numbered AS (
      SELECT o.id,
             (o.created_at AT TIME ZONE r.timezone)::date AS d,
             row_number() OVER (
               PARTITION BY o.restaurant_id, (o.created_at AT TIME ZONE r.timezone)::date
               ORDER BY o.created_at, o.id
             ) AS n
      FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
    )
    UPDATE orders SET order_number = numbered.n, order_date = numbered.d
    FROM numbered WHERE orders.id = numbered.id
  `);
  pgm.sql(`
    INSERT INTO order_counters (restaurant_id, order_date, last_number)
    SELECT restaurant_id, order_date, max(order_number) FROM orders GROUP BY restaurant_id, order_date
  `);

  pgm.alterColumn('orders', 'order_number', { notNull: true });
  pgm.alterColumn('orders', 'order_date', { notNull: true });
  pgm.createIndex('orders', ['restaurant_id', 'order_date', 'order_number'], {
    name: 'orders_restaurant_day_number_unique',
    unique: true,
  });
};

exports.down = (pgm) => {
  pgm.dropIndex('orders', ['restaurant_id', 'order_date', 'order_number'], { name: 'orders_restaurant_day_number_unique' });
  pgm.dropColumns('orders', ['order_number', 'order_date']);
  pgm.dropTable('order_counters');
};
