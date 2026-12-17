/**
 * Confirmation / reminder drafts against a real database: they are created with the booking,
 * replaced when it changes, retired when it is cancelled, and visible to staff only.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const messageDraftRepository = require('../../src/repositories/messageDraftRepository');
const reservationService = require('../../src/services/reservationService');
const { nowInTimezone } = require('../../src/services/openingHoursService');

function dayOffset(baseDate, days) {
  const d = new Date(`${baseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// Far-future dates, one per booking, so tests never compete for the same evening's tables.
// The seed restaurant is open every day (see seed.js).
const RUN_BASE_DATE = dayOffset('2036-01-01', Math.floor(Math.random() * 2500));
let dateCounter = 0;
const nextDate = () => dayOffset(RUN_BASE_DATE, dateCounter++);
const uniquePhone = () => `+977${Date.now().toString().slice(-9)}${Math.floor(Math.random() * 90 + 10)}`;
const key = () => crypto.randomUUID();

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

const base = () => `/api/v1/restaurants/${restaurant.id}`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);
const book = (overrides = {}) =>
  reservationService.createReservation(restaurant, {
    customerPhone: uniquePhone(),
    customerName: 'Sharma',
    date: nextDate(),
    time: '19:00',
    partySize: 2,
    idempotencyKey: key(),
    ...overrides,
  });
const ready = async (id) => (await messageDraftRepository.listForReservation(id)).filter((d) => d.status === 'READY');

describe('drafts are created with the booking', () => {
  test('a new booking gets a confirmation due now and a reminder due before the booking', async () => {
    const phone = uniquePhone();
    const reservation = await book({ customerPhone: phone });
    const drafts = await ready(reservation.id);

    expect(drafts.map((d) => d.kind).sort()).toEqual(['CONFIRMATION', 'REMINDER']);
    const confirmation = drafts.find((d) => d.kind === 'CONFIRMATION');
    const reminder = drafts.find((d) => d.kind === 'REMINDER');

    expect(confirmation.toPhone).toBe(phone);
    expect(confirmation.channel).toBe('SMS');
    expect(confirmation.language).toBe('en');
    expect(confirmation.body).toContain('Himalayan Bites');
    expect(confirmation.body).toContain('Sharma');
    expect(confirmation.body).toContain('7:00 PM');

    const today = nowInTimezone(restaurant.timezone).date;
    expect(confirmation.sendAt.slice(0, 10)).toBe(today);
    expect(reminder.sendAt).toBe(`${reservation.date} 16:00:00`); // default lead is 180 minutes before 19:00
    expect(reminder.toPhone).toBe(phone);
  });

  test('the table is not named in the text by default', async () => {
    const reservation = await book();
    const drafts = await ready(reservation.id);
    expect(reservation.tables.length).toBeGreaterThan(0);
    for (const d of drafts) {
      for (const t of reservation.tables) expect(d.body).not.toContain(`Table ${t.label}`);
    }
  });

  test('the table is named when the restaurant opts in', async () => {
    await pool.query(`UPDATE restaurants SET message_show_table = true WHERE id = $1`, [restaurant.id]);
    try {
      const optedIn = await restaurantRepository.findById(restaurant.id);
      const reservation = await reservationService.createReservation(optedIn, {
        customerPhone: uniquePhone(),
        customerName: 'Sharma',
        date: nextDate(),
        time: '19:00',
        partySize: 2,
        idempotencyKey: key(),
      });
      const confirmation = (await ready(reservation.id)).find((d) => d.kind === 'CONFIRMATION');
      expect(confirmation.body).toContain(`Table ${reservation.tables[0].label}`);
    } finally {
      await pool.query(`UPDATE restaurants SET message_show_table = false WHERE id = $1`, [restaurant.id]);
    }
  });

  test('the restaurant language is used', async () => {
    await pool.query(`UPDATE restaurants SET message_language = 'ne' WHERE id = $1`, [restaurant.id]);
    try {
      const nepali = await restaurantRepository.findById(restaurant.id);
      const reservation = await reservationService.createReservation(nepali, {
        customerPhone: uniquePhone(),
        customerName: 'Sharma',
        date: nextDate(),
        time: '19:00',
        partySize: 2,
        idempotencyKey: key(),
      });
      const drafts = await ready(reservation.id);
      expect(drafts.every((d) => d.language === 'ne')).toBe(true);
      expect(drafts.find((d) => d.kind === 'CONFIRMATION').body).toContain('booking भएको छ');
    } finally {
      await pool.query(`UPDATE restaurants SET message_language = 'en' WHERE id = $1`, [restaurant.id]);
    }
  });

  test('retrying the same idempotency key does not create duplicate drafts', async () => {
    const idempotencyKey = key();
    const phone = uniquePhone();
    const date = nextDate();
    const first = await book({ customerPhone: phone, idempotencyKey, date });
    const again = await book({ customerPhone: phone, idempotencyKey, date });
    expect(again.id).toBe(first.id);
    expect(await ready(first.id)).toHaveLength(2);
    expect(await messageDraftRepository.listForReservation(first.id)).toHaveLength(2);
  });

  test('a failed booking leaves no drafts behind', async () => {
    const before = await pool.query(`SELECT count(*)::int AS n FROM message_drafts WHERE restaurant_id = $1`, [restaurant.id]);
    // Past the seed restaurant's largest table combination, so allocation fails.
    await expect(book({ partySize: 500 })).rejects.toMatchObject({ code: 'RESERVATION_UNAVAILABLE' });
    const after = await pool.query(`SELECT count(*)::int AS n FROM message_drafts WHERE restaurant_id = $1`, [restaurant.id]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

describe('drafts follow the booking', () => {
  test('changing the booking replaces the waiting drafts with ones for the new time', async () => {
    const reservation = await book();
    const oldDrafts = await ready(reservation.id);

    await reservationService.modifyReservation(restaurant, reservation.id, { time: '20:00', partySize: 3 });

    const all = await messageDraftRepository.listForReservation(reservation.id);
    expect(all.filter((d) => d.status === 'SUPERSEDED').map((d) => d.id).sort()).toEqual(oldDrafts.map((d) => d.id).sort());

    const current = all.filter((d) => d.status === 'READY');
    expect(current.map((d) => d.kind).sort()).toEqual(['CONFIRMATION', 'REMINDER']);
    const confirmation = current.find((d) => d.kind === 'CONFIRMATION');
    expect(confirmation.body).toContain('has been changed');
    expect(confirmation.body).toContain('8:00 PM');
    expect(confirmation.body).toContain('3 guests');
    expect(current.find((d) => d.kind === 'REMINDER').sendAt).toBe(`${reservation.date} 17:00:00`);
  });

  test('a change that cannot be made leaves the existing drafts untouched', async () => {
    const reservation = await book();
    const before = await ready(reservation.id);
    await expect(reservationService.modifyReservation(restaurant, reservation.id, { partySize: 500 })).rejects.toMatchObject({
      code: 'RESERVATION_UNAVAILABLE',
    });
    expect((await ready(reservation.id)).map((d) => d.id).sort()).toEqual(before.map((d) => d.id).sort());
  });

  test('cancelling retires the waiting drafts so no reminder goes out', async () => {
    const reservation = await book();
    expect(await ready(reservation.id)).toHaveLength(2);

    await reservationService.cancelReservation(restaurant, reservation.id);
    expect(await ready(reservation.id)).toHaveLength(0);
    const all = await messageDraftRepository.listForReservation(reservation.id);
    expect(all.every((d) => d.status === 'SUPERSEDED')).toBe(true);

    // Cancelling again is still a no-op, not an error (docs/AI_TOOLS.md).
    await expect(reservationService.cancelReservation(restaurant, reservation.id)).resolves.toMatchObject({ status: 'CANCELLED' });
  });
});

describe('GET /restaurants/:id/messages (staff outbox)', () => {
  test('staff can list drafts, filtered by status and due date', async () => {
    const phone = uniquePhone();
    const reservation = await book({ customerPhone: phone });
    const today = nowInTimezone(restaurant.timezone).date;

    const res = await staff(request(app).get(`${base()}/messages`)).query({ status: 'READY', date: today });
    expect(res.status).toBe(200);
    const mine = res.body.messages.find((m) => m.reservationId === reservation.id && m.kind === 'CONFIRMATION');
    expect(mine).toMatchObject({ toPhone: phone, status: 'READY', channel: 'SMS', language: 'en' });
    expect(res.body.messages.every((m) => m.status === 'READY' && m.sendAt.startsWith(today))).toBe(true);

    const reminders = await staff(request(app).get(`${base()}/messages`)).query({ date: reservation.date });
    expect(reminders.body.messages.some((m) => m.reservationId === reservation.id && m.kind === 'REMINDER')).toBe(true);
  });

  test('is staff-only: no token is 401, an AI session token is 403', async () => {
    expect((await request(app).get(`${base()}/messages`)).status).toBe(401);

    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app).get(`${base()}/messages`).set('Authorization', `Bearer ${session.body.aiToken}`);
    expect(ai.status).toBe(403);
  });

  test('rejects a bad filter, and another restaurant id is a 404 (tenant isolation)', async () => {
    expect((await staff(request(app).get(`${base()}/messages`)).query({ status: 'DONE' })).status).toBe(400);
    expect((await staff(request(app).get(`${base()}/messages`)).query({ date: 'tomorrow' })).status).toBe(400);

    const other = await staff(request(app).get(`/api/v1/restaurants/${crypto.randomUUID()}/messages`));
    expect(other.status).toBe(404);
  });
});

describe('the outbox shows who each message is for and where it stands', () => {
  test('each row carries the guest and the booking it belongs to', async () => {
    const phone = uniquePhone();
    const reservation = await book({ customerPhone: phone, customerName: 'Sharma', partySize: 3 });
    const res = await staff(request(app).get(`${base()}/messages`)).query({ status: 'READY' });
    const mine = res.body.messages.find((m) => m.reservationId === reservation.id && m.kind === 'CONFIRMATION');
    expect(mine).toMatchObject({
      guestName: 'Sharma',
      toPhone: phone,
      bookingDate: reservation.date,
      partySize: 3,
      status: 'READY',
      sentAt: null,
    });
    expect(mine.bookingTime.slice(0, 5)).toBe('19:00');
  });

  test('status accepts a list, and a bad or empty one is a 400', async () => {
    const reservation = await book();
    await pool.query(`UPDATE message_drafts SET status = 'SENT', sent_at = now() WHERE reservation_id = $1 AND kind = 'CONFIRMATION'`, [reservation.id]);

    const pendingOnly = await staff(request(app).get(`${base()}/messages`)).query({ status: 'READY,SENDING' });
    expect(pendingOnly.status).toBe(200);
    expect(pendingOnly.body.messages.every((m) => ['READY', 'SENDING'].includes(m.status))).toBe(true);
    expect(pendingOnly.body.messages.some((m) => m.reservationId === reservation.id && m.kind === 'REMINDER')).toBe(true);

    const sentOnly = await staff(request(app).get(`${base()}/messages`)).query({ status: 'SENT,FAILED' });
    const sent = sentOnly.body.messages.find((m) => m.reservationId === reservation.id);
    expect(sent).toMatchObject({ status: 'SENT', kind: 'CONFIRMATION' });
    expect(sent.sentAt).toBeTruthy();

    for (const status of ['READY,NOPE', '', ',']) {
      expect((await staff(request(app).get(`${base()}/messages`)).query({ status })).status).toBe(400);
    }
  });

  test('pending messages come first so a long history never hides them', async () => {
    const reservation = await book();
    await pool.query(`UPDATE message_drafts SET status = 'SENT', sent_at = now() WHERE reservation_id = $1 AND kind = 'CONFIRMATION'`, [reservation.id]);
    const res = await staff(request(app).get(`${base()}/messages`));
    const statuses = res.body.messages.map((m) => (['READY', 'SENDING'].includes(m.status) ? 'pending' : 'done'));
    const firstDone = statuses.indexOf('done');
    expect(firstDone).toBeGreaterThan(-1);
    expect(statuses.slice(firstDone).includes('pending')).toBe(false); // no pending row after a finished one
  });

  test('counts by status match the database, can be limited to one channel, and are staff-only', async () => {
    await book();
    const res = await staff(request(app).get(`${base()}/messages/counts`));
    expect(res.status).toBe(200);
    const fromDb = await pool.query(`SELECT status, count(*)::int AS n FROM message_drafts WHERE restaurant_id = $1 GROUP BY status`, [restaurant.id]);
    const expected = { READY: 0, SENDING: 0, SENT: 0, FAILED: 0, SUPERSEDED: 0 };
    fromDb.rows.forEach((r) => { expected[r.status] = r.n; });
    expect(res.body.counts).toEqual(expected);

    const textsOnly = await staff(request(app).get(`${base()}/messages/counts`)).query({ channel: 'SMS' });
    expect(textsOnly.status).toBe(200);
    expect(textsOnly.body.counts.READY).toBeLessThanOrEqual(res.body.counts.READY);

    expect((await staff(request(app).get(`${base()}/messages/counts`)).query({ channel: 'FAX' })).status).toBe(400);
    expect((await request(app).get(`${base()}/messages/counts`)).status).toBe(401);
    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app).get(`${base()}/messages/counts`).set('Authorization', `Bearer ${session.body.aiToken}`);
    expect(ai.status).toBe(403);
  });
});

describe('the red number counts failed texts nobody has looked at yet', () => {
  const counts = async () => (await staff(request(app).get(`${base()}/messages/counts`))).body;
  const failOne = async (reservationId) => {
    await pool.query(
      `UPDATE message_drafts SET status = 'FAILED', attempts = 3, last_error = 'number not reachable', acknowledged_at = NULL
       WHERE reservation_id = $1 AND kind = 'CONFIRMATION' AND channel = 'SMS'`,
      [reservationId]
    );
  };

  test('a new failure counts, opening the failed list clears it for everyone, and the failure stays listed', async () => {
    await staff(request(app).post(`${base()}/messages/acknowledge-failed`)); // start from "nothing unseen"
    expect((await counts()).unseenFailed).toBe(0);

    const reservation = await book();
    await failOne(reservation.id);
    const before = await counts();
    expect(before.unseenFailed).toBe(1);
    expect(before.counts.FAILED).toBeGreaterThanOrEqual(1);

    const ack = await staff(request(app).post(`${base()}/messages/acknowledge-failed`));
    expect(ack.status).toBe(200);
    expect(ack.body.acknowledged).toBe(1);

    const after = await counts();
    expect(after.unseenFailed).toBe(0);
    expect(after.counts.FAILED).toBe(before.counts.FAILED); // still a failed text, just seen
    const failed = await staff(request(app).get(`${base()}/messages`)).query({ status: 'FAILED' });
    const mine = failed.body.messages.find((m) => m.reservationId === reservation.id);
    expect(mine).toMatchObject({ status: 'FAILED' });
    expect(mine.acknowledgedAt).toBeTruthy();

    // Looking again changes nothing.
    expect((await staff(request(app).post(`${base()}/messages/acknowledge-failed`))).body.acknowledged).toBe(0);
  });

  test('a text that fails again is unseen again, and a different channel is left alone', async () => {
    await staff(request(app).post(`${base()}/messages/acknowledge-failed`));
    const reservation = await book();
    await failOne(reservation.id);

    // Acknowledging only calls does not touch a failed text.
    expect((await staff(request(app).post(`${base()}/messages/acknowledge-failed`)).query({ channel: 'VOICE' })).body.acknowledged).toBe(0);
    expect((await counts()).unseenFailed).toBe(1);
    await staff(request(app).post(`${base()}/messages/acknowledge-failed`));
    expect((await counts()).unseenFailed).toBe(0);

    // A retry that fails again goes back through markFailed, which clears the seen flag.
    const draft = (await messageDraftRepository.listForReservation(reservation.id)).find((d) => d.kind === 'CONFIRMATION' && d.channel === 'SMS');
    await pool.query(`UPDATE message_drafts SET status = 'SENDING' WHERE id = $1`, [draft.id]);
    await messageDraftRepository.markFailed(draft.id, 'line busy');
    expect((await counts()).unseenFailed).toBe(1);
  });

  test('only staff can mark failures as seen, and a bad channel is rejected', async () => {
    expect((await request(app).post(`${base()}/messages/acknowledge-failed`)).status).toBe(401);
    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app).post(`${base()}/messages/acknowledge-failed`).set('Authorization', `Bearer ${session.body.aiToken}`);
    expect(ai.status).toBe(403);
    expect((await staff(request(app).post(`${base()}/messages/acknowledge-failed`)).query({ channel: 'FAX' })).status).toBe(400);
  });
});
