/**
 * Quick notices against a real database: staff write "your order is on its way", hand it off from
 * their own phone, and the outbox records it. Nothing here sends anything.
 */
const request = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const messageDraftRepository = require('../../src/repositories/messageDraftRepository');

const uniquePhone = () => `98${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;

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

const base = () => `/api/v1/restaurants/${restaurant.id}/messages`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);
const create = (body) => staff(request(app).post(`${base()}/quick`)).send(body);
const dispatched = (extra = {}) => ({ phone: uniquePhone(), kind: 'DISPATCHED', minutes: 40, ...extra });

describe('writing a quick notice', () => {
  test('stores the wording, a manual flag, no booking, and normalises the phone number', async () => {
    const phone = uniquePhone();
    const res = await create({ phone, name: 'Gurung', kind: 'DISPATCHED', minutes: 40, amount: 2400 });
    expect(res.status).toBe(201);
    const m = res.body.message;
    expect(m).toMatchObject({
      manual: true,
      status: 'READY',
      channel: 'SMS',
      kind: 'DISPATCHED',
      reservationId: null,
      sentVia: null,
      toPhone: `+977${phone}`,
      guestName: 'Gurung',
    });
    expect(m.body).toContain('40');
    expect(m.body).toContain('2,400');
    expect(m.body).toContain(restaurant.name);
  });

  test('uses the restaurant language', async () => {
    const m = (await create(dispatched())).body.message;
    expect(m.language).toBe(restaurant.messageLanguage);
  });

  test('a delayed notice is accepted and does not carry the total', async () => {
    const res = await create({ phone: uniquePhone(), kind: 'DELAYED', minutes: 15, amount: 999 });
    expect(res.status).toBe(201);
    expect(res.body.message.kind).toBe('DELAYED');
    expect(res.body.message.body).not.toMatch(/999/);
  });

  test.each([
    ['an 11-digit number with no +977', { phone: '98412345678' }],
    ['a 0 and a mobile (11 digits)', { phone: '09841234567' }],
    ['a +977 number that is too long', { phone: '+97798412345678' }],
    ['a bad phone', { phone: 'abc' }],
    ['a too-short phone', { phone: '12345' }],
    ['zero minutes', { minutes: 0 }],
    ['too many minutes', { minutes: 999 }],
    ['fractional minutes', { minutes: 12.5 }],
    ['minutes as text', { minutes: '40' }],
    ['a negative total', { amount: -5 }],
    ['a fractional total', { amount: 10.5 }],
    ['an unknown kind', { kind: 'CONFIRMATION' }],
    ['a missing kind', { kind: undefined }],
    ['an over-long name', { name: 'x'.repeat(61) }],
    ['a null character in the name', { name: 'a\u0000b' }],
  ])('rejects %s with a 400 and stores nothing', async (_label, patch) => {
    const before = (await messageDraftRepository.countByStatus(restaurant.id)).counts.READY;
    const res = await create({ ...dispatched(), ...patch });
    expect(res.status).toBe(400);
    expect((await messageDraftRepository.countByStatus(restaurant.id)).counts.READY).toBe(before);
  });

  test('a number that is too long is refused with a message that says what to do', async () => {
    const res = await create(dispatched({ phone: '98412345678' }));
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/11 digits/);
    expect(res.body.error.message).toMatch(/at most 10 digits/);
    expect(res.body.error.message).toContain('+977');
  });

  test('the same number is accepted once +977 is written', async () => {
    const res = await create(dispatched({ phone: '+977 9841234567' }));
    expect(res.status).toBe(201);
    expect(res.body.message.toPhone).toBe('+9779841234567');
  });

  test('ignores fields a client should not set', async () => {
    const res = await create({ ...dispatched(), status: 'SENT', manual: false, sentVia: 'CALL', restaurantId: '00000000-0000-0000-0000-000000000000' });
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ status: 'READY', manual: true, sentVia: null, restaurantId: restaurant.id });
  });

  test('needs a staff login: no token is 401, an AI session token is 403', async () => {
    expect((await request(app).post(`${base()}/quick`).send(dispatched())).status).toBe(401);

    const session = await request(app).post(`/api/v1/restaurants/${restaurant.id}/sessions`).send({ customerPhone: `+977${uniquePhone()}` });
    expect(session.body.aiToken).toBeTruthy();
    const ai = await request(app).post(`${base()}/quick`).set('Authorization', `Bearer ${session.body.aiToken}`).send(dispatched());
    expect(ai.status).toBe(403);
    const id = (await create(dispatched())).body.message.id;
    const aiMark = await request(app).post(`${base()}/${id}/mark-sent`).set('Authorization', `Bearer ${session.body.aiToken}`).send({ via: 'SMS' });
    expect(aiMark.status).toBe(403);
  });

  test('the text is stored as plain text, whatever the name says', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const res = await create(dispatched({ name }));
    expect(res.status).toBe(201);
    expect(res.body.message.guestName).toBe(name);
    expect(res.body.message.body).not.toContain('<');
  });
});

describe('handing it off', () => {
  test('mark-sent records the way it was sent and when', async () => {
    const id = (await create(dispatched())).body.message.id;
    const res = await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'WHATSAPP' });
    expect(res.status).toBe(200);
    expect(res.body.message).toMatchObject({ status: 'SENT', sentVia: 'WHATSAPP' });
    expect(res.body.message.sentAt).toBeTruthy();
  });

  test('tapping the same button twice changes nothing the second time', async () => {
    const id = (await create(dispatched())).body.message.id;
    const first = await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'SMS' });
    const second = await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'SMS' });
    expect(second.status).toBe(200);
    expect(second.body.message.sentAt).toBe(first.body.message.sentAt);
  });

  test('a different way after it was handed off is a conflict, not an overwrite', async () => {
    const id = (await create(dispatched())).body.message.id;
    await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'SMS' });
    const res = await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'CALL' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MESSAGE_STATUS_CHANGED');
    const listed = (await staff(request(app).get(`${base()}?manual=true&status=SENT`))).body.messages.find((m) => m.id === id);
    expect(listed.sentVia).toBe('SMS');
  });

  test('discarding retires a waiting notice, and a handed-off one cannot be discarded', async () => {
    const waiting = (await create(dispatched())).body.message.id;
    const discarded = await staff(request(app).post(`${base()}/${waiting}/discard`));
    expect(discarded.status).toBe(200);
    expect(discarded.body.message.status).toBe('SUPERSEDED');
    expect((await staff(request(app).post(`${base()}/${waiting}/discard`))).status).toBe(200);

    const sent = (await create(dispatched())).body.message.id;
    await staff(request(app).post(`${base()}/${sent}/mark-sent`)).send({ via: 'SMS' });
    expect((await staff(request(app).post(`${base()}/${sent}/discard`))).status).toBe(409);
  });

  test('a discarded notice cannot then be marked sent', async () => {
    const id = (await create(dispatched())).body.message.id;
    await staff(request(app).post(`${base()}/${id}/discard`));
    expect((await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'SMS' })).status).toBe(409);
  });

  test('rejects an unknown way, a bad id, an unknown message, and an AI token', async () => {
    const id = (await create(dispatched())).body.message.id;
    expect((await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'PIGEON' })).status).toBe(400);
    expect((await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({})).status).toBe(400);
    expect((await staff(request(app).post(`${base()}/not-a-uuid/mark-sent`)).send({ via: 'SMS' })).status).toBe(400);
    expect(
      (await staff(request(app).post(`${base()}/00000000-0000-4000-8000-000000000000/mark-sent`)).send({ via: 'SMS' })).status
    ).toBe(404);
    expect((await request(app).post(`${base()}/${id}/mark-sent`).send({ via: 'SMS' })).status).toBe(401);
  });

  test('an automatic message cannot be marked sent by hand', async () => {
    const reservations = await pool.query(
      `SELECT id FROM message_drafts WHERE restaurant_id = $1 AND NOT manual AND status = 'READY' LIMIT 1`,
      [restaurant.id]
    );
    if (reservations.rows[0]) {
      const res = await staff(request(app).post(`${base()}/${reservations.rows[0].id}/mark-sent`)).send({ via: 'SMS' });
      expect(res.status).toBe(404);
    }
  });
});

describe('the outbox', () => {
  test('lists notices with no booking, and the manual filter separates them', async () => {
    const id = (await create(dispatched({ name: 'Karki' }))).body.message.id;
    const manual = (await staff(request(app).get(`${base()}?manual=true`))).body.messages;
    const row = manual.find((m) => m.id === id);
    expect(row).toMatchObject({ guestName: 'Karki', manual: true, bookingDate: null, bookingTime: null, partySize: null });
    expect(manual.every((m) => m.manual)).toBe(true);

    const automatic = (await staff(request(app).get(`${base()}?manual=false`))).body.messages;
    expect(automatic.some((m) => m.id === id)).toBe(false);
    expect(automatic.every((m) => !m.manual)).toBe(true);

    const all = (await staff(request(app).get(base()))).body.messages;
    expect(all.some((m) => m.id === id)).toBe(true);
  });

  test('a waiting notice counts as pending and a handed-off one as sent', async () => {
    const before = (await staff(request(app).get(`${base()}/counts`))).body.counts;
    const id = (await create(dispatched())).body.message.id;
    const mid = (await staff(request(app).get(`${base()}/counts`))).body.counts;
    expect(mid.READY).toBe(before.READY + 1);
    await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'CALL' });
    const after = (await staff(request(app).get(`${base()}/counts`))).body.counts;
    expect(after.READY).toBe(before.READY);
    expect(after.SENT).toBe(before.SENT + 1);
  });

  test('the automatic sender never picks one up', async () => {
    const id = (await create(dispatched())).body.message.id;
    // Claim everything that is due a day from now, inside a transaction that is rolled back, so
    // no other test's drafts are touched.
    const client = await pool.connect();
    let claimed;
    try {
      await client.query('BEGIN');
      claimed = await messageDraftRepository.claimDue(
        { channels: ['SMS', 'VOICE'], now: new Date(Date.now() + 24 * 3600 * 1000), limit: 10000, windowStart: '00:00:00', windowEnd: '23:59:59' },
        client
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(claimed.some((d) => d.id === id)).toBe(false);
    const row = await messageDraftRepository.findManualForRestaurant(id, restaurant.id);
    expect(row).toMatchObject({ status: 'READY', attempts: 0 });
  });

  test("another restaurant's notice is invisible and untouchable", async () => {
    const other = await pool.query(
      `INSERT INTO restaurants (name, slug, timezone) VALUES ('Other Place', $1, 'Asia/Kathmandu') RETURNING id`,
      [`other-${Date.now()}`]
    );
    try {
      const customer = await pool.query(
        `INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, '+9779800000099', 'Elsewhere') RETURNING id`,
        [other.rows[0].id]
      );
      const foreign = await pool.query(
        `INSERT INTO message_drafts (restaurant_id, customer_id, kind, channel, to_phone, language, body, send_at, manual)
         VALUES ($1, $2, 'DISPATCHED', 'SMS', '+9779800000099', 'en', 'hi', now(), true) RETURNING id`,
        [other.rows[0].id, customer.rows[0].id]
      );
      const id = foreign.rows[0].id;
      expect((await staff(request(app).post(`${base()}/${id}/mark-sent`)).send({ via: 'SMS' })).status).toBe(404);
      expect((await staff(request(app).post(`${base()}/${id}/discard`))).status).toBe(404);
      const listed = (await staff(request(app).get(`${base()}?manual=true`))).body.messages;
      expect(listed.some((m) => m.id === id)).toBe(false);
    } finally {
      await pool.query('DELETE FROM restaurants WHERE id = $1', [other.rows[0].id]);
    }
  });

  test('the database refuses an automatic draft with no booking', async () => {
    const customer = await pool.query(
      `INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, $2, 'X') ON CONFLICT (restaurant_id, phone) DO UPDATE SET name = 'X' RETURNING id`,
      [restaurant.id, `+977${uniquePhone()}`]
    );
    await expect(
      pool.query(
        `INSERT INTO message_drafts (restaurant_id, customer_id, kind, channel, to_phone, language, body, send_at)
         VALUES ($1, $2, 'CONFIRMATION', 'SMS', '+9779800000098', 'en', 'hi', now())`,
        [restaurant.id, customer.rows[0].id]
      )
    ).rejects.toThrow(/message_drafts_booking_or_manual/);
  });
});
