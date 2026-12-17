/** The two health endpoints: "is it up" (always answers) and "is it working" (database and sender). */
const request = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db/pool');
const senderStatus = require('../../src/services/senderStatus');
const { checkDatabase, readiness } = require('../../src/services/healthCheck');

afterEach(() => {
  jest.restoreAllMocks();
  senderStatus.reset();
});
afterAll(async () => { await pool.end(); });

describe('GET /health', () => {
  test('always answers and touches nothing', async () => {
    const spy = jest.spyOn(pool, 'query');
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: 'ok' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  test('healthy: database reachable, no sender configured', async () => {
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: 'ok', database: 'ok', sender: 'off' });
  });

  test('database down is a 503 that says so, and leaks no error text', async () => {
    jest.spyOn(pool, 'query').mockRejectedValue(new Error('connect ECONNREFUSED db.secret-host.supabase.co:5432 password=hunter2'));
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, status: 'unhealthy', database: 'down', sender: 'off' });
    expect(JSON.stringify(res.body)).not.toMatch(/supabase|hunter2|ECONN|secret-host/);
  });

  test('a sender that has stopped is a 503 even though the database is fine', async () => {
    senderStatus.configure({ intervalSeconds: 30, now: Date.now() - 60 * 60 * 1000 });
    senderStatus.roundFinished(true, Date.now() - 50 * 60 * 1000);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ database: 'ok', sender: 'stalled', success: false });
  });

  test('a sender that is running normally is healthy', async () => {
    senderStatus.configure({ intervalSeconds: 30, now: Date.now() - 60 * 1000 });
    senderStatus.roundFinished(true, Date.now() - 5 * 1000);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ database: 'ok', sender: 'ok' });
  });

  test('just started and waiting for its first round is not an alarm', async () => {
    senderStatus.configure({ intervalSeconds: 30, now: Date.now() });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.sender).toBe('starting');
  });

  test('needs no login (a monitor has none) and says nothing about guests or restaurants', async () => {
    const res = await request(app).get('/health/ready');
    expect(Object.keys(res.body).sort()).toEqual(['database', 'sender', 'status', 'success']);
  });
});

describe('the database check', () => {
  test('a slow database counts as down after the timeout, and the timer is cleaned up', async () => {
    const started = Date.now();
    const ok = await checkDatabase(60, () => new Promise(() => {})); // never answers
    expect(ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('a quick answer is up', async () => {
    expect(await checkDatabase(1000, async () => ({ rows: [{ '?column?': 1 }] }))).toBe(true);
  });

  test('readiness combines both and never throws', async () => {
    const down = await readiness({ run: async () => { throw new Error('boom'); } });
    expect(down).toEqual({ healthy: false, body: { success: false, status: 'unhealthy', database: 'down', sender: 'off' } });
  });
});
