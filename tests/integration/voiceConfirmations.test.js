/**
 * Automated confirmation calls for table bookings, against a real database: the call draft is
 * created, replaced and retired with the booking, shown to staff, and handed to a (fake) provider
 * at most once.
 */
const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const restaurantRepository = require('../../src/repositories/restaurantRepository');
const messageDraftRepository = require('../../src/repositories/messageDraftRepository');
const reservationService = require('../../src/services/reservationService');
const { dispatchDue } = require('../../src/services/notificationDispatcher');

function dayOffset(baseDate, days) {
  const d = new Date(`${baseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// Far-future dates, one per booking, so tests never compete for the same evening's tables.
const RUN_BASE_DATE = dayOffset('2039-01-01', Math.floor(Math.random() * 2500));
let dateCounter = 0;
const nextDate = () => dayOffset(RUN_BASE_DATE, dateCounter++);
const uniquePhone = () => `+977${Date.now().toString().slice(-9)}${Math.floor(Math.random() * 90 + 10)}`;
const key = () => crypto.randomUUID();

let restaurant;
let staffToken;

const setRestaurant = (columns) => {
  const entries = Object.entries(columns);
  const sets = entries.map(([column], i) => `${column} = $${i + 2}`).join(', ');
  return pool.query(`UPDATE restaurants SET ${sets} WHERE id = $1`, [restaurant.id, ...entries.map(([, v]) => v)]);
};
const reload = async () => {
  restaurant = await restaurantRepository.findBySlug('himalayan-bites');
};

beforeAll(async () => {
  restaurant = await restaurantRepository.findBySlug('himalayan-bites');
  const login = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'owner@himalayanbites.test', password: 'ChangeMe123!' });
  staffToken = login.body.token;
  await setRestaurant({ confirmation_call_enabled: true, message_language: 'ne' });
  await reload();
});

afterAll(async () => {
  await setRestaurant({ confirmation_call_enabled: false, message_language: 'en' });
  await pool.end();
});

const base = () => `/api/v1/restaurants/${restaurant.id}`;
const staff = (req) => req.set('Authorization', `Bearer ${staffToken}`);
const book = (overrides = {}) =>
  reservationService.createReservation(restaurant, {
    customerPhone: uniquePhone(),
    customerName: 'Sharma',
    date: nextDate(),
    time: '19:30',
    partySize: 4,
    idempotencyKey: key(),
    ...overrides,
  });
const draftsOf = (id) => messageDraftRepository.listForReservation(id);
const ready = async (id) => (await draftsOf(id)).filter((d) => d.status === 'READY');
const calls = (list) => list.filter((d) => d.channel === 'VOICE');

describe('the call draft follows the booking', () => {
  test('a booking gets a text, a call and a reminder, and both channels can wait at once', async () => {
    const phone = uniquePhone();
    const reservation = await book({ customerPhone: phone });
    const drafts = await ready(reservation.id);

    expect(drafts.map((d) => `${d.kind}/${d.channel}`).sort()).toEqual(['CONFIRMATION/SMS', 'CONFIRMATION/VOICE', 'REMINDER/SMS']);
    const call = calls(drafts)[0];
    expect(call.toPhone).toBe(phone);
    expect(call.language).toBe('ne');
    expect(call.body).toContain('तपाईंको टेबल बुकिङ पक्का भएको छ');
    expect(call.body).toContain('Himalayan Bites');
    expect(call.body).not.toMatch(/[0-9]|रु|Rs/);
    expect(Array.isArray(call.segments)).toBe(true);
    expect(call.segments.find((s) => s.type === 'name').text).toBe('Himalayan Bites');
    expect(call.attempts).toBe(0);
    // A call is never due outside the 08:00-20:00 window.
    const time = call.sendAt.slice(11);
    expect(time >= '08:00:00' && time < '20:00:00').toBe(true);
  });

  test('changing the booking replaces the call; cancelling retires it', async () => {
    const reservation = await book();
    const first = calls(await ready(reservation.id))[0];

    await reservationService.modifyReservation(restaurant, reservation.id, { time: '20:00', partySize: 6 });
    const all = await draftsOf(reservation.id);
    expect(all.find((d) => d.id === first.id).status).toBe('SUPERSEDED');
    const changed = calls(all.filter((d) => d.status === 'READY'))[0];
    expect(changed.id).not.toBe(first.id);
    expect(changed.body).toContain('परिवर्तन गरिएको छ');
    expect(changed.segments.some((s) => s.id === 'num_6')).toBe(true);

    await reservationService.cancelReservation(restaurant, reservation.id);
    expect(await ready(reservation.id)).toHaveLength(0);
  });

  test('a retried request creates no second call', async () => {
    const idempotencyKey = key();
    const phone = uniquePhone();
    const date = nextDate();
    const first = await book({ customerPhone: phone, idempotencyKey, date });
    await book({ customerPhone: phone, idempotencyKey, date });
    expect(calls(await draftsOf(first.id))).toHaveLength(1);
  });

  test('a restaurant that has not switched calls on gets none', async () => {
    await setRestaurant({ confirmation_call_enabled: false });
    try {
      await reload();
      const reservation = await book();
      const drafts = await draftsOf(reservation.id);
      expect(calls(drafts)).toHaveLength(0);
      expect(drafts.length).toBeGreaterThan(0);
    } finally {
      await setRestaurant({ confirmation_call_enabled: true });
      await reload();
    }
  });

  test('in English the call is a plain sentence', async () => {
    await setRestaurant({ message_language: 'en' });
    try {
      await reload();
      const reservation = await book();
      const call = calls(await ready(reservation.id))[0];
      expect(call.body).toContain('Your table booking is confirmed');
      expect(call.language).toBe('en');
    } finally {
      await setRestaurant({ message_language: 'ne' });
      await reload();
    }
  });
});

describe('GET /restaurants/:id/messages shows calls', () => {
  test('staff can filter by channel and see the script and its clips', async () => {
    const reservation = await book();
    const res = await staff(request(app).get(`${base()}/messages`)).query({ channel: 'VOICE', status: 'READY' });
    expect(res.status).toBe(200);
    expect(res.body.messages.every((m) => m.channel === 'VOICE')).toBe(true);
    const mine = res.body.messages.find((m) => m.reservationId === reservation.id);
    expect(mine).toMatchObject({ kind: 'CONFIRMATION', status: 'READY', language: 'ne', attempts: 0, lastError: null });
    expect(mine.segments.length).toBeGreaterThan(5);

    const texts = await staff(request(app).get(`${base()}/messages`)).query({ channel: 'SMS', status: 'READY' });
    expect(texts.body.messages.every((m) => m.channel === 'SMS')).toBe(true);
    expect(texts.body.messages.some((m) => m.reservationId === reservation.id)).toBe(true);
  });

  test('rejects an unknown channel, and still keeps AI sessions out', async () => {
    expect((await staff(request(app).get(`${base()}/messages`)).query({ channel: 'FAX' })).status).toBe(400);
    const session = await request(app).post(`${base()}/sessions`).send({ customerPhone: uniquePhone() });
    const ai = await request(app).get(`${base()}/messages`).set('Authorization', `Bearer ${session.body.aiToken}`);
    expect(ai.status).toBe(403);
  });
});

describe('dispatching calls to a provider', () => {
  // The restaurant is in Asia/Kathmandu (UTC+5:45). 06:00 UTC is 11:45 there, inside the calling
  // window; 17:00 UTC is 22:45 there, outside it.
  const INSIDE_WINDOW = new Date('2026-06-01T06:00:00Z');
  const OUTSIDE_WINDOW = new Date('2026-06-01T17:00:00Z');

  const makeProvider = (behaviour) => {
    const sent = [];
    return {
      sent,
      name: 'fake',
      channels: ['VOICE'],
      async send(draft) {
        sent.push(draft);
        return behaviour ? behaviour(draft, sent.length) : { ok: true, providerRef: `ref-${sent.length}` };
      },
    };
  };

  /** A booking whose call is already due (its send_at moved into the past). */
  async function dueCall() {
    const reservation = await book();
    const call = calls(await ready(reservation.id))[0];
    await pool.query(`UPDATE message_drafts SET send_at = '2026-06-01 10:00:00' WHERE id = $1`, [call.id]);
    return { reservation, call };
  }
  const reread = async (reservationId, draftId) => (await draftsOf(reservationId)).find((d) => d.id === draftId);

  beforeEach(async () => {
    // Other tests in this file leave call drafts waiting; take them out so each test sees only its own.
    await pool.query(`UPDATE message_drafts SET status = 'SUPERSEDED' WHERE channel = 'VOICE' AND status IN ('READY', 'SENDING')`);
  });

  test('a due call is handed over once, marked sent, and never handed over again', async () => {
    const { reservation, call } = await dueCall();
    const provider = makeProvider();

    const first = await dispatchDue(provider, { now: INSIDE_WINDOW });
    expect(first).toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]).toMatchObject({ id: call.id, channel: 'VOICE', toPhone: call.toPhone, attempts: 1 });

    const stored = await reread(reservation.id, call.id);
    expect(stored).toMatchObject({ status: 'SENT', attempts: 1, providerRef: 'ref-1', lastError: null });
    expect(call.sentAt).toBeNull(); // not sent before the dispatcher ran
    expect(stored.sentAt).toBeTruthy(); // and stamped once the provider accepted it

    const second = await dispatchDue(provider, { now: INSIDE_WINDOW });
    expect(second.claimed).toBe(0);
    expect(provider.sent).toHaveLength(1);
  });

  test('two workers running at the same moment still place the call only once', async () => {
    await dueCall();
    const provider = makeProvider();
    const results = await Promise.all([
      dispatchDue(provider, { now: INSIDE_WINDOW }),
      dispatchDue(provider, { now: INSIDE_WINDOW }),
      dispatchDue(provider, { now: INSIDE_WINDOW }),
    ]);
    expect(results.reduce((n, r) => n + r.claimed, 0)).toBe(1);
    expect(provider.sent).toHaveLength(1);
  });

  test('a provider for calls never receives text messages', async () => {
    const { reservation } = await dueCall();
    await pool.query(`UPDATE message_drafts SET send_at = '2026-06-01 10:00:00' WHERE reservation_id = $1 AND channel = 'SMS'`, [reservation.id]);
    const provider = makeProvider();
    await dispatchDue(provider, { now: INSIDE_WINDOW });
    expect(provider.sent.every((d) => d.channel === 'VOICE')).toBe(true);
    const sms = (await draftsOf(reservation.id)).filter((d) => d.channel === 'SMS' && d.status === 'READY');
    expect(sms.length).toBeGreaterThan(0);
  });

  test('nothing is called outside the calling window, and a call that is not due yet waits', async () => {
    const { reservation, call } = await dueCall();
    const provider = makeProvider();
    expect((await dispatchDue(provider, { now: OUTSIDE_WINDOW })).claimed).toBe(0);
    expect((await reread(reservation.id, call.id)).status).toBe('READY');

    await pool.query(`UPDATE message_drafts SET send_at = '2026-06-01 15:00:00' WHERE id = $1`, [call.id]);
    expect((await dispatchDue(provider, { now: INSIDE_WINDOW })).claimed).toBe(0); // due at 15:00, it is 11:45
    expect(provider.sent).toHaveLength(0);
  });

  test('a booking that is no longer active is never called', async () => {
    const { reservation, call } = await dueCall();
    await pool.query(`UPDATE reservations SET status = 'CANCELLED' WHERE id = $1`, [reservation.id]);
    const provider = makeProvider();
    expect((await dispatchDue(provider, { now: INSIDE_WINDOW })).claimed).toBe(0);
    expect((await reread(reservation.id, call.id)).status).toBe('READY');
  });

  test('a failure the provider says is safe to retry is tried again after a delay, then gives up', async () => {
    const { reservation, call } = await dueCall();
    const provider = makeProvider(() => ({ ok: false, retryable: true, error: 'line busy' }));

    expect(await dispatchDue(provider, { now: INSIDE_WINDOW })).toEqual({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    let stored = await reread(reservation.id, call.id);
    expect(stored).toMatchObject({ status: 'READY', attempts: 1, lastError: 'line busy' });
    expect(stored.sendAt).toBe('2026-06-01 11:55:00'); // 11:45 local plus the 10 minute delay

    expect((await dispatchDue(provider, { now: new Date('2026-06-01T06:05:00Z') })).claimed).toBe(0); // 11:50, not yet
    expect((await dispatchDue(provider, { now: new Date('2026-06-01T06:10:00Z') })).retried).toBe(1); // 11:55
    expect((await dispatchDue(provider, { now: new Date('2026-06-01T06:25:00Z') })).failed).toBe(1); // third attempt is the last

    stored = await reread(reservation.id, call.id);
    expect(stored).toMatchObject({ status: 'FAILED', attempts: 3, lastError: 'line busy' });
    expect(provider.sent).toHaveLength(3);
  });

  test('a failure that is not retryable fails at once, and a provider that throws is not retried', async () => {
    const failing = await dueCall();
    const provider = makeProvider(() => ({ ok: false, retryable: false, error: 'number not reachable' }));
    expect(await dispatchDue(provider, { now: INSIDE_WINDOW })).toEqual({ claimed: 1, sent: 0, retried: 0, failed: 1 });
    expect(await reread(failing.reservation.id, failing.call.id)).toMatchObject({ status: 'FAILED', lastError: 'number not reachable' });

    await pool.query(`UPDATE message_drafts SET status = 'SUPERSEDED' WHERE channel = 'VOICE' AND status = 'READY'`);
    const crashing = await dueCall();
    const thrower = makeProvider(() => {
      throw new Error('socket hang up');
    });
    expect((await dispatchDue(thrower, { now: INSIDE_WINDOW })).failed).toBe(1);
    const stored = await reread(crashing.reservation.id, crashing.call.id);
    expect(stored.status).toBe('FAILED');
    expect(stored.lastError).toContain('outcome unknown');
    expect(stored.lastError).toContain('socket hang up');
    expect((await dispatchDue(thrower, { now: INSIDE_WINDOW })).claimed).toBe(0); // never called a second time
  });

  test('a call whose worker died stays SENDING and is never handed out again', async () => {
    const { reservation, call } = await dueCall();
    const claimed = await messageDraftRepository.claimDue({
      channels: ['VOICE'], now: INSIDE_WINDOW, limit: 10, windowStart: '08:00:00', windowEnd: '20:00:00',
    });
    expect(claimed.map((d) => d.id)).toContain(call.id);
    // The worker "dies" here: nothing marks it sent or failed.
    const provider = makeProvider();
    expect((await dispatchDue(provider, { now: INSIDE_WINDOW })).claimed).toBe(0);
    expect((await reread(reservation.id, call.id)).status).toBe('SENDING');
  });

  test('a provider must say what it can send', async () => {
    await expect(dispatchDue({ name: 'bad', send: async () => ({ ok: true }) })).rejects.toThrow(/channels/);
    await expect(dispatchDue(null)).rejects.toThrow(/provider/);
  });
});
