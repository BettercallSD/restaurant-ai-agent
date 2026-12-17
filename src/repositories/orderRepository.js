const { pool } = require('../db/pool');

const ORDER_COLUMNS = 'id, restaurant_id, customer_id, reservation_id, status, subtotal_cents, total_cents, idempotency_key, order_number, order_date::text AS order_date';

const mapOrder = (row) => ({
  id: row.id,
  orderNumber: row.order_number,
  orderDate: row.order_date,
  restaurantId: row.restaurant_id,
  customerId: row.customer_id,
  reservationId: row.reservation_id,
  status: row.status,
  subtotalCents: row.subtotal_cents,
  totalCents: row.total_cents,
  idempotencyKey: row.idempotency_key,
});

const mapOrderItem = (row) => ({
  id: row.id,
  orderId: row.order_id,
  menuItemId: row.menu_item_id,
  quantity: row.quantity,
  unitPriceCents: row.unit_price_cents,
  lineTotalCents: row.line_total_cents,
});

async function insert(
  { restaurantId, customerId, reservationId, subtotalCents, totalCents, idempotencyKey, status },
  client
) {
  // Take the next number for the restaurant's local day. The counter row is locked until this
  // transaction ends, so concurrent orders queue here and never share a number.
  const counter = await client.query(
    `INSERT INTO order_counters (restaurant_id, order_date, last_number)
     VALUES ($1, (now() AT TIME ZONE (SELECT timezone FROM restaurants WHERE id = $1))::date, 1)
     ON CONFLICT (restaurant_id, order_date)
     DO UPDATE SET last_number = order_counters.last_number + 1
     RETURNING order_date::text AS order_date, last_number`,
    [restaurantId]
  );
  const { order_date: orderDate, last_number: orderNumber } = counter.rows[0];
  const result = await client.query(
    `INSERT INTO orders (restaurant_id, customer_id, reservation_id, status, subtotal_cents, total_cents, idempotency_key, order_number, order_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date)
     RETURNING ${ORDER_COLUMNS}`,
    [restaurantId, customerId, reservationId ?? null, status, subtotalCents, totalCents, idempotencyKey ?? null, orderNumber, orderDate]
  );
  return mapOrder(result.rows[0]);
}

/**
 * `unitPriceCents`/`lineTotalCents` must already be computed by the service from the database's
 * own `menu_items.price_cents` before calling this — this repository has no opinion on pricing,
 * it just persists whatever numbers it's given. See docs/DECISIONS.md on price snapshotting.
 */
async function insertItems(orderId, items, client) {
  for (const item of items) {
    await client.query(
      `INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_cents, line_total_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, item.menuItemId, item.quantity, item.unitPriceCents, item.lineTotalCents]
    );
  }
}

async function clearItems(orderId, client) {
  await client.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
}

async function findItemsByOrderId(orderId, executor = pool) {
  const result = await executor.query(
    `SELECT id, order_id, menu_item_id, quantity, unit_price_cents, line_total_cents
     FROM order_items
     WHERE order_id = $1`,
    [orderId]
  );
  return result.rows.map(mapOrderItem);
}

async function findByIdempotencyKey(restaurantId, idempotencyKey, executor = pool) {
  if (!idempotencyKey) return null;
  const result = await executor.query(
    `SELECT ${ORDER_COLUMNS}
     FROM orders
     WHERE restaurant_id = $1 AND idempotency_key = $2`,
    [restaurantId, idempotencyKey]
  );
  return result.rows[0] ? mapOrder(result.rows[0]) : null;
}

async function findByIdForRestaurant(id, restaurantId, executor = pool) {
  const result = await executor.query(
    `SELECT ${ORDER_COLUMNS}
     FROM orders
     WHERE id = $1 AND restaurant_id = $2`,
    [id, restaurantId]
  );
  return result.rows[0] ? mapOrder(result.rows[0]) : null;
}

/**
 * `expectedStatus` (optional) makes the change conditional: it only applies if the order is still
 * in that status, so two staff members acting on the same order at once cannot overwrite each
 * other. Returns null when nothing matched.
 */
async function updateStatus(id, restaurantId, status, client, expectedStatus = null) {
  const result = await client.query(
    `UPDATE orders
     SET status = $3
     WHERE id = $1 AND restaurant_id = $2 AND ($4::text IS NULL OR status = $4)
     RETURNING ${ORDER_COLUMNS}`,
    [id, restaurantId, status, expectedStatus]
  );
  return result.rows[0] ? mapOrder(result.rows[0]) : null;
}

async function updateTotals(id, restaurantId, { subtotalCents, totalCents }, client) {
  const result = await client.query(
    `UPDATE orders
     SET subtotal_cents = $3, total_cents = $4
     WHERE id = $1 AND restaurant_id = $2
     RETURNING ${ORDER_COLUMNS}`,
    [id, restaurantId, subtotalCents, totalCents]
  );
  return result.rows[0] ? mapOrder(result.rows[0]) : null;
}

/**
 * Dashboard list, newest first. `date` is matched against the order's creation day in the
 * restaurant's own timezone, so "today's orders" means the restaurant's today, not UTC's.
 */
async function listForDashboard(restaurantId, timezone, { date } = {}, executor = pool) {
  const orders = await executor.query(
    `SELECT o.id, o.order_number, o.order_date::text AS order_date, o.reservation_id, o.status, o.subtotal_cents, o.total_cents, o.created_at,
            c.name AS customer_name, c.phone AS customer_phone,
            COALESCE(
              (SELECT array_agg(t.label ORDER BY t.label)
               FROM reservation_tables rt JOIN tables t ON t.id = rt.table_id
               WHERE rt.reservation_id = o.reservation_id),
              '{}'
            ) AS table_labels
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     WHERE o.restaurant_id = $1
       AND ($2::date IS NULL OR (o.created_at AT TIME ZONE $3)::date = $2::date)
     ORDER BY o.created_at DESC
     LIMIT 500`,
    [restaurantId, date ?? null, timezone]
  );
  if (orders.rows.length === 0) return [];

  const items = await executor.query(
    `SELECT oi.order_id, oi.menu_item_id, mi.name, oi.quantity, oi.unit_price_cents, oi.line_total_cents
     FROM order_items oi
     JOIN menu_items mi ON mi.id = oi.menu_item_id
     WHERE oi.order_id = ANY($1::uuid[])`,
    [orders.rows.map((row) => row.id)]
  );
  const itemsByOrder = new Map();
  for (const row of items.rows) {
    if (!itemsByOrder.has(row.order_id)) itemsByOrder.set(row.order_id, []);
    itemsByOrder.get(row.order_id).push({
      menuItemId: row.menu_item_id,
      name: row.name,
      quantity: row.quantity,
      unitPriceCents: row.unit_price_cents,
      lineTotalCents: row.line_total_cents,
    });
  }

  return orders.rows.map((row) => ({
    id: row.id,
    orderNumber: row.order_number,
    orderDate: row.order_date,
    reservationId: row.reservation_id,
    status: row.status,
    subtotalCents: row.subtotal_cents,
    totalCents: row.total_cents,
    createdAt: row.created_at,
    customer: { name: row.customer_name, phone: row.customer_phone },
    tables: row.table_labels,
    items: itemsByOrder.get(row.id) ?? [],
  }));
}

module.exports = {
  listForDashboard,
  insert,
  insertItems,
  clearItems,
  findItemsByOrderId,
  findByIdempotencyKey,
  findByIdForRestaurant,
  updateStatus,
  updateTotals,
};
