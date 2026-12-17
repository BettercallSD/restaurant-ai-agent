const { createN8nProvider, assertUsableUrl } = require('../../src/services/n8nProvider');
const { startFakeN8n } = require('../helpers/fakeN8n');

const SECRET = 'a-long-shared-secret-123';
const draft = {
  id: '11111111-1111-4111-8111-111111111111',
  restaurantId: '22222222-2222-4222-8222-222222222222',
  reservationId: '33333333-3333-4333-8333-333333333333',
  kind: 'CONFIRMATION',
  channel: 'SMS',
  toPhone: '+9779841234567',
  language: 'ne',
  body: 'नमस्ते, Himalayan Bites मा तपाईंको booking भएको छ',
  attempts: 1,
};

let n8n;
afterEach(async () => { if (n8n) await n8n.close(); n8n = null; });
const provider = (extra = {}) => createN8nProvider({ url: n8n.url, secret: SECRET, timeoutMs: 1500, ...extra });

describe('what is sent', () => {
  test('one POST with the message, the secret in a header, and a repeat-safe id', async () => {
    n8n = await startFakeN8n();
    await provider().send(draft);
    expect(n8n.requests).toHaveLength(1);
    const [req] = n8n.requests;
    expect(req.method).toBe('POST');
    expect(req.headers['x-servora-secret']).toBe(SECRET);
    expect(req.headers['idempotency-key']).toBe(draft.id);
    expect(req.headers['content-type']).toMatch(/application\/json/);
    expect(req.body).toEqual({
      event: 'message.send', messageId: draft.id, kind: 'CONFIRMATION', channel: 'SMS', to: draft.toPhone,
      language: 'ne', text: draft.body, restaurantId: draft.restaurantId, reservationId: draft.reservationId, attempt: 1,
    });
  });

  test('the secret is never in the body', async () => {
    n8n = await startFakeN8n();
    await provider().send(draft);
    expect(n8n.requests[0].raw).not.toContain(SECRET);
  });

  test('it only takes text messages, not calls', () => {
    n8n = null;
    expect(createN8nProvider({ url: 'https://n8n.example.com/webhook/x', secret: SECRET }).channels).toEqual(['SMS']);
  });
});

describe('what the workflow answers', () => {
  test('{ ok: true } is sent, and keeps the reference it gives', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true, providerRef: 'sparrow-8841' } }));
    expect(await provider().send(draft)).toEqual({ ok: true, providerRef: 'sparrow-8841' });
  });

  test('{ ok: true } with no reference is still sent', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true } }));
    expect(await provider().send(draft)).toEqual({ ok: true, providerRef: null });
  });

  test('{ ok: false } is a failure, retried only when the workflow says it is safe', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: false, error: 'number not reachable' } }));
    expect(await provider().send(draft)).toEqual({ ok: false, retryable: false, error: 'number not reachable' });
    n8n.behave(() => ({ status: 200, json: { ok: false, error: 'provider busy', retryable: true } }));
    expect(await provider().send(draft)).toEqual({ ok: false, retryable: true, error: 'provider busy' });
  });

  test.each([
    ['"Workflow was started" (no Respond to Webhook node)', { status: 200, json: { message: 'Workflow was started' } }],
    ['plain text', { status: 200, text: 'OK' }],
    ['an empty body', { status: 200, text: '' }],
    ['ok as a string', { status: 200, json: { ok: 'true' } }],
    ['a JSON array', { status: 200, json: [{ ok: true }] }],
  ])('%s is NOT called sent, and says how to fix it', async (_label, answer) => {
    n8n = await startFakeN8n(() => answer);
    const result = await provider().send(draft);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.error).toMatch(/Respond to Webhook/);
  });

  test('a very long error is cut short and cannot smuggle in line breaks', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: false, error: `bad\n\n${'x'.repeat(5000)}` } }));
    const result = await provider().send(draft);
    expect(result.error.length).toBeLessThanOrEqual(200);
    expect(result.error).not.toMatch(/\n/);
  });
});

describe('when something goes wrong', () => {
  test.each([[401], [403]])('HTTP %i says the secret is wrong, and is not retried', async (status) => {
    n8n = await startFakeN8n(() => ({ status, text: 'no' }));
    const r = await provider().send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(r.error).toMatch(/secret/);
  });

  test('HTTP 404 says to use the Production URL and activate the workflow', async () => {
    n8n = await startFakeN8n(() => ({ status: 404, text: 'not registered' }));
    const r = await provider().send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(r.error).toMatch(/Production URL.*activated/);
  });

  test.each([[503], [429]])('HTTP %i is safe to try again later', async (status) => {
    n8n = await startFakeN8n(() => ({ status, text: 'busy' }));
    expect(await provider().send(draft)).toMatchObject({ ok: false, retryable: true });
  });

  test.each([[500], [502], [504], [400], [422]])('HTTP %i is NOT retried: it may already have been sent', async (status) => {
    n8n = await startFakeN8n(() => ({ status, text: 'x' }));
    const r = await provider().send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(r.error).toMatch(/check whether it was sent/);
  });

  test('a redirect is not followed, so the secret never goes to another address', async () => {
    const elsewhere = await startFakeN8n();
    n8n = await startFakeN8n(() => ({ status: 302, headers: { Location: elsewhere.url } }));
    const r = await provider().send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(r.error).toMatch(/redirected/);
    expect(elsewhere.requests).toHaveLength(0);
    await elsewhere.close();
  });

  test('no answer in time is NOT retried: the message may have gone out', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true }, delayMs: 600 }));
    const r = await provider({ timeoutMs: 150 }).send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect(r.error).toMatch(/did not answer.*check whether it was sent/);
  });

  test('a server that is not there at all is safe to try again', async () => {
    n8n = await startFakeN8n();
    const url = n8n.url;
    await n8n.close();
    n8n = null;
    const r = await createN8nProvider({ url, secret: SECRET, timeoutMs: 1500 }).send(draft);
    expect(r).toMatchObject({ ok: false, retryable: true });
    expect(r.error).toMatch(/could not reach n8n/);
  });

  test('a connection dropped mid-request is NOT retried', async () => {
    n8n = await startFakeN8n(() => ({ status: 200, json: { ok: true }, delayMs: 50 }));
    // Make the server kill the socket instead of answering.
    n8n.behave((req) => { req.socket.destroy(); return { status: 200, delayMs: 10 }; });
    const r = await provider().send(draft);
    expect(r).toMatchObject({ ok: false, retryable: false });
  });

  test('no failure ever contains the phone number, the message text or the secret', async () => {
    const answers = [
      { status: 500, text: draft.toPhone + draft.body },
      { status: 401, text: SECRET },
      { status: 200, text: draft.toPhone },
      { status: 404, text: draft.body },
    ];
    for (const answer of answers) {
      n8n = await startFakeN8n(() => answer);
      const text = JSON.stringify(await provider().send(draft));
      expect(text).not.toContain(draft.toPhone);
      expect(text).not.toContain(draft.body);
      expect(text).not.toContain(SECRET);
      await n8n.close();
      n8n = null;
    }
  });
});

describe('the settings it accepts', () => {
  test('https anywhere, http only for this machine', () => {
    expect(() => assertUsableUrl('https://n8n.example.com/webhook/abc')).not.toThrow();
    expect(() => assertUsableUrl('http://localhost:5678/webhook/abc')).not.toThrow();
    expect(() => assertUsableUrl('http://127.0.0.1:5678/webhook/abc')).not.toThrow();
    expect(() => assertUsableUrl('http://n8n.example.com/webhook/abc')).toThrow(/https/);
    expect(() => assertUsableUrl('ftp://n8n.example.com/x')).toThrow(/https/);
    expect(() => assertUsableUrl('not a url')).toThrow(/valid URL/);
    expect(() => assertUsableUrl('http://localhost.evil.com/x')).toThrow(/https/);
  });

  test('a short or missing secret is refused', () => {
    expect(() => createN8nProvider({ url: 'https://n8n.example.com/x', secret: 'short' })).toThrow(/16 characters/);
    expect(() => createN8nProvider({ url: 'https://n8n.example.com/x' })).toThrow(/16 characters/);
  });
});
