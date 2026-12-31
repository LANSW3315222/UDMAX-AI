'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { SeppiaCore } = require('./core');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function startPreviewServer({ port = 5173, dataDir, host } = {}) {
  const bindHost = host || process.env.HOST || '127.0.0.1';
  const resolvedDataDir = dataDir || process.env.UDMAX_DATA_DIR || undefined;
  const rendererDir = path.join(__dirname, '..', 'renderer');
  const core = new SeppiaCore({ dataDir: resolvedDataDir });
  const sseClients = new Set();

  core.on('push', (msg) => {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch (_) {}
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host}`);
      if (u.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (u.pathname.startsWith('/api/') && req.method === 'POST') {
        const action = u.pathname.slice(5);
        let body = '';
        req.on('data', c => { body += c; if (body.length > 10 * 1024 * 1024) req.destroy(); });
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const result = await core.dispatch(action, payload);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
          }
        });
        return;
      }

      // Proxy seppia built-in Chat UI & API under /seppia-ui/ for embedded preview if running
      let rel = decodeURIComponent(u.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const safePath = path.normalize(path.join(rendererDir, rel));
      if (!safePath.startsWith(rendererDir + path.sep) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(safePath).pipe(res);
    } catch (e) {
      res.writeHead(500);
      res.end(e.message);
    }
  });

  return new Promise((resolve) => {
    server.listen(port, bindHost, () => {
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      resolve({ server, core, url: `http://${bindHost}:${boundPort}` });
    });
  });
}

if (require.main === module) {
  startPreviewServer({ port: Number(process.env.PORT) || 5173 }).then(({ server, core, url }) => {
    console.log(`UDMAX running at ${url}`);
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try { await core.shutdown(); } catch (_) {}
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 10000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => {
    console.error('Failed to start UDMAX:', err.message || err);
    process.exit(1);
  });
}

module.exports = { startPreviewServer };
