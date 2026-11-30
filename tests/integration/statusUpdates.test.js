/**
 * Staff moving orders along the kitchen flow and recording what happened to bookings:
 * POST .../orders/:id/status and POST .../reservations/:id/status.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool, withTransaction } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const menuRepository = require('../../src/repositories/menuRepository');
const orderRepository = require('../../src/repositories/orderRepository');
const messageDraftRepository = require('../../src/repositories/messageDraftRepository');

function dayOffset(baseDate, days) {
  const d = new Date(`${baseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// One far-future date per booking so tests never compete for the same evening's tables.
const RUN_BASE_DATE = dayOffset('2038-01-01', Math.floor(Math.random() * 2500));
let dateCounter = 0;
const nextDate = () => dayOffset(RUN_BASE_DATE, dateCounter++);
const uniquePhone = () => `+977${Date.now().toString().slice(-9)}${Math.floor(Math.random() * 90 + 10)}`;

let restaurant;
let momo;
let staffToken;

beforeAll(async () => {
  restaurant = await restaurantRepository.findBySlug('himalayan-bites');
  const items = await menuRepository.listItems(restaurant.id);
  momo = items.find((i) => i.name.startsWith('Chicken Momo'));
  const login = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'owner@himalayanbites.test', password: 'ChangeMe123!' });
  staffToken = login.body.token;
});

afterAll(async () => {
  await pool.end();
});

const base = () => `/api/v1/restaurants/${restaurant.id}`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);

async function newOrder(extra = {}) {
  const res = await staff(request(app).post(`${base()}/orders`))
    .set('Idempotency-Key', crypto.randomUUID())
    .send({ customer: { name: 'Karki', phone: uniquePhone() }, items: [{ menuItemId: momo.id, quantity: 2 }], ...extra });
  expect(res.status).toBe(201);
  return res.body.order;
}
async function newBooking(date = nextDate()) {
  const res = await staff(request(app).post(`${base()}/reservations`))
    .set('Idempotency-Key', crypto.randomUUID())
    .send({ customer: { name: 'Sharma', phone: uniquePhone() }, date, time: '19:00', partySize: 2 });
  expect(res.status).toBe(201);
  return res.body.reservation;
}
const setOrder = (id, status) => staff(request(app).post(`${base()}/orders/${id}/status`)).send({ status });
const setBooking = (id, status) => staff(request(app).post(`${base()}/reservations/${id}/status`)).send({ status });
const setFlow = (flow) => pool.query(`UPDATE restaurants SET order_flow = $1 WHERE id = $2`, [flow, restaurant.id]);
const audit = async (resourceId) =>
  (await pool.query(`SELECT actor_type, action, metadata FROM audit_logs WHERE resource_id = $1 ORDER BY created_at`, [resourceId])).rows;

describe('POST /orders/:id/status (full flow)', () => {
  // The full kitchen flow is kept for restaurants that want every step tracked; new restaurants
  // default to the simple flow, so these tests switch the seed restaurant to FULL.
  beforeAll(() => setFlow('FULL'));
  afterAll(() => setFlow('SIMPLE'));

  test('staff move an order PENDING -> CONFIRMED -> PREPARING -> COMPLETED, and each step is audited', async () => {
    const order = await newOrder();
    expect(order.status).toBe('PENDING');

    for (const status of ['CONFIRMED', 'PREPARING', 'COMPLETED']) {
      const res = await setOrder(order.id, status);
      expect(res.status).toBe(200);
      expect(res.body.order).toMatchObject({ id: order.id, status });
      expect(res.body.order.items.length).toBe(1);
    }

    const rows = await audit(order.id);
    expect(rows.map((r) => r.metadata)).toEqual([
      { from: 'PENDING', to: 'CONFIRMED' },
      { from: 'CONFIRMED', to: 'PREPARING' },
      { from: 'PREPARING', to: 'COMPLETED' },
    ]);
    expect(rows.every((r) => r.actor_type === 'user' && r.action === 'order_status_changed')).toBe(true);
  });

  test('asking for the status it already has succeeds and records nothing (a double tap is harmless)', async () => {
    const order = await newOrder();
    expect((await setOrder(order.id, 'CONFIRMED')).status).toBe(200);
    const again = await setOrder(order.id, 'CONFIRMED');
    expect(again.status).toBe(200);
    expect(again.body.order.status).toBe('CONFIRMED');
    expect(await audit(order.id)).toHaveLength(1);
  });

  test('skipping a step is a 409 and changes nothing', async () => {
    const order = await newOrder();
    const skip = await setOrder(order.id, 'PREPARING');
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('INVALID_ORDER_TRANSITION');
    expect((await setOrder(order.id, 'COMPLETED')).status).toBe(409);
    expect((await staff(request(app).get(`${base()}/orders/${order.id}`))).body.order.status).toBe('PENDING');
  });

  test('a cancelled order cannot be moved along, and a completed one cannot be cancelled', async () => {
    const cancelled = await newOrder();
    await staff(request(app).post(`${base()}/orders/${cancelled.id}/cancel`));
    expect((await setOrder(cancelled.id, 'CONFIRMED')).status).toBe(409);

    const done = await newOrder();
    for (const s of ['CONFIRMED', 'PREPARING', 'COMPLETED']) await setOrder(done.id, s);
    expect((await staff(request(app).post(`${base()}/orders/${done.id}/cancel`))).status).toBe(409);
  });

  test('rejects statuses this endpoint does not handle, and a missing status, with a 400', async () => {
    const order = await newOrder();
    for (const body of [{ status: 'CANCELLED' }, { status: 'PENDING' }, { status: 'DONE' }, {}]) {
      const res = await staff(request(app).post(`${base()}/orders/${order.id}/status`)).send(body);
      expect(res.status).toBe(400);
    }
  });

  test('is staff-only: no token 401, AI session token 403', async () => {
    const order = await newOrder();
    const none = await request(app).post(`${base()}/orders/${order.id}/status`).send({ status: 'CONFIRMED' });
    expect(none.status).toBe(401);

    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app)
      .post(`${base()}/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${session.body.aiToken}`)
      .send({ status: 'CONFIRMED' });
    expect(ai.status).toBe(403);
    expect((await staff(request(app).get(`${base()}/orders/${order.id}`))).body.order.status).toBe('PENDING');
  });

  test('unknown order or restaurant is a 404', async () => {
    expect((await setOrder(crypto.randomUUID(), 'CONFIRMED')).status).toBe(404);
    const other = await staff(request(app).post(`/api/v1/restaurants/${crypto.randomUUID()}/orders/${crypto.randomUUID()}/status`)).send({
      status: 'CONFIRMED',
    });
    expect(other.status).toBe(404);
    expect((await staff(request(app).post(`${base()}/orders/not-a-uuid/status`)).send({ status: 'CONFIRMED' })).status).toBe(400);
  });

  test('the update is conditional: it does nothing if the order is no longer in the status that was read', async () => {
    const order = await newOrder();
    const changed = await withTransaction((client) => orderRepository.updateStatus(order.id, restaurant.id, 'CONFIRMED', client, 'PREPARING'));
    expect(changed).toBeNull();
    const applied = await withTransaction((client) => orderRepository.updateStatus(order.id, restaurant.id, 'CONFIRMED', client, 'PENDING'));
    expect(applied.status).toBe('CONFIRMED');
  });
});

describe('POST /orders/:id/status (simple flow: New -> Done)', () => {
  beforeAll(() => setFlow('SIMPLE'));

  test('the public restaurant info says which flow is in use', async () => {
    const res = await request(app).get(base());
    expect(res.body.restaurant.orderFlow).toBe('SIMPLE');
  });

  test('a new order can be marked completed in one step, and it is audited', async () => {
    const order = await newOrder();
    const res = await setOrder(order.id, 'COMPLETED');
    expect(res.status).toBe(200);
    expect(res.body.order.status).toBe('COMPLETED');
    expect((await audit(order.id))[0].metadata).toEqual({ from: 'PENDING', to: 'COMPLETED' });
  });

  test('the middle steps are not offered', async () => {
    const order = await newOrder();
    for (const status of ['CONFIRMED', 'PREPARING']) {
      const res = await setOrder(order.id, status);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_ORDER_TRANSITION');
      expect(res.body.error.message).toContain('simple order flow');
    }
    expect((await staff(request(app).get(`${base()}/orders/${order.id}`))).body.order.status).toBe('PENDING');
  });

  test('an order already moved on under the full flow can still be finished after switching to simple', async () => {
    const order = await newOrder();
    await setFlow('FULL');
    try {
      expect((await setOrder(order.id, 'CONFIRMED')).status).toBe(200);
      expect((await setOrder(order.id, 'PREPARING')).status).toBe(200);
    } finally {
      await setFlow('SIMPLE');
    }
    const done = await setOrder(order.id, 'COMPLETED');
    expect(done.status).toBe(200);
    expect(done.body.order.status).toBe('COMPLETED');
  });

  test('cancelling still works for a new order, and a finished order cannot be cancelled or reopened', async () => {
    const cancelled = await newOrder();
    expect((await staff(request(app).post(`${base()}/orders/${cancelled.id}/cancel`))).status).toBe(200);
    expect((await setOrder(cancelled.id, 'COMPLETED')).status).toBe(409);

    const done = await newOrder();
    await setOrder(done.id, 'COMPLETED');
    expect((await staff(request(app).post(`${base()}/orders/${done.id}/cancel`))).status).toBe(409);
  });
});

describe('order list shows the linked booking\'s table', () => {
  test('an order linked to a booking carries its table labels, an unlinked one has none', async () => {
    const booking = await newBooking();
    const linked = await newOrder({ reservationId: booking.id });
    const unlinked = await newOrder();

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: restaurant.timezone }).format(new Date());
    const res = await staff(request(app).get(`${base()}/orders`)).query({ date: today });
    const byId = Object.fromEntries(res.body.orders.map((o) => [o.id, o]));
    expect(byId[linked.id].tables).toEqual(booking.tables.map((t) => t.label).sort());
    expect(byId[unlinked.id].tables).toEqual([]);
  });
});

describe('POST /reservations/:id/status', () => {
  test('staff mark a booking completed, it is audited, and its waiting reminder is retired', async () => {
    const booking = await newBooking();
    const before = (await messageDraftRepository.listForReservation(booking.id)).filter((d) => d.status === 'READY');
    expect(before.map((d) => d.kind).sort()).toEqual(['CONFIRMATION', 'REMINDER']);

    const res = await setBooking(booking.id, 'COMPLETED');
    expect(res.status).toBe(200);
    expect(res.body.reservation).toMatchObject({ id: booking.id, status: 'COMPLETED' });
    expect(res.body.reservation.tables.length).toBeGreaterThan(0);

    const after = await messageDraftRepository.listForReservation(booking.id);
    expect(after.filter((d) => d.status === 'READY')).toHaveLength(0);
    const rows = await audit(booking.id);
    expect(rows[0]).toMatchObject({ actor_type: 'user', action: 'reservation_status_changed', metadata: { from: 'CONFIRMED', to: 'COMPLETED' } });
  });

  test('a no-show cannot be recorded before the booking starts, but can after', async () => {
    const booking = await newBooking();
    const early = await setBooking(booking.id, 'NO_SHOW');
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('RESERVATION_NOT_STARTED');
    expect((await staff(request(app).get(`${base()}/reservations/${booking.id}`))).body.reservation.status).toBe('CONFIRMED');

    // Move the booking into the past directly (the API refuses to create past bookings).
    await pool.query(`UPDATE reservations SET reservation_date = '2020-01-01' WHERE id = $1`, [booking.id]);
    const late = await setBooking(booking.id, 'NO_SHOW');
    expect(late.status).toBe(200);
    expect(late.body.reservation.status).toBe('NO_SHOW');
  });

  test('same status is a no-op; a finished or cancelled booking cannot be changed to another status', async () => {
    const booking = await newBooking();
    expect((await setBooking(booking.id, 'CONFIRMED')).status).toBe(200);
    expect(await audit(booking.id)).toHaveLength(0);

    expect((await setBooking(booking.id, 'COMPLETED')).status).toBe(200);
    const flip = await setBooking(booking.id, 'CONFIRMED');
    expect(flip.status).toBe(409);
    expect(flip.body.error.code).toBe('INVALID_RESERVATION_TRANSITION');

    const cancelled = await newBooking();
    await staff(request(app).post(`${base()}/reservations/${cancelled.id}/cancel`));
    expect((await setBooking(cancelled.id, 'COMPLETED')).status).toBe(409);
  });

  test('rejects other statuses with a 400, and is staff-only', async () => {
    const booking = await newBooking();
    for (const body of [{ status: 'CANCELLED' }, { status: 'PENDING' }, {}]) {
      expect((await staff(request(app).post(`${base()}/reservations/${booking.id}/status`)).send(body)).status).toBe(400);
    }
    expect((await request(app).post(`${base()}/reservations/${booking.id}/status`).send({ status: 'COMPLETED' })).status).toBe(401);

    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app)
      .post(`${base()}/reservations/${booking.id}/status`)
      .set('Authorization', `Bearer ${session.body.aiToken}`)
      .send({ status: 'COMPLETED' });
    expect(ai.status).toBe(403);
  });

  test('unknown booking is a 404', async () => {
    expect((await setBooking(crypto.randomUUID(), 'COMPLETED')).status).toBe(404);
  });
});
