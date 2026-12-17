const { containsNul, rejectNullChars } = require('../../src/middleware/rejectNullChars');

describe('containsNul', () => {
  test('finds a NUL anywhere in a request', () => {
    expect(containsNul('a\u0000b')).toBe(true);
    expect(containsNul({ customer: { name: 'a\u0000' } })).toBe(true);
    expect(containsNul({ items: [{ note: ['x', 'y\u0000'] }] })).toBe(true);
    expect(containsNul({ ['k\u0000']: 'v' })).toBe(true);
  });

  test('leaves ordinary text alone, including newlines, tabs and Nepali', () => {
    expect(containsNul('line one\nline two\ttabbed')).toBe(false);
    expect(containsNul({ name: 'सौरभ', n: 5, ok: true, nothing: null, list: [1, 2] })).toBe(false);
    expect(containsNul(undefined)).toBe(false);
  });
});

describe('rejectNullChars', () => {
  const run = (req) => {
    const next = jest.fn();
    rejectNullChars({ body: {}, query: {}, params: {}, ...req }, {}, next);
    return next.mock.calls[0][0];
  };

  test('passes a clean request on', () => {
    expect(run({ body: { name: 'Sharma' } })).toBeUndefined();
  });

  test('turns a NUL in the body, query or params into a 400', () => {
    for (const req of [{ body: { a: '\u0000' } }, { query: { q: '\u0000' } }, { params: { id: '\u0000' } }]) {
      const err = run(req);
      expect(err).toBeDefined();
      expect(err.statusCode).toBe(400);
    }
  });
});
