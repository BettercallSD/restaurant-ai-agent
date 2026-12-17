/**
 * The staff Customers tab against a real database: the guest list with visit counts, search,
 * the VIP flag and private notes, and who is allowed to see them.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const customerRepository = require('../../src/repositories/customerRepository');
const reservationService = require('../../src/services/reservationService');

function dayOffset(baseDate, days) {
  const d = new Date(`${baseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const RUN_BASE_DATE = dayOffset('2040-01-01', Math.floor(Math.random() * 2500));
let dateCounter = 0;
const nextDate = () => dayOffset(RUN_BASE_DATE, dateCounter++);
const tag = crypto.randomBytes(3).toString('hex');
let phoneCounter = 0;
const uniquePhone = () => `+9779${String(Date.now()).slice(-6)}${String(phoneCounter++).padStart(3, '0')}`;

let restaurant;
let staffToken;

beforeAll(async () => {
  restaurant = await restaurantRepository.findBySlug('himalayan-bites');
  const login = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'owner@himalayanbites.test', password: 'ChangeMe123!' });
  staffToken = login.body.token;
});

afterAll(async () => {
  await pool.end();
});

const base = () => `/api/v1/restaurants/${restaurant.id}/customers`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);
const guest = (name) => customerRepository.findOrCreate(restaurant.id, uniquePhone(), name);
const book = (customer, status) =>
  reservationService
    .createReservation(restaurant, {
      customerPhone: customer.phone,
      customerName: customer.name,
      date: nextDate(),
      time: '19:00',
      partySize: 2,
      idempotencyKey: crypto.randomUUID(),
    })
    .then(async (r) => {
      if (status !== 'CONFIRMED') await pool.query('UPDATE reservations SET status = $2 WHERE id = $1', [r.id, status]);
      return r;
    });

describe('listing guests', () => {
  test('counts visits, no-shows, cancellations and orders for each guest', async () => {
    const c = await guest(`Counted ${tag}`);
    await book(c, 'COMPLETED');
    await book(c, 'COMPLETED');
    await book(c, 'NO_SHOW');
    await book(c, 'CANCELLED');
    await book(c, 'CONFIRMED');
    const res = await staff(request(app).get(base())).query({ q: `Counted ${tag}` });
    expect(res.status).toBe(200);
    expect(res.body.customers).toHaveLength(1);
    expect(res.body.customers[0]).toMatchObject({
      id: c.id, name: `Counted ${tag}`, phone: c.phone, isVip: false, notes: null,
      bookings: 5, visits: 2, noShows: 1, cancellations: 1, orders: 0,
    });
    expect(res.body.customers[0].lastBookingDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('finds a guest by part of the name or part of the phone number', async () => {
    const c = await guest(`Findable ${tag}`);
    expect((await staff(request(app).get(base())).query({ q: `findable ${tag}`.toUpperCase() })).body.customers.map((x) => x.id)).toContain(c.id);
    expect((await staff(request(app).get(base())).query({ q: c.phone.slice(-7) })).body.customers.map((x) => x.id)).toContain(c.id);
  });

  test('a % or _ in the search is plain text, not "match everything"', async () => {
    await guest(`Plain ${tag}`);
    for (const q of ['%', '_', '%%', 'a%b', '\\']) {
      const res = await staff(request(app).get(base())).query({ q });
      expect(res.status).toBe(200);
      expect(res.body.customers.every((x) => (x.name || '').toLowerCase().includes(q.toLowerCase()) || x.phone.includes(q))).toBe(true);
    }
  });

  test('can show only VIPs', async () => {
    const vip = await guest(`Vip ${tag}`);
    await guest(`Regular ${tag}`);
    await staff(request(app).patch(`${base()}/${vip.id}`)).send({ isVip: true });
    const res = await staff(request(app).get(base())).query({ vip: 'true', limit: 200 });
    expect(res.body.customers.length).toBeGreaterThan(0);
    expect(res.body.customers.every((x) => x.isVip)).toBe(true);
    expect(res.body.customers.map((x) => x.id)).toContain(vip.id);
  });

  test('rejects a bad limit or flag with a 400', async () => {
    expect((await staff(request(app).get(base())).query({ limit: 0 })).status).toBe(400);
    expect((await staff(request(app).get(base())).query({ limit: 9999 })).status).toBe(400);
    expect((await staff(request(app).get(base())).query({ vip: 'maybe' })).status).toBe(400);
    expect((await staff(request(app).get(base())).query({ q: 'x'.repeat(51) })).status).toBe(400);
    expect((await staff(request(app).get(base())).query({ q: 'a\u0000b' })).status).toBe(400);
  });
});

describe('one guest', () => {
  test('shows bookings, orders and messages', async () => {
    const c = await guest(`History ${tag}`);
    const r = await book(c, 'CONFIRMED');
    const res = await staff(request(app).get(`${base()}/${c.id}`));
    expect(res.status).toBe(200);
    expect(res.body.customer.id).toBe(c.id);
    expect(res.body.reservations[0]).toMatchObject({ id: r.id, partySize: 2, status: 'CONFIRMED' });
    expect(res.body.reservations[0].tables.length).toBeGreaterThan(0);
    expect(Array.isArray(res.body.orders)).toBe(true);
    expect(res.body.messages.some((m) => m.kind === 'CONFIRMATION')).toBe(true);
  });

  test('an unknown or malformed id is a 404 or 400', async () => {
    expect((await staff(request(app).get(`${base()}/00000000-0000-4000-8000-000000000000`))).status).toBe(404);
    expect((await staff(request(app).get(`${base()}/nope`))).status).toBe(400);
  });
});

describe('VIP flag and notes', () => {
  test('sets and clears them, and leaves a field alone when it is not sent', async () => {
    const c = await guest(`Editable ${tag}`);
    let res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ isVip: true, notes: '  allergic to peanuts  ' });
    expect(res.status).toBe(200);
    expect(res.body.customer).toMatchObject({ isVip: true, notes: 'allergic to peanuts', name: `Editable ${tag}` });

    res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ notes: 'prefers the window' });
    expect(res.body.customer).toMatchObject({ isVip: true, notes: 'prefers the window' });

    res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ notes: '' });
    expect(res.body.customer).toMatchObject({ isVip: true, notes: null });

    res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ isVip: false, name: 'Renamed' });
    expect(res.body.customer).toMatchObject({ isVip: false, name: 'Renamed' });
  });

  test.each([
    ['an empty body', {}],
    ['notes over 500 characters', { notes: 'x'.repeat(501) }],
    ['a name over 80 characters', { name: 'x'.repeat(81) }],
    ['isVip as text', { isVip: 'yes' }],
    ['notes as a number', { notes: 5 }],
    ['a null character in the notes', { notes: 'a\u0000b' }],
    ['a null character in the name', { name: 'a\u0000b' }],
  ])('rejects %s with a 400 and changes nothing', async (_label, body) => {
    const c = await guest(`Strict ${tag}`);
    expect((await staff(request(app).patch(`${base()}/${c.id}`)).send(body)).status).toBe(400);
    const after = await customerRepository.findProfile(c.id, restaurant.id);
    expect(after).toMatchObject({ isVip: false, notes: null });
  });

  test('ignores fields a client should not set', async () => {
    const c = await guest(`Mass ${tag}`);
    const res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ isVip: true, phone: '+9779000000000', restaurantId: '00000000-0000-4000-8000-000000000000' });
    expect(res.status).toBe(200);
    expect(res.body.customer.phone).toBe(c.phone);
  });

  test('the note is stored as plain text', async () => {
    const c = await guest(`Html ${tag}`);
    const note = '<img src=x onerror=alert(1)>';
    const res = await staff(request(app).patch(`${base()}/${c.id}`)).send({ notes: note });
    expect(res.body.customer.notes).toBe(note);
  });

  test('the audit log records which fields changed, never the note itself', async () => {
    const c = await guest(`Audit ${tag}`);
    await staff(request(app).patch(`${base()}/${c.id}`)).send({ isVip: true, notes: 'secret allergy detail' });
    const log = await pool.query(
      `SELECT metadata FROM audit_logs WHERE resource_id = $1 AND action = 'customer_updated' ORDER BY created_at DESC LIMIT 1`,
      [c.id]
    );
    expect(log.rows[0].metadata.fields.sort()).toEqual(['isVip', 'notes']);
    expect(JSON.stringify(log.rows[0].metadata)).not.toContain('secret allergy');
  });
});

describe('who can see guests', () => {
  test('needs a staff login: no token is 401, an AI session is 403 on every route', async () => {
    const c = await guest(`Private ${tag}`);
    expect((await request(app).get(base())).status).toBe(401);
    const session = await request(app).post(`/api/v1/restaurants/${restaurant.id}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = (req) => req.set('Authorization', `Bearer ${session.body.aiToken}`);
    expect((await ai(request(app).get(base()))).status).toBe(403);
    expect((await ai(request(app).get(`${base()}/${c.id}`))).status).toBe(403);
    expect((await ai(request(app).patch(`${base()}/${c.id}`)).send({ isVip: true })).status).toBe(403);
    expect((await customerRepository.findProfile(c.id, restaurant.id)).isVip).toBe(false);
  });

  test("another restaurant's guests are invisible and untouchable", async () => {
    const other = await pool.query(`INSERT INTO restaurants (name, slug, timezone) VALUES ('Other Place', $1, 'Asia/Kathmandu') RETURNING id`, [`other-${tag}-${Date.now()}`]);
    try {
      const foreign = await pool.query(`INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, '+9779800011122', $2) RETURNING id`, [other.rows[0].id, `Foreign ${tag}`]);
      const id = foreign.rows[0].id;
      expect((await staff(request(app).get(base())).query({ q: `Foreign ${tag}` })).body.customers).toHaveLength(0);
      expect((await staff(request(app).get(`${base()}/${id}`))).status).toBe(404);
      expect((await staff(request(app).patch(`${base()}/${id}`)).send({ isVip: true })).status).toBe(404);
      const after = await pool.query('SELECT is_vip FROM customers WHERE id = $1', [id]);
      expect(after.rows[0].is_vip).toBe(false);
    } finally {
      await pool.query('DELETE FROM restaurants WHERE id = $1', [other.rows[0].id]);
    }
  });
});
