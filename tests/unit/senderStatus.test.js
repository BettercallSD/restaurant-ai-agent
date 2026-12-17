const status = require('../../src/services/senderStatus');

beforeEach(() => status.reset());

const T0 = 1_000_000_000_000;
const s = (n) => n * 1000;

test('with no n8n configured there is nothing to watch', () => {
  expect(status.getStatus(T0)).toBe('off');
});

test('just started: waiting for the first round, then ok once a round finishes', () => {
  status.configure({ intervalSeconds: 30, now: T0 });
  expect(status.getStatus(T0 + s(10))).toBe('starting');
  status.roundStarted(T0 + s(35));
  status.roundFinished(true, T0 + s(36));
  expect(status.getStatus(T0 + s(40))).toBe('ok');
});

test('a first round that never finishes is stalled once the allowance has passed', () => {
  status.configure({ intervalSeconds: 30, now: T0 });
  expect(status.getStatus(T0 + s(30 * 3 + 120 - 1))).toBe('starting');
  expect(status.getStatus(T0 + s(30 * 3 + 120 + 1))).toBe('stalled');
});

test('rounds that stop finishing are reported as stalled, and recover when they resume', () => {
  status.configure({ intervalSeconds: 30, now: T0 });
  status.roundFinished(true, T0 + s(30));
  expect(status.getStatus(T0 + s(30 + 200))).toBe('ok');
  expect(status.getStatus(T0 + s(30 + 400))).toBe('stalled');
  status.roundFinished(true, T0 + s(30 + 410));
  expect(status.getStatus(T0 + s(30 + 420))).toBe('ok');
});

test('a failing round is reported as failing, not ok', () => {
  status.configure({ intervalSeconds: 30, now: T0 });
  status.roundFinished(false, T0 + s(30));
  expect(status.getStatus(T0 + s(40))).toBe('failing');
  status.roundFinished(true, T0 + s(60));
  expect(status.getStatus(T0 + s(70))).toBe('ok');
});

test('a slow round (a sleepy n8n) is not called stalled while it is still working', () => {
  status.configure({ intervalSeconds: 30, now: T0 });
  status.roundFinished(true, T0 + s(30));
  status.roundStarted(T0 + s(60));
  expect(status.getStatus(T0 + s(60 + 300))).toBe('ok'); // five minutes into a round
  expect(status.getStatus(T0 + s(60 + 14 * 60))).toBe('ok');
  expect(status.getStatus(T0 + s(60 + 16 * 60))).toBe('stalled'); // stuck for over 15 minutes
});
