const http = require('http');

/**
 * A tiny stand-in for an n8n webhook, for tests. `behave` decides each answer:
 *   (req, body) => ({ status, json?, text?, headers?, delayMs? })
 * Every request it receives is kept in `requests`.
 */
async function startFakeN8n(behave = () => ({ status: 200, json: { ok: true, providerRef: 'fake-1' } })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw, body });
      const answer = await behave(req, body, requests.length);
      if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
      if (res.destroyed) return;
      res.writeHead(answer.status ?? 200, { 'Content-Type': answer.json ? 'application/json' : 'text/plain', ...(answer.headers || {}) });
      res.end(answer.json ? JSON.stringify(answer.json) : answer.text ?? '');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/webhook/servora`,
    port,
    requests,
    behave: (fn) => { behave = fn; },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

module.exports = { startFakeN8n };
