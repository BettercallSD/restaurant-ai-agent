/**
 * Automatic sending through an n8n workflow, end to end against a real database and a stand-in
 * n8n server: who is allowed to be messaged, that nobody is messaged twice, and that nothing goes
 * out for a restaurant that has not switched it on.
 */
const { pool } = require('../../src/db/pool');
const messageDraftRepository = require('../../src/repositories/messageDraftRepository');
const { dispatchDue } = require('../../src/services/notificationDispatcher');
const { createN8nProvider } = require('../../src/services/n8nProvider');
const { startScheduler } = require('../../src/services/notificationScheduler');
const { startFakeN8n } = require('../helpers/fakeN8n');

const SECRET = 'a-long-shared-secret-123';
const created = [];
let n8n;
let seq = 0;

afterEach(async () => {
  if (n8n) await n8n.close();
  n8n = null;
});
afterAll(async () => {
  for (const id of created) await pool.query('DELETE FROM restaurants WHERE id = $1', [id]).catch(() => {});
  await pool.end();
});

const provider = (extra = {}) => createN8nProvider({ url: n8n.url, secret: SECRET, timeoutMs: 1500, ...extra });
const round = (p, extra = {}) => dispatchDue(p, { onlyEnabled: true, ...extra });

async function restaurant({ enabled = true } = {}) {
  const r = await pool.query(
    `INSERT INTO restaurants (name, slug, timezone, auto_send_enabled) VALUES ('Send Test', $1, 'Asia/Kathmandu', $2) RETURNING id`,
    [`send-test-${Date.now()}-${seq++}`, enabled]
  );
  created.push(r.rows[0].id);
  return r.rows[0].id;
}

/** A confirmation text that is due now, for a booking in the far future (or another day / status). */
async function text(restaurantId, { bookingDate = '2060-06-01', bookingStatus = 'CONFIRMED', channel = 'SMS', manual = false, kind = 'CONFIRMATION' } = {}) {
  const customer = await pool.query(`INSERT INTO customers (restaurant_id, phone, name) VALUES ($1, $2, 'Guest') RETURNING id`, [restaurantId, `+9779${String(Date.now()).slice(-7)}${seq++}`.slice(0, 15)]);
  const customerId = customer.rows[0].id;
  let reservationId = null;
  if (!manual) {
    reservationId = (
      await pool.query(
        `INSERT INTO reservations (restaurant_id, customer_id, party_size, reservation_date, reservation_time, status) VALUES ($1, $2, 2, $3, '19:00', $4) RETURNING id`,
        [restaurantId, customerId, bookingDate, bookingStatus]
      )
    ).rows[0].id;
  }
  const draft = await pool.query(
    `INSERT INTO message_drafts (restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body, send_at, manual)
     VALUES ($1, $2, $3, $4, $5, '+9779800000001', 'en', 'Your table is confirmed', '2000-01-01 00:00:00', $6) RETURNING id`,
    [restaurantId, reservationId, customerId, manual ? 'DISPATCHED' : kind, channel, manual]
  );
  return draft.rows[0].id;
}
const row = async (id) => (await pool.query('SELECT status, attempts, provider_ref, last_error, sent_at, send_at::text FROM message_drafts WHERE id = $1', [id])).rows[0];

describe('who gets messaged', () => {
  test('a restaurant that switched it on: the text goes out once, and is never sent again', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true, providerRef: 'sms-77' } }));
    const id = await text(await restaurant());
    const first = await round(provider());
    expect(first).toMatchObject({ claimed: 1, sent: 1, retried: 0, failed: 0 });
    expect(await row(id)).toMatchObject({ status: 'SENT', attempts: 1, provider_ref: 'sms-77', last_error: null });
    expect((await row(id)).sent_at).toBeTruthy();
    expect(n8n.requests).toHaveLength(1);
    expect(n8n.requests[0].body.messageId).toBe(id);

    await round(provider());
    await round(provider());
    expect(n8n.requests).toHaveLength(1); // still just the one
  });

  test('a restaurant that has NOT switched it on is never messaged', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant({ enabled: false }));
    const result = await round(provider());
    expect(result.claimed).toBe(0);
    expect(n8n.requests).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: 'READY', attempts: 0 });
  });

  test('in one round, only the restaurant that opted in is messaged', async () => {
    n8n = await startFakeN8n();
    const on = await text(await restaurant({ enabled: true }));
    const off = await text(await restaurant({ enabled: false }));
    await round(provider());
    expect((await row(on)).status).toBe('SENT');
    expect((await row(off)).status).toBe('READY');
    expect(n8n.requests.map((r) => r.body.messageId)).toEqual([on]);
  });

  test('switching it on later sends what was waiting; switching it off stops it', async () => {
    n8n = await startFakeN8n();
    const rid = await restaurant({ enabled: false });
    const id = await text(rid);
    await round(provider());
    expect((await row(id)).status).toBe('READY');
    await pool.query('UPDATE restaurants SET auto_send_enabled = true WHERE id = $1', [rid]);
    await round(provider());
    expect((await row(id)).status).toBe('SENT');
    const later = await text(rid);
    await pool.query('UPDATE restaurants SET auto_send_enabled = false WHERE id = $1', [rid]);
    await round(provider());
    expect((await row(later)).status).toBe('READY');
  });

  test('without the flag option the dispatcher behaves as before (the existing tests rely on this)', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant({ enabled: false }));
    const result = await dispatchDue(provider());
    expect(result).not.toHaveProperty('expired');
    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect((await row(id)).status).toBe('SENT');
  });
});

describe('what is never sent', () => {
  test('a message about a booking that has already started is retired, not sent', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant(), { bookingDate: '2020-01-01' });
    const result = await round(provider());
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect(n8n.requests).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: 'SUPERSEDED', last_error: 'Not sent: the booking had already started' });
  });

  test('even without the opt-in option, a booking that has started is never messaged (the claim query checks it too)', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant({ enabled: false }), { bookingDate: '2020-01-01' });
    await dispatchDue(provider()); // no onlyEnabled: the expiry step does not run, only the claim query's own check
    expect(n8n.requests.some((r) => r.body.messageId === id)).toBe(false);
    expect(await row(id)).toMatchObject({ status: 'READY', attempts: 0 });
  });

  test('a cancelled or finished booking is not messaged', async () => {
    n8n = await startFakeN8n();
    const rid = await restaurant();
    const cancelled = await text(rid, { bookingStatus: 'CANCELLED' });
    const done = await text(rid, { bookingStatus: 'COMPLETED' });
    await round(provider());
    expect(n8n.requests).toHaveLength(0);
    expect((await row(cancelled)).status).toBe('READY');
    expect((await row(done)).status).toBe('READY');
  });

  test('a quick notice written by staff is never picked up by the sender', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant(), { manual: true });
    await round(provider());
    expect(n8n.requests).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: 'READY', attempts: 0 });
  });

  test('a call script is not handed to a text provider', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant(), { channel: 'VOICE' });
    await round(provider());
    expect(n8n.requests).toHaveLength(0);
    expect((await row(id)).status).toBe('READY');
  });

  test('a future booking in another restaurant never makes the sender touch a disabled one', async () => {
    n8n = await startFakeN8n();
    const off = await restaurant({ enabled: false });
    const stale = await text(off, { bookingDate: '2020-01-01' });
    await round(provider());
    expect((await row(stale)).status).toBe('READY'); // not even retired: it did not opt in
  });
});

describe('when n8n has a problem', () => {
  test('a busy n8n (503) is tried again later, then sent', async () => {
    n8n = await startFakeN8n((req, body, count) => (count === 1 ? { status: 503, text: 'waking up' } : { status: 200, json: { ok: true } }));
    const id = await text(await restaurant());
    const first = await round(provider());
    expect(first).toMatchObject({ claimed: 1, sent: 0, retried: 1, failed: 0 });
    expect(await row(id)).toMatchObject({ status: 'READY', attempts: 1 });
    const tooSoon = await round(provider(), { now: new Date() });
    expect(tooSoon.claimed).toBe(0); // the retry waits
    const later = await round(provider(), { now: new Date(Date.now() + 11 * 60 * 1000) });
    expect(later).toMatchObject({ claimed: 1, sent: 1 });
    expect((await row(id)).status).toBe('SENT');
    expect(n8n.requests).toHaveLength(2);
  });

  test('it gives up after three tries', async () => {
    n8n = await startFakeN8n(() => ({ status: 503, text: 'down' }));
    const id = await text(await restaurant());
    let clock = Date.now();
    for (let i = 0; i < 6; i += 1) {
      await round(provider(), { now: new Date(clock) });
      clock += 11 * 60 * 1000;
    }
    expect(await row(id)).toMatchObject({ status: 'FAILED', attempts: 3 });
    expect(n8n.requests).toHaveLength(3);
  });

  test('a message n8n may already have sent is marked failed and never sent a second time', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true }, delayMs: 500 }));
    const id = await text(await restaurant());
    const result = await round(provider({ timeoutMs: 100 }));
    expect(result).toMatchObject({ claimed: 1, sent: 0, failed: 1 });
    expect(await row(id)).toMatchObject({ status: 'FAILED' });
    expect((await row(id)).last_error).toMatch(/check whether it was sent/);
    await round(provider(), { now: new Date(Date.now() + 60 * 60 * 1000) });
    await round(provider(), { now: new Date(Date.now() + 120 * 60 * 1000) });
    expect(n8n.requests).toHaveLength(1);
  });

  test('a wrong secret is a failure with a clear reason the dashboard can show', async () => {
    n8n = await startFakeN8n(() => ({ status: 403, text: 'Authorization data is wrong' }));
    const id = await text(await restaurant());
    await round(provider());
    expect(await row(id)).toMatchObject({ status: 'FAILED' });
    expect((await row(id)).last_error).toMatch(/secret/);
  });

  test('n8n down for a moment: retried, and the text is not lost', async () => {
    n8n = await startFakeN8n();
    const url = n8n.url;
    await n8n.close();
    n8n = null;
    const id = await text(await restaurant());
    const result = await round(createN8nProvider({ url, secret: SECRET, timeoutMs: 1500 }));
    expect(result).toMatchObject({ claimed: 1, retried: 1, failed: 0 });
    expect((await row(id)).status).toBe('READY');
  });
});

describe('two senders at once', () => {
  test('the same text is handed over only once', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true }, delayMs: 100 }));
    const id = await text(await restaurant());
    const results = await Promise.all([round(provider()), round(provider()), round(provider())]);
    expect(results.reduce((sum, r) => sum + r.sent, 0)).toBe(1);
    expect(n8n.requests.filter((r) => r.body.messageId === id)).toHaveLength(1);
  });
});

describe('the scheduler', () => {
  const quietLogger = { error: jest.fn(), info: jest.fn() };

  test('runs rounds on a timer, always with the safety option on', async () => {
    const calls = [];
    const scheduler = startScheduler({
      provider: {}, intervalSeconds: 0.05, firstRunDelaySeconds: 0.01, logger: quietLogger,
      dispatch: async (p, options) => { calls.push(options); },
    });
    await new Promise((r) => setTimeout(r, 300));
    await scheduler.stop();
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.every((o) => o.onlyEnabled === true)).toBe(true);
  });

  test('never runs two rounds at the same time', async () => {
    let active = 0;
    let peak = 0;
    const scheduler = startScheduler({
      provider: {}, intervalSeconds: 0.01, firstRunDelaySeconds: 0.01, logger: quietLogger,
      dispatch: async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 80)); active -= 1; },
    });
    await new Promise((r) => setTimeout(r, 400));
    await scheduler.stop();
    expect(peak).toBe(1);
  });

  test('a failing round is logged and the schedule carries on', async () => {
    let count = 0;
    const logger = { error: jest.fn(), info: jest.fn() };
    const scheduler = startScheduler({
      provider: {}, intervalSeconds: 0.03, firstRunDelaySeconds: 0.01, logger,
      dispatch: async () => { count += 1; if (count === 1) throw new Error('database blip'); },
    });
    await new Promise((r) => setTimeout(r, 300));
    await scheduler.stop();
    expect(count).toBeGreaterThanOrEqual(3);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).toContain('database blip');
  });

  test('stop() waits for a round that is running and then stops for good', async () => {
    let finished = false;
    let count = 0;
    const scheduler = startScheduler({
      provider: {}, intervalSeconds: 0.01, firstRunDelaySeconds: 0.01, logger: quietLogger,
      dispatch: async () => { count += 1; await new Promise((r) => setTimeout(r, 150)); finished = true; },
    });
    await new Promise((r) => setTimeout(r, 60));
    await scheduler.stop();
    expect(finished).toBe(true);
    const after = count;
    await new Promise((r) => setTimeout(r, 200));
    expect(count).toBe(after);
  });

  test('it reports each round to the health tracker, so a monitor can see it is alive (and when it is not)', async () => {
    const events = [];
    const status = { roundStarted: () => events.push('start'), roundFinished: (ok) => events.push(ok ? 'ok' : 'failed') };
    let count = 0;
    const scheduler = startScheduler({
      provider: {}, intervalSeconds: 0.03, firstRunDelaySeconds: 0.01, logger: quietLogger, status,
      dispatch: async () => { count += 1; if (count === 2) throw new Error('blip'); },
    });
    await new Promise((r) => setTimeout(r, 250));
    await scheduler.stop();
    expect(events.slice(0, 6)).toEqual(['start', 'ok', 'start', 'failed', 'start', 'ok']);
  });

  test('a real round through the scheduler sends a due text', async () => {
    n8n = await startFakeN8n();
    const id = await text(await restaurant());
    const scheduler = startScheduler({ provider: provider(), intervalSeconds: 60, firstRunDelaySeconds: 60, logger: quietLogger });
    const result = await scheduler.runOnce();
    await scheduler.stop();
    expect(result.sent).toBeGreaterThanOrEqual(1);
    expect((await row(id)).status).toBe('SENT');
  });
});
