/**
 * A stand-in for the n8n workflow, running on your own computer, so you can watch Servora's
 * automatic sending work WITHOUT an n8n account. It behaves like the "dry run" workflow in
 * integrations/n8n/: it checks the secret, prints each message it is handed, and answers
 * { "ok": true }. Nothing is sent anywhere. Your real n8n replaces it later.
 *
 *   1. In .env set (any secret of 16+ characters; the address must be localhost):
 *        N8N_WEBHOOK_URL=http://localhost:5678/webhook/servora-messages
 *        N8N_WEBHOOK_SECRET=any-long-secret-you-like
 *   2. npm run demo:n8n        (leave it running; it prints each message as it arrives)
 *   3. npm run dev             (in another window)
 *   4. npm run autosend -- on  (switch it on for the sample restaurant)
 */
const http = require('http');

const MAX_BODY = 20000;

function createDemoN8n({ secret, path, log = console.log, now = () => new Date() }) {
  return http.createServer((req, res) => {
    const reply = (status, json) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.method !== 'POST' || req.url.split('?')[0] !== path) return reply(404, { message: 'no such webhook' });
    if (req.headers['x-servora-secret'] !== secret) {
      log(`[${now().toLocaleTimeString()}] REFUSED: wrong secret (check N8N_WEBHOOK_SECRET)`);
      return reply(403, { message: 'Authorization data is wrong' });
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY) req.destroy();
    });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch { return reply(400, { ok: false, error: 'not JSON' }); }
      if (!body || body.event !== 'message.send') return reply(400, { ok: false, error: 'unexpected event' });
      log(`[${now().toLocaleTimeString()}] ${body.kind} to ${body.to} (${body.language}) ->\n    ${body.text}`);
      reply(200, { ok: true, providerRef: `demo-n8n:${body.messageId}` });
    });
  });
}

module.exports = { createDemoN8n };

if (require.main === module) {
  require('dotenv').config();
  const { N8N_WEBHOOK_URL: url, N8N_WEBHOOK_SECRET: secret } = process.env;
  const fail = (message) => { console.error(message); process.exit(1); };
  if (!url || !secret) fail('Set N8N_WEBHOOK_URL and N8N_WEBHOOK_SECRET in .env first (see the top of scripts/demoN8n.js).');
  const target = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(target.hostname)) {
    fail(`N8N_WEBHOOK_URL points at ${target.hostname}. The stand-in only runs on this computer: use http://localhost:5678/webhook/servora-messages for this demo.`);
  }
  const server = createDemoN8n({ secret, path: target.pathname });
  server.listen(Number(target.port) || 80, target.hostname === 'localhost' ? '127.0.0.1' : target.hostname, () => {
    console.log(`Stand-in n8n listening on ${url}\nIt only prints what Servora hands it and answers "ok". Nothing is sent anywhere. Ctrl+C to stop.\n`);
  });
  server.on('error', (err) => fail(err.code === 'EADDRINUSE' ? `Port ${target.port} is already in use: stop whatever is using it, or change the port in N8N_WEBHOOK_URL.` : err.message));
}
