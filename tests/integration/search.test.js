/**
 * The dashboard search box: one query across guests, bookings and orders, staff only, and safe
 * against hostile text.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const menuRepository = require('../../src/repositories/menuRepository');
const reservationService = require('../../src/services/reservationService');
const orderService = require('../../src/services/orderService');

function dayOffset(baseDate, days) {
  const d = new Date(`${baseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const RUN_BASE_DATE = dayOffset('2044-01-01', Math.floor(Math.random() * 2000));
let dateCounter = 0;
const nextDate = () => dayOffset(RUN_BASE_DATE, dateCounter++);
const tag = crypto.randomBytes(3).toString('hex');
let phoneCounter = 0;
const uniquePhone = () => `+9779${String(Date.now()).slice(-6)}${String(phoneCounter++).padStart(3, '0')}`;

let restaurant;
let staffToken;
let momo;
let found; // what we planted

beforeAll(async () => {
  restaurant = await restaurantRepository.findBySlug('himalayan-bites');
  staffToken = (await request(app).post('/api/v1/auth/login').send({ email: 'owner@himalayanbites.test', password: 'ChangeMe123!' })).body.token;
  momo = (await menuRepository.listItems(restaurant.id)).find((i) => i.name.startsWith('Chicken Momo'));

  const phone = uniquePhone();
  const reservation = await reservationService.createReservation(restaurant, {
    customerPhone: phone, customerName: `Searchy ${tag}`, date: nextDate(), time: '19:00', partySize: 2,
    specialRequests: `anniversary cake ${tag}`, idempotencyKey: crypto.randomUUID(),
  });
  const order = await orderService.createOrder(restaurant, {
    customerPhone: phone, customerName: `Searchy ${tag}`, items: [{ menuItemId: momo.id, quantity: 1 }], idempotencyKey: crypto.randomUUID(),
  });
  found = { phone, reservation, order };
});

afterAll(async () => {
  await pool.end();
});

const url = (q) => `/api/v1/restaurants/${restaurant.id}/search?q=${encodeURIComponent(q)}`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);
const run = (q) => staff(request(app).get(url(q)));

describe('finding things', () => {
  test('a guest by name (any case) or part of the phone number', async () => {
    const byName = await run(`searchy ${tag}`.toUpperCase());
    expect(byName.status).toBe(200);
    expect(byName.body.customers.map((c) => c.phone)).toContain(found.phone);
    const byPhone = await run(found.phone.slice(-8));
    expect(byPhone.body.customers.map((c) => c.phone)).toContain(found.phone);
  });

  test('a booking by the guest or by its note, on any date', async () => {
    const byNote = await run(`anniversary cake ${tag}`);
    expect(byNote.body.reservations.map((r) => r.id)).toContain(found.reservation.id);
    const byGuest = await run(`Searchy ${tag}`);
    const hit = byGuest.body.reservations.find((r) => r.id === found.reservation.id);
    expect(hit).toMatchObject({ partySize: 2, customer: { name: `Searchy ${tag}`, phone: found.phone } });
  });

  test('an order by its guest, its menu item, and its number with or without #', async () => {
    expect((await run(`Searchy ${tag}`)).body.orders.map((o) => o.id)).toContain(found.order.id);
    expect((await run('Chicken Momo')).body.orders.length).toBeGreaterThan(0);
    for (const q of [`#${found.order.orderNumber}`, String(found.order.orderNumber)]) {
      const res = await run(q);
      expect(res.status).toBe(200);
      expect(res.body.orders.every((o) => o.orderNumber === found.order.orderNumber || o.customer)).toBe(true);
      expect(res.body.orders.map((o) => o.id)).toContain(found.order.id);
    }
  });

  test('"#N" looks only for orders, however many digits it has', async () => {
    for (const q of [`#${found.order.orderNumber}`, '#12', '#123456']) {
      const res = await run(q);
      expect(res.status).toBe(200);
      expect(res.body.customers).toEqual([]);
      expect(res.body.reservations).toEqual([]);
    }
  });

  test('plain digits are an order number and also a phone fragment', async () => {
    const res = await run(found.phone.slice(-4));
    expect(res.body.customers.map((c) => c.phone)).toContain(found.phone);
  });

  test('nothing matching is an empty answer, not an error', async () => {
    const res = await run(`zzzz-no-such-thing-${tag}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ customers: [], reservations: [], orders: [] });
  });

  test('at most 8 of each kind', async () => {
    const res = await run('+977');
    expect(res.body.customers.length).toBeLessThanOrEqual(8);
    expect(res.body.reservations.length).toBeLessThanOrEqual(8);
    expect(res.body.orders.length).toBeLessThanOrEqual(8);
  });
});

describe('hostile text', () => {
  test('% and _ are plain characters, not "match everything"', async () => {
    for (const q of ['%%', '__', 'a%b', '\\\\']) {
      const res = await run(q);
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body).toLowerCase();
      // a result can only appear if it really contains those characters somewhere
      for (const c of res.body.customers) expect(`${c.name} ${c.phone}`.toLowerCase().includes(q.toLowerCase())).toBe(true);
      expect(text).not.toContain('error');
    }
  });

  test.each([`'; DROP TABLE customers; --`, `' OR '1'='1`, `") OR (1=1`])('%j is just text: it matches nothing and breaks nothing', async (q) => {
    const res = await run(q);
    expect(res.status).toBe(200);
    expect(res.body.customers.length + res.body.reservations.length + res.body.orders.length).toBe(0);
    const stillThere = await pool.query('SELECT count(*)::int AS n FROM customers');
    expect(stillThere.rows[0].n).toBeGreaterThan(0);
  });

  test('markup is searched as text, and only finds guests who really have it in their name', async () => {
    const q = '<script>alert(1)</script>';
    const res = await run(q);
    expect(res.status).toBe(200);
    // Other tests store a guest with this exact name, so matches are expected; each must really contain it.
    for (const c of res.body.customers) expect(`${c.name} ${c.phone}`).toContain(q);
  });
});

describe('what is refused', () => {
  test('a null character is a clean 400, never a 500', async () => {
    expect((await run('\u0000x')).status).toBe(400);
    expect((await run('x\u0000')).status).toBe(400);
  });

  test.each([['a missing q', ''], ['one letter', 'a'], ['51 characters', 'x'.repeat(51)]])('%s is a 400', async (_l, q) => {
    expect((await run(q)).status).toBe(400);
  });

  test('a request with no q at all is a 400', async () => {
    expect((await staff(request(app).get(`/api/v1/restaurants/${restaurant.id}/search`))).status).toBe(400);
  });

  test('needs a staff login: no token 401, an AI session 403', async () => {
    expect((await request(app).get(url('abc'))).status).toBe(401);
    const session = await request(app).post(`/api/v1/restaurants/${restaurant.id}/sessions`).send({ customerPhone: uniquePhone() });
    expect((await request(app).get(url('abc')).set('Authorization', `Bearer ${session.body.aiToken}`)).status).toBe(403);
  });

  test("another restaurant's data never appears", async () => {
    const other = await pool.query(`INSERT INTO restaurants (name, slug, timezone) VALUES ('Other Place', $1, 'Asia/Kathmandu') RETURNING id`, [`other-${tag}-${Date.now()}`]);
    try {
      await pool.query(`INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, '+9779800077788', $2)`, [other.rows[0].id, `Foreign ${tag}`]);
      const res = await run(`Foreign ${tag}`);
      expect(res.body.customers).toEqual([]);
    } finally {
      await pool.query('DELETE FROM restaurants WHERE id = $1', [other.rows[0].id]);
    }
  });

  test('asking too fast is slowed down with a 429', async () => {
    const statuses = [];
    for (let i = 0; i < 70; i += 1) statuses.push((await run('rate limit probe')).status);
    expect(statuses).toContain(429);
  });
});
