/**
 * The Insights tab's numbers against a real database. Each test builds its own empty restaurant
 * so every count is exact, and checks the service directly; the HTTP route is checked separately.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const insightsService = require('../../src/services/insightsService');
const { nowInTimezone } = require('../../src/services/openingHoursService');

const created = [];
const tag = crypto.randomBytes(3).toString('hex');

async function newRestaurant(timezone = 'Asia/Kathmandu') {
  const r = await pool.query(`INSERT INTO restaurants (name, slug, timezone) VALUES ($1, $2, $3) RETURNING id, timezone`, [
    `Insights ${tag}`,
    `insights-${tag}-${created.length}-${Date.now()}`,
    timezone,
  ]);
  created.push(r.rows[0].id);
  return r.rows[0];
}
const customer = async (restaurantId, n) =>
  (await pool.query(`INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, $2, $3) RETURNING id`, [restaurantId, `+9779${n}${Date.now()}`.slice(0, 15), `G${n}`])).rows[0].id;
const day = (restaurant, offset) => {
  const d = new Date(`${nowInTimezone(restaurant.timezone).date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const reserve = (restaurant, customerId, offset, time, party, status) =>
  pool.query(
    `INSERT INTO reservations (restaurant_id, customer_id, party_size, reservation_date, reservation_time, status) VALUES ($1, $2, $3, $4, $5, $6)`,
    [restaurant.id, customerId, party, day(restaurant, offset), time, status]
  );
let orderSeq = 0;
const order = (restaurant, customerId, offset, status) =>
  pool.query(
    `INSERT INTO orders (restaurant_id, customer_id, status, subtotal_cents, total_cents, order_number, order_date)
     VALUES ($1, $2, $3, 1000, 1000, $4, $5)`,
    [restaurant.id, customerId, status, ++orderSeq, day(restaurant, offset)]
  );
// An automatic message belongs to a booking (the database insists), so make one far in the future,
// where the booking counts above never look.
const message = async (restaurant, customerId, status, manual) => {
  let reservationId = null;
  if (!manual) {
    reservationId = (
      await pool.query(
        `INSERT INTO reservations (restaurant_id, customer_id, party_size, reservation_date, reservation_time, status)
         VALUES ($1, $2, 2, $3, '19:00', 'CONFIRMED') RETURNING id`,
        [restaurant.id, customerId, day(restaurant, 400)]
      )
    ).rows[0].id;
  }
  return pool.query(
    `INSERT INTO message_drafts (restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body, send_at, status, manual)
     VALUES ($1, $2, $3, $4, 'SMS', '+9779800000001', 'en', 'hi', now(), $5, $6)`,
    [restaurant.id, reservationId, customerId, manual ? 'DISPATCHED' : 'CONFIRMATION', status, manual]
  );
};

afterAll(async () => {
  for (const id of created) await pool.query('DELETE FROM restaurants WHERE id = $1', [id]).catch(() => {});
  await pool.end();
});

describe('bookings', () => {
  let restaurant;
  beforeAll(async () => {
    restaurant = await newRestaurant();
    const a = await customer(restaurant.id, 1);
    const b = await customer(restaurant.id, 2);
    await reserve(restaurant, a, 0, '19:00', 4, 'COMPLETED');
    await reserve(restaurant, b, 0, '19:30', 2, 'NO_SHOW');
    await reserve(restaurant, a, 0, '12:00', 3, 'CANCELLED');
    await reserve(restaurant, b, -1, '19:00', 2, 'CONFIRMED');
    await reserve(restaurant, a, -10, '19:00', 6, 'COMPLETED');
    await reserve(restaurant, a, 3, '20:00', 5, 'CONFIRMED'); // in the future: never counted
  });

  test('today only', async () => {
    const { bookings, range } = await insightsService.getInsights(restaurant, 1);
    expect(range).toMatchObject({ from: day(restaurant, 0), to: day(restaurant, 0), days: 1 });
    expect(bookings.total).toBe(3);
    expect(bookings.byStatus).toMatchObject({ COMPLETED: 1, NO_SHOW: 1, CANCELLED: 1, CONFIRMED: 0, PENDING: 0 });
    expect(bookings.guests).toBe(6); // 4 + 2: the cancelled party of 3 is not expected
    expect(bookings.averagePartySize).toBe(3);
    expect(bookings.noShowRate).toBe(50); // one of the two bookings with a result
    expect(bookings.cancellationRate).toBe(33.3);
  });

  test('the last 7 days add yesterday, the last 30 add ten days ago', async () => {
    expect((await insightsService.getInsights(restaurant, 7)).bookings.total).toBe(4);
    expect((await insightsService.getInsights(restaurant, 30)).bookings.total).toBe(5);
  });

  test('busiest hours and weekdays leave out cancelled bookings', async () => {
    const { busiestHours, byWeekday } = await insightsService.getInsights(restaurant, 30);
    expect(busiestHours).toEqual([{ hour: 19, bookings: 4 }]);
    expect(byWeekday).toHaveLength(7);
    expect(byWeekday.reduce((sum, d) => sum + d.bookings, 0)).toBe(4);
  });
});

describe('orders, messages and new guests', () => {
  test('counts orders without cancelled ones in the total, and splits them by status', async () => {
    const restaurant = await newRestaurant();
    const a = await customer(restaurant.id, 1);
    await order(restaurant, a, 0, 'COMPLETED');
    await order(restaurant, a, 0, 'PENDING');
    await order(restaurant, a, 0, 'CANCELLED');
    await order(restaurant, a, -10, 'COMPLETED');
    const today = (await insightsService.getInsights(restaurant, 1)).orders;
    expect(today.total).toBe(2);
    expect(today.byStatus).toMatchObject({ COMPLETED: 1, PENDING: 1, CANCELLED: 1 });
    expect((await insightsService.getInsights(restaurant, 30)).orders.total).toBe(3);
  });

  test('counts texts sent, pending and failed, and quick notices handed off', async () => {
    const restaurant = await newRestaurant();
    const a = await customer(restaurant.id, 1);
    await message(restaurant, a, 'SENT', true);
    await message(restaurant, a, 'SENT', false);
    await message(restaurant, a, 'READY', false);
    await message(restaurant, a, 'SENDING', false);
    await message(restaurant, a, 'FAILED', false);
    await message(restaurant, a, 'SUPERSEDED', false);
    const { messages } = await insightsService.getInsights(restaurant, 1);
    expect(messages).toMatchObject({ sent: 2, pending: 2, failed: 1, quickNoticesHandedOff: 1 });
    expect(messages.byStatus.SUPERSEDED).toBe(1);
  });

  test('counts guests who first appeared in the range', async () => {
    const restaurant = await newRestaurant();
    await customer(restaurant.id, 1);
    await customer(restaurant.id, 2);
    const old = await customer(restaurant.id, 3);
    await pool.query(`UPDATE customers SET created_at = now() - interval '20 days' WHERE id = $1`, [old]);
    expect((await insightsService.getInsights(restaurant, 7)).newGuests).toBe(2);
    expect((await insightsService.getInsights(restaurant, 30)).newGuests).toBe(3);
  });

  test('an empty restaurant has zeros and no percentages, not NaN', async () => {
    const restaurant = await newRestaurant();
    const i = await insightsService.getInsights(restaurant, 7);
    expect(i.bookings).toMatchObject({ total: 0, guests: 0, averagePartySize: null, noShowRate: null, cancellationRate: null });
    expect(i.busiestHours).toEqual([]);
    expect(i.orders.total).toBe(0);
    expect(i.messages).toMatchObject({ sent: 0, pending: 0, failed: 0 });
    expect(i.newGuests).toBe(0);
    expect(JSON.stringify(i)).not.toMatch(/NaN|Infinity/);
  });

  test("one restaurant's numbers never include another's", async () => {
    const one = await newRestaurant();
    const two = await newRestaurant();
    await reserve(two, await customer(two.id, 1), 0, '19:00', 4, 'COMPLETED');
    await order(two, await customer(two.id, 2), 0, 'COMPLETED');
    const i = await insightsService.getInsights(one, 30);
    expect(i.bookings.total).toBe(0);
    expect(i.orders.total).toBe(0);
  });

  test('"today" is the restaurant\'s today, in its own timezone', async () => {
    const far = await newRestaurant('Pacific/Kiritimati'); // UTC+14
    const c = await customer(far.id, 1);
    await reserve(far, c, 0, '09:00', 2, 'CONFIRMED');
    const { range, bookings } = await insightsService.getInsights(far, 1);
    expect(range.to).toBe(nowInTimezone('Pacific/Kiritimati').date);
    expect(bookings.total).toBe(1);
  });
});

describe('the route', () => {
  let staffToken;
  let seeded;
  beforeAll(async () => {
    seeded = await restaurantRepository.findBySlug('himalayan-bites');
    staffToken = (await request(app).post('/api/v1/auth/login').send({ email: 'owner@himalayanbites.test', password: 'ChangeMe123!' })).body.token;
  });
  const url = (q = '') => `/api/v1/restaurants/${seeded.id}/insights${q}`;

  test('staff get the insights, 7 days by default', async () => {
    const res = await request(app).get(url()).set('Authorization', `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.insights.range.days).toBe(7);
    expect(res.body.insights).toHaveProperty('bookings.byStatus');
    expect((await request(app).get(url('?days=30')).set('Authorization', `Bearer ${staffToken}`)).body.insights.range.days).toBe(30);
  });

  test('only 1, 7 or 30 days are allowed', async () => {
    for (const days of ['0', '3', '365', 'abc', '-1']) {
      expect((await request(app).get(url(`?days=${days}`)).set('Authorization', `Bearer ${staffToken}`)).status).toBe(400);
    }
  });

  test('needs a staff login: no token 401, an AI session 403', async () => {
    expect((await request(app).get(url())).status).toBe(401);
    const session = await request(app).post(`/api/v1/restaurants/${seeded.id}/sessions`).send({ customerPhone: `+9779${Date.now()}`.slice(0, 15) });
    expect((await request(app).get(url()).set('Authorization', `Bearer ${session.body.aiToken}`)).status).toBe(403);
  });
});
