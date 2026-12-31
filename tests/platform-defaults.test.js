'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DEFAULT_CONFIG } = require('../src/backend/configStore');
const { startPreviewServer } = require('../src/backend/httpServer');

test('default engine install directories follow platform conventions', () => {
  if (process.platform === 'win32') {
    assert.equal(DEFAULT_CONFIG.targetOs, 'windows');
    assert.ok(DEFAULT_CONFIG.engine.installDir.includes('UDMAX'));
  } else {
    assert.equal(DEFAULT_CONFIG.targetOs, 'ubuntu');
    for (const dir of [
      DEFAULT_CONFIG.engine.installDir,
      ...Object.values(DEFAULT_CONFIG.engines).map(e => e.installDir)
    ]) {
      assert.ok(!dir.includes('AppData'), `unexpected Windows AppData path on Linux: ${dir}`);
      assert.ok(dir.includes(`${path.sep}.local${path.sep}share${path.sep}`) || dir.includes('XDG'), dir);
    }
  }
});

function httpRequest(port, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('HTTP server serves UI, blocks path traversal, dispatches API and shuts down cleanly', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-http-test-'));
  const { server, core } = await startPreviewServer({ port: 0, dataDir: path.join(tmp, 'data') });
  const port = server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const index = await httpRequest(port, 'GET', '/');
  assert.equal(index.status, 200);
  assert.ok(index.body.includes('<html') || index.body.includes('<!DOCTYPE'));

  const traversal = await httpRequest(port, 'GET', '/..%2f..%2fpackage.json');
  assert.equal(traversal.status, 404);

  const api = await httpRequest(port, 'POST', '/api/config.get', {});
  assert.equal(api.status, 200);
  const parsed = JSON.parse(api.body);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.result && Array.isArray(parsed.result.models));

  await core.shutdown();
});
