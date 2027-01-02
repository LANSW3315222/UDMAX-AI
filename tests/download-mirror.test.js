'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  parseMirrorList, getGithubMirrorPrefixes, buildUrlCandidates, buildAttemptPlan,
  extractCanonicalGithubUrl, downloadFile, DEFAULT_GITHUB_MIRRORS
} = require('../src/backend/download');

const TOTAL = 2 * 1024 * 1024; // 2 MB test payload
const PAYLOAD = Buffer.alloc(TOTAL);
for (let i = 0; i < TOTAL; i++) PAYLOAD[i] = (i * 31 + 7) % 256;
const PAYLOAD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), name));
}

test('parseMirrorList handles arrays, comma/Chinese separators and dedups prefixes', () => {
  const list = parseMirrorList('https://a.com/, https://b.com，https://a.com  https://c.com/x');
  assert.deepEqual(list, ['https://a.com/', 'https://b.com/', 'https://c.com/x/']);
  assert.deepEqual(parseMirrorList(['https://d.com']), ['https://d.com/']);
  assert.deepEqual(parseMirrorList('not-a-url,,https://ok.io'), ['https://ok.io/']);
});

test('buildUrlCandidates includes custom + builtin GitHub mirrors and canonical URL, respects toggle', () => {
  const cfg = { network: { githubMirror: 'https://custom.example/', githubMirrors: 'https://alt.example/', autoMirrorSwitch: true } };
  const gh = 'https://github.com/ggml-org/llama.cpp/releases/download/b13741/pkg.tar.gz';
  const cands = buildUrlCandidates(gh, cfg, []);
  assert.equal(cands[0].url, 'https://custom.example/' + gh);
  assert.ok(cands.some(c => c.url === 'https://alt.example/' + gh));
  assert.ok(cands.some(c => c.url === gh && c.routeKey === 'direct'));

  // Already mirror-wrapped URLs get unwrapped before re-prefixing (no double wrap)
  const wrapped = 'https://ghproxy.net/https://github.com/ggml-org/llama.cpp/releases/download/b13741/pkg.tar.gz';
  assert.equal(extractCanonicalGithubUrl(wrapped), gh);
  const wrappedCands = buildUrlCandidates(wrapped, cfg, []);
  assert.ok(!wrappedCands.some(c => c.url.includes('custom.example/https://ghproxy.net')));
  assert.ok(wrappedCands.some(c => c.url === 'https://custom.example/' + gh));

  const noAuto = buildUrlCandidates(gh, { network: { autoMirrorSwitch: false, githubMirror: 'https://custom.example/' } }, []);
  assert.deepEqual(noAuto.map(c => c.url), [gh]);

  // HF <-> hf-mirror host swap candidates
  const hf = buildUrlCandidates('https://huggingface.co/org/repo/resolve/main/a.gguf', cfg, []);
  assert.ok(hf.some(c => c.url === 'https://hf-mirror.com/org/repo/resolve/main/a.gguf'));
  assert.ok(hf.some(c => c.url === 'https://huggingface.co/org/repo/resolve/main/a.gguf'));

  assert.ok(getGithubMirrorPrefixes({ network: { githubMirror: 'https://custom.example' } })[0] === 'https://custom.example/');
});

test('downloadFile stall watchdog switches from hung source to working fallback and resumes cleanly', async (t) => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/stall') {
      res.writeHead(200, { 'Content-Length': TOTAL, 'Accept-Ranges': 'bytes' });
      res.write(PAYLOAD.subarray(0, 32768)); // send 32 KB then go completely silent
      return;
    }
    if (req.url === '/fast') {
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-/);
        const start = m ? Number(m[1]) : 0;
        if (start >= TOTAL) {
          res.writeHead(416, { 'Content-Range': `bytes */${TOTAL}` });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Length': TOTAL - start,
          'Content-Range': `bytes ${start}-${TOTAL - 1}/${TOTAL}`,
          'Accept-Ranges': 'bytes'
        });
        return res.end(PAYLOAD.subarray(start));
      }
      res.writeHead(200, { 'Content-Length': TOTAL, 'Accept-Ranges': 'bytes' });
      return res.end(PAYLOAD);
    }
    res.writeHead(404);
    res.end('not found');
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });

  const dir = makeTmpDir('udmax-dl-stall-');
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  await t.test('hung trickle source is abandoned within seconds and fallback succeeds', async () => {
    const dest = path.join(dir, 'model.gguf');
    const events = [];
    const t0 = Date.now();
    const r = await downloadFile({
      url: base + '/stall',
      fallbackUrls: [base + '/fast'],
      dest,
      expectedSize: TOTAL,
      expectedSha256: PAYLOAD_SHA,
      skipProbe: true,
      stallTimeoutMs: 2500,
      minSpeedBps: 256 * 1024,
      config: { network: { useSystemProxy: false, autoMirrorSwitch: true } },
      onProgress: (p) => events.push(p)
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, true, 'should succeed via fallback: ' + JSON.stringify(r));
    assert.equal(r.usedUrl, base + '/fast');
    assert.ok(elapsed < 12000, `failover took too long: ${elapsed}ms`);
    assert.equal(fs.statSync(dest).size, TOTAL);
    assert.equal(sha256(fs.readFileSync(dest)), PAYLOAD_SHA);
    assert.ok(events.some(e => (e.receivedBytes || 0) > 0), 'expected real byte progress events');
  });

  await t.test('resumes from existing .part file using HTTP Range', async () => {
    const dest = path.join(dir, 'resume.gguf');
    fs.writeFileSync(dest + '.part', PAYLOAD.subarray(0, 655360)); // pre-seed 640 KB
    const r = await downloadFile({
      url: base + '/fast', dest, expectedSize: TOTAL, skipProbe: true,
      config: { network: { useSystemProxy: false } }
    });
    assert.equal(r.ok, true, r.error);
    assert.equal(sha256(fs.readFileSync(dest)), PAYLOAD_SHA);
    assert.equal(fs.existsSync(dest + '.part'), false);
  });

  await t.test('AbortSignal cancels stalled download promptly', async () => {
    const dest = path.join(dir, 'cancel.gguf');
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 600);
    const r = await downloadFile({
      url: base + '/stall', dest, expectedSize: TOTAL, skipProbe: true,
      signal: ac.signal, stallTimeoutMs: 30000,
      config: { network: { useSystemProxy: false } }
    });
    assert.equal(r.ok, false);
    assert.equal(r.cancelled, true);
    assert.ok(Date.now() - t0 < 5000, 'abort should not wait for stall timeout');
  });
});

test('builtin mirror pool is updated and fallbackUrls inherit correct host groups', () => {
  const { DEFAULT_GITHUB_MIRRORS } = require('../src/backend/download');
  assert.equal(DEFAULT_GITHUB_MIRRORS[0], 'https://ghproxy.vip/');
  assert.ok(DEFAULT_GITHUB_MIRRORS.some(m => m.includes('ghfile.geekertao.top')));
  const modelUrl = 'https://modelscope.cn/models/org/m/resolve/master/a.gguf';
  const fb = buildUrlCandidates(modelUrl, { network: { modelSource: 'modelscope' } }, [
    'https://hf-mirror.com/org/m/resolve/main/a.gguf',
    'https://huggingface.co/org/m/resolve/main/a.gguf'
  ]);
  assert.equal(fb[1].group, 'hf');
  assert.equal(fb[1].isMirror, true);
  assert.equal(fb[2].group, 'hf');
  assert.equal(fb[2].isMirror, false);
});

test('downloadFile rejects HTTP 200 HTML mirror landing pages and resumes safely', async (t) => {
  const htmlPage = Buffer.from('<!doctype html><html><body>mirror landing page</body></html>');
  const server = http.createServer((req, res) => {
    if (req.url === '/trap') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': htmlPage.length });
      return res.end(htmlPage);
    }
    if (req.url === '/range200') {
      // Ignores Range header and always serves full file from byte 0 (HTTP 200)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': TOTAL });
      return res.end(PAYLOAD);
    }
    if (req.url === '/ok') {
      const range = req.headers.range;
      if (range) {
        const start = Number((range.match(/bytes=(\d+)-/) || [0, 0])[1]);
        if (start >= TOTAL) { res.writeHead(416); return res.end(); }
        res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': TOTAL - start });
        return res.end(PAYLOAD.subarray(start));
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': TOTAL });
      return res.end(PAYLOAD);
    }
    res.writeHead(404); res.end();
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  const dir = makeTmpDir('udmax-dl-html-');
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  await t.test('HTML 200 mirror is rejected and never written to final dest', async () => {
    const dest = path.join(dir, 'safe.gguf');
    const r = await downloadFile({
      url: base + '/trap', fallbackUrls: [base + '/ok'], dest,
      expectedSize: TOTAL, expectedSha256: PAYLOAD_SHA, skipProbe: true,
      stallTimeoutMs: 3000, config: { network: { useSystemProxy: false } }
    });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.usedUrl, base + '/ok');
    assert.equal(sha256(fs.readFileSync(dest)), PAYLOAD_SHA);
  });

  await t.test('Range ignored (HTTP 200 on resume) restarts from zero without corrupting file', async () => {
    const dest = path.join(dir, 'range200.gguf');
    fs.writeFileSync(dest + '.part', Buffer.alloc(100000, 0xff)); // garbage partial bytes
    const r = await downloadFile({
      url: base + '/range200', dest, expectedSize: TOTAL, expectedSha256: PAYLOAD_SHA, skipProbe: true,
      stallTimeoutMs: 5000, config: { network: { useSystemProxy: false } }
    });
    assert.equal(r.ok, true, r.error);
    assert.equal(sha256(fs.readFileSync(dest)), PAYLOAD_SHA);
    assert.equal(fs.existsSync(dest + '.part.meta'), false);
  });
});

test('GitHub mirror pool preserves original mirrors and keeps official origin URL in candidates', () => {
  for (const orig of ['https://ghproxy.net/', 'https://gh-proxy.com/', 'https://ghfile.geekertao.top/']) {
    assert.ok(DEFAULT_GITHUB_MIRRORS.includes(orig), `original mirror ${orig} must be preserved`);
  }
  const gh = 'https://github.com/ggml-org/llama.cpp/releases/download/b13909/pkg.tar.gz';
  const cands = buildUrlCandidates(gh, { network: { useSystemProxy: false } }, []);
  for (const orig of DEFAULT_GITHUB_MIRRORS) {
    assert.ok(cands.some(c => c.url === orig + gh), `candidate missing ${orig}`);
  }
  const official = cands.filter(c => c.url === gh && !c.isMirror);
  assert.equal(official.length, 1, 'official GitHub origin must appear exactly once');

  // Custom preferred mirror goes first, official origin stays right behind it.
  const custom = buildUrlCandidates(gh, { network: { githubMirror: 'https://custom.example/', useSystemProxy: false } }, []);
  assert.equal(custom[0].url, 'https://custom.example/' + gh);
  assert.equal(custom[1].url, gh);
});

test('GitHub official origin tries VPN/proxy first and keeps direct (TUN VPN) attempt; api.github.com never mirror-wrapped', async () => {
  const gh = 'https://github.com/ggml-org/llama.cpp/releases/download/b13909/pkg.tar.gz';
  const net = { proxyUrl: 'http://127.0.0.1:7890', useSystemProxy: false, autoMirrorSwitch: true };
  const plan = await buildAttemptPlan(gh, { network: net }, []);
  const officialAttempts = plan.filter(a => !a.isMirror);
  assert.ok(officialAttempts.length >= 2);
  assert.equal(officialAttempts[0].proxy, 'http://127.0.0.1:7890');
  assert.ok(officialAttempts.some(a => a.proxy === ''));
  // Official origin attempts appear in the top window (not pushed past all mirrors)
  assert.ok(plan.slice(0, 4).some(a => !a.isMirror && a.proxy === 'http://127.0.0.1:7890'));

  const apiUrl = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/latest';
  const apiPlan = await buildAttemptPlan(apiUrl, { network: net }, []);
  assert.ok(apiPlan.length >= 2);
  assert.ok(apiPlan.every(a => a.url === apiUrl && !a.isMirror));
  assert.equal(apiPlan[0].proxy, 'http://127.0.0.1:7890');
  assert.equal(apiPlan[apiPlan.length - 1].proxy, '');
});
