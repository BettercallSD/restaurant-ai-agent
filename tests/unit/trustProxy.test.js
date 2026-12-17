const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost:5432/x', JWT_SECRET: 'j'.repeat(20), AI_SESSION_SECRET: 'a'.repeat(20) };

function appWith(extra) {
  const saved = { ...process.env };
  delete process.env.TRUST_PROXY;
  Object.assign(process.env, base, extra);
  let app;
  jest.isolateModules(() => { app = require('../../src/app'); });
  process.env = saved;
  return app;
}

test('by default the app does not trust forwarded addresses', () => {
  expect(appWith({}).get('trust proxy')).toBe(false);
});

test('TRUST_PROXY=1 trusts one proxy, so each visitor gets their own rate limit', () => {
  expect(appWith({ TRUST_PROXY: '1' }).get('trust proxy')).toBe(1);
});
