/** The n8n settings: off when empty, and a half-set configuration stops the app with a clear message. */
const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://u:p@localhost:5432/x',
  JWT_SECRET: 'j'.repeat(20),
  AI_SESSION_SECRET: 'a'.repeat(20),
};

function load(extra) {
  const saved = { ...process.env };
  for (const key of ['N8N_WEBHOOK_URL', 'N8N_WEBHOOK_SECRET', 'N8N_TIMEOUT_MS', 'NOTIFY_INTERVAL_SECONDS']) delete process.env[key];
  Object.assign(process.env, baseEnv, extra);
  const exit = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    let env = null;
    let exited = false;
    jest.isolateModules(() => {
      try { env = require('../../src/config/env'); } catch { exited = true; }
    });
    return { env, exited, errors: errors.mock.calls.flat().map((x) => JSON.stringify(x)).join(' ') };
  } finally {
    exit.mockRestore();
    errors.mockRestore();
    process.env = saved;
  }
}

describe('automatic sending settings', () => {
  test('with nothing set, automatic sending is off and the defaults are sensible', () => {
    const { env } = load({});
    expect(env.N8N_WEBHOOK_URL).toBeUndefined();
    expect(env.N8N_TIMEOUT_MS).toBe(15000);
    expect(env.NOTIFY_INTERVAL_SECONDS).toBe(30);
  });

  test('an empty value (as in a copied .env.example) counts as off, not as an error', () => {
    const { env, exited } = load({ N8N_WEBHOOK_URL: '', N8N_WEBHOOK_SECRET: '' });
    expect(exited).toBe(false);
    expect(env.N8N_WEBHOOK_URL).toBeUndefined();
  });

  test('a URL and a secret turn it on', () => {
    const { env } = load({ N8N_WEBHOOK_URL: 'https://n8n.example.com/webhook/abc', N8N_WEBHOOK_SECRET: 's'.repeat(20), N8N_TIMEOUT_MS: '20000', NOTIFY_INTERVAL_SECONDS: '60' });
    expect(env).toMatchObject({ N8N_WEBHOOK_URL: 'https://n8n.example.com/webhook/abc', N8N_TIMEOUT_MS: 20000, NOTIFY_INTERVAL_SECONDS: 60 });
  });

  test.each([
    ['a URL with no secret', { N8N_WEBHOOK_URL: 'https://n8n.example.com/x' }, /N8N_WEBHOOK_SECRET/],
    ['a short secret', { N8N_WEBHOOK_URL: 'https://n8n.example.com/x', N8N_WEBHOOK_SECRET: 'short' }, /16 characters/],
    ['something that is not a URL', { N8N_WEBHOOK_URL: 'n8n.example.com', N8N_WEBHOOK_SECRET: 's'.repeat(20) }, /full URL/],
    ['a timeout of 10 minutes', { N8N_TIMEOUT_MS: '600000' }, /N8N_TIMEOUT_MS/],
    ['checking every second', { NOTIFY_INTERVAL_SECONDS: '1' }, /NOTIFY_INTERVAL_SECONDS/],
  ])('%s stops the app with a message that names the setting', (_label, extra, message) => {
    const { exited, errors } = load(extra);
    expect(exited).toBe(true);
    expect(errors).toMatch(message);
  });
});
