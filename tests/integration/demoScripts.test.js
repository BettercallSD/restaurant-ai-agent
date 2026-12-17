/** The two helper scripts that let you see automatic sending work on your own computer. */
const http = require('http');
const { pool } = require('../../src/db/pool');
const { setAutoSend } = require('../../scripts/setAutoSend');
const { createDemoN8n } = require('../../scripts/demoN8n');
const { createN8nProvider } = require('../../src/services/n8nProvider');

const created = [];
afterAll(async () => {
  for (const id of created) await pool.query('DELETE FROM restaurants WHERE id = $1', [id]).catch(() => {});
  await pool.end();
});

describe('npm run autosend', () => {
  const slug = `autosend-${Date.now()}`;
  let restaurantId;
  beforeAll(async () => {
    restaurantId = (await pool.query(`INSERT INTO restaurants (name, slug, timezone) VALUES ('Autosend Test', $1, 'Asia/Kathmandu') RETURNING id`, [slug])).rows[0].id;
    created.push(restaurantId);
  });
  const flag = async () => (await pool.query('SELECT auto_send_enabled FROM restaurants WHERE id = $1', [restaurantId])).rows[0].auto_send_enabled;
  const draft = async (bookingDate, { status = 'CONFIRMED', sendAt = '2000-01-01 00:00:00', channel = 'SMS', manual = false } = {}) => {
    const c = (await pool.query(`INSERT INTO customers (restaurant_id, phone) VALUES ($1, $2) RETURNING id`, [restaurantId, `+97798${Math.floor(Math.random() * 1e8)}`])).rows[0].id;
    const r = (await pool.query(`INSERT INTO reservations (restaurant_id, customer_id, party_size, reservation_date, reservation_time, status) VALUES ($1, $2, 2, $3, '19:00', $4) RETURNING id`, [restaurantId, c, bookingDate, status])).rows[0].id;
    await pool.query(
      `INSERT INTO message_drafts (restaurant_id, reservation_id, customer_id, kind, channel, to_phone, language, body, send_at, manual) VALUES ($1, $2, $3, 'CONFIRMATION', $4, '+9779800000001', 'en', 'hi', $5, $6)`,
      [restaurantId, r, c, channel, sendAt, manual]
    );
  };

  test('switches the flag on and off, and says so', async () => {
    expect(await flag()).toBe(false);
    expect(await setAutoSend({ slug, enabled: true }, pool)).toMatchObject({ found: true, name: 'Autosend Test', enabled: true });
    expect(await flag()).toBe(true);
    expect(await setAutoSend({ slug, enabled: false }, pool)).toMatchObject({ found: true, enabled: false });
    expect(await flag()).toBe(false);
  });

  test('counts only the texts that would really go out on the next round', async () => {
    await draft('2060-01-01'); // due, booking to come: counts
    await draft('2060-01-02'); // counts
    await draft('2060-01-03', { status: 'CANCELLED' }); // cancelled booking: no
    await draft('2020-01-01'); // booking already started: no
    await draft('2060-01-04', { sendAt: '2999-01-01 00:00:00' }); // not due yet: no
    await draft('2060-01-05', { channel: 'VOICE' }); // a call script: no
    const result = await setAutoSend({ slug, enabled: true }, pool);
    expect(result.waiting).toBe(2);
    await setAutoSend({ slug, enabled: false }, pool);
  });

  test('an unknown restaurant is reported, and nothing else changes', async () => {
    expect(await setAutoSend({ slug: 'no-such-restaurant', enabled: true }, pool)).toEqual({ found: false });
    expect(await flag()).toBe(false);
  });

  test('a restaurant slug cannot smuggle SQL', async () => {
    const result = await setAutoSend({ slug: `${slug}'; UPDATE restaurants SET auto_send_enabled = true; --`, enabled: true }, pool);
    expect(result).toEqual({ found: false });
    expect(await flag()).toBe(false);
  });
});

describe('npm run demo:n8n', () => {
  const SECRET = 'demo-secret-0123456789';
  let server;
  let lines;
  beforeEach(async () => {
    lines = [];
    server = createDemoN8n({ secret: SECRET, path: '/webhook/servora-messages', log: (l) => lines.push(l), now: () => new Date('2026-12-17T10:00:00Z') });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterEach(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const url = () => `http://127.0.0.1:${server.address().port}/webhook/servora-messages`;

  test("Servora's real n8n provider works against it: the message is printed and answered ok", async () => {
    const provider = createN8nProvider({ url: url(), secret: SECRET, timeoutMs: 2000 });
    const result = await provider.send({ id: 'abc-123', kind: 'CONFIRMATION', channel: 'SMS', toPhone: '+9779841234567', language: 'ne', body: 'नमस्ते test', restaurantId: 'r', reservationId: 'x', attempts: 1 });
    expect(result).toEqual({ ok: true, providerRef: 'demo-n8n:abc-123' });
    expect(lines.join('\n')).toMatch(/CONFIRMATION to \+9779841234567 \(ne\)/);
    expect(lines.join('\n')).toContain('नमस्ते test');
  });

  test('a wrong secret is refused and the console says why', async () => {
    const provider = createN8nProvider({ url: url(), secret: 'a-different-secret-1234', timeoutMs: 2000 });
    const result = await provider.send({ id: 'x', kind: 'CONFIRMATION', channel: 'SMS', toPhone: '+9779841234567', language: 'en', body: 'hi', attempts: 1 });
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(result.error).toMatch(/secret/);
    expect(lines.join('\n')).toMatch(/REFUSED: wrong secret/);
  });

  test('anything else is turned away: another path, another method, broken JSON, another event', async () => {
    const req = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { 'x-servora-secret': SECRET, 'Content-Type': 'application/json', ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      r.on('error', reject);
      r.end(body);
    });
    expect(await req('POST', '/somewhere/else', '{}')).toBe(404);
    expect(await req('GET', '/webhook/servora-messages')).toBe(404);
    expect(await req('POST', '/webhook/servora-messages', '{not json')).toBe(400);
    expect(await req('POST', '/webhook/servora-messages', JSON.stringify({ event: 'something.else' }))).toBe(400);
    expect(lines).toEqual([]);
  });
});
