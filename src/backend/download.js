'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const UA = 'UDMAX/1.0';

// Built-in GitHub release/download mirror prefixes (ordered; auto-probed for real throughput).
const DEFAULT_GITHUB_MIRRORS = [
  'https://ghfile.geekertao.top/',
  'https://ghproxy.net/',
  'https://gh-proxy.com/'
];

// Remember the fastest working route per host group so subsequent files skip probing.
const preferredRoutes = new Map(); // group -> { routeKey, proxy, at }
const ROUTE_CACHE_TTL_MS = 20 * 60 * 1000;

function getCurlPath() {
  const sysCurl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  if (fs.existsSync(sysCurl)) return sysCurl;
  return 'curl';
}

let cachedSystemProxy = null;
let cachedProxyAt = 0;

async function detectSystemProxy(config) {
  const net = (config && config.network) || {};
  if (net.proxyUrl && net.proxyUrl.trim()) return net.proxyUrl.trim();
  if (net.useSystemProxy === false) return '';
  if (process.env.HTTPS_PROXY) return process.env.HTTPS_PROXY;
  if (process.env.https_proxy) return process.env.https_proxy;
  if (process.platform !== 'win32') return '';
  if (cachedSystemProxy !== null && Date.now() - cachedProxyAt < 60000) return cachedSystemProxy;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command',
      "$p=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; if($p.ProxyEnable -eq 1 -and $p.ProxyServer){$p.ProxyServer}"],
      { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        const val = (!err && stdout) ? stdout.trim() : '';
        const proxy = val ? (val.startsWith('http') ? val : `http://${val}`) : '';
        cachedSystemProxy = proxy;
        cachedProxyAt = Date.now();
        resolve(proxy);
      });
  });
}

function normalizeMirrorPrefix(prefix) {
  const p = String(prefix || '').trim();
  if (!/^https?:\/\//i.test(p)) return '';
  return p.endsWith('/') ? p : p + '/';
}

function parseMirrorList(input) {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : String(input).split(/[\s,;，、]+/);
  const out = [];
  for (const item of raw) {
    const norm = normalizeMirrorPrefix(item);
    if (norm && !out.some(x => x.replace(/\/$/, '') === norm.replace(/\/$/, ''))) out.push(norm);
  }
  return out;
}

function buildProxiedGithubUrl(url, mirrorPrefix) {
  const prefix = normalizeMirrorPrefix(mirrorPrefix);
  if (!prefix) return url;
  if (url.startsWith(prefix)) return url;
  return prefix + url;
}

/**
 * If a URL was already wrapped by a mirror (e.g. https://mirror/https://github.com/...),
 * unwrap it back to the canonical https://github.com/... URL.
 */
function extractCanonicalGithubUrl(url) {
  const m = String(url || '').match(/^https?:\/\/[^/]+\/(https?:\/\/(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)\/[^?#]+.*)$/i);
  return m ? m[1] : url;
}

function isGithubDirectHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'github.com' || h === 'www.github.com' || h === 'raw.githubusercontent.com';
}

function urlHostname(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

function buildCommonHeaders(url, config) {
  const headers = ['-H', `User-Agent: ${UA}`];
  const net = (config && config.network) || {};
  // Only send tokens to their exact official domains — never leak to mirror proxies.
  const host = urlHostname(url);
  if (net.githubToken && (host === 'github.com' || host === 'api.github.com')) {
    headers.push('-H', `Authorization: Bearer ${net.githubToken.trim()}`);
  }
  if (net.hfToken && (host === 'huggingface.co' || host === 'hf-mirror.com')) {
    headers.push('-H', `Authorization: Bearer ${net.hfToken.trim()}`);
  }
  return headers;
}

function proxyCurlArgs(proxy) {
  // Explicit --noproxy '*' on direct attempts prevents curl from silently picking up
  // process.env http_proxy/https_proxy when we intentionally want a direct connection.
  return proxy ? ['-x', proxy] : ['--noproxy', '*'];
}

function getGithubMirrorPrefixes(config, extra = []) {
  const net = (config && config.network) || {};
  const list = [
    ...parseMirrorList(net.githubMirror),
    ...parseMirrorList(net.githubMirrors),
    ...DEFAULT_GITHUB_MIRRORS,
    ...parseMirrorList(extra)
  ];
  const out = [];
  for (const p of list) {
    const key = p.replace(/\/$/, '').toLowerCase();
    if (!out.some(x => x.replace(/\/$/, '').toLowerCase() === key)) out.push(p);
  }
  return out;
}

function isAutoMirrorEnabled(config) {
  const net = (config && config.network) || {};
  return net.autoMirrorSwitch !== false;
}

/**
 * Build ordered URL candidates for a download (mirrors for github/hf, original included,
 * plus caller-provided fallbackUrls). Each item: { url, routeKey, group, isMirror, label }.
 */
function buildUrlCandidates(url, config = {}, fallbackUrls = []) {
  const auto = isAutoMirrorEnabled(config);
  const canonical = extractCanonicalGithubUrl(url);
  const canonicalHost = urlHostname(canonical);
  const group = isGithubDirectHost(canonicalHost) ? 'github'
    : (canonicalHost === 'huggingface.co' || canonicalHost === 'hf-mirror.com') ? 'hf' : 'other';
  const out = [];
  const push = (u, routeKey, isMirror, label) => {
    if (!/^https?:\/\//i.test(u)) return;
    if (!out.some(x => x.url === u)) out.push({ url: u, routeKey, group, isMirror: Boolean(isMirror), label });
  };

  if (group === 'github') {
    if (auto) {
      const prefixes = getGithubMirrorPrefixes(config);
      for (const p of prefixes) {
        const hostLabel = (() => { try { return new URL(p).hostname; } catch (_) { return p; } })();
        push(buildProxiedGithubUrl(canonical, p), p, true, `GitHub镜像 ${hostLabel}`);
      }
    }
    push(canonical, 'direct', false, 'GitHub直连');
  } else if (group === 'hf') {
    const isMirrorUrl = canonicalHost === 'hf-mirror.com';
    const hfOfficial = canonical.replace(/^https?:\/\/hf-mirror\.com/i, 'https://huggingface.co');
    const hfMirror = canonical.replace(/^https?:\/\/huggingface\.co/i, 'https://hf-mirror.com');
    if (auto) {
      push(hfMirror, 'hf-mirror', true, 'HF镜像 hf-mirror.com');
      push(hfOfficial, 'huggingface', false, 'HF官方站');
    } else {
      push(isMirrorUrl ? hfMirror : hfOfficial, isMirrorUrl ? 'hf-mirror' : 'huggingface', isMirrorUrl, 'HF源');
    }
  } else {
    push(canonical, canonical, false, urlHostname(canonical) || '原地址');
  }

  for (const fb of (fallbackUrls || [])) {
    const c = extractCanonicalGithubUrl(fb);
    push(c, c, false, urlHostname(c) || '备用地址');
  }
  return out;
}

/**
 * For each URL candidate produce concrete (url, proxy) attempts.
 * Mirror URLs prefer direct network; original GitHub/HF try configured/system proxy then direct.
 */
async function buildAttemptPlan(url, config, fallbackUrls = []) {
  const net = (config && config.network) || {};
  const explicit = String(net.proxyUrl || '').trim();
  const sysProxy = await detectSystemProxy({ network: { ...net, proxyUrl: '' } });
  const entries = buildUrlCandidates(url, config, fallbackUrls);
  const attempts = [];
  const pushAttempt = (entry, proxy) => {
    const p = proxy || '';
    if (!attempts.some(a => a.url === entry.url && a.proxy === p)) {
      attempts.push({ url: entry.url, proxy: p, routeKey: entry.routeKey, group: entry.group, isMirror: entry.isMirror, label: entry.label, proxyLabel: p ? `代理 ${p}` : '直连' });
    }
  };

  for (const entry of entries) {
    if (entry.group === 'github' && entry.isMirror) {
      pushAttempt(entry, '');
      if (explicit) pushAttempt(entry, explicit);
    } else if (entry.group === 'github' || (entry.group === 'hf' && !entry.isMirror)) {
      if (explicit) pushAttempt(entry, explicit);
      if (sysProxy && sysProxy !== explicit) pushAttempt(entry, sysProxy);
      pushAttempt(entry, '');
    } else {
      pushAttempt(entry, '');
      if (explicit) pushAttempt(entry, explicit);
      else if (sysProxy) pushAttempt(entry, sysProxy);
    }
  }

  const group = entries[0] ? entries[0].group : 'other';
  const cached = preferredRoutes.get(group);
  if (cached && (Date.now() - cached.at) < ROUTE_CACHE_TTL_MS) {
    const idx = attempts.findIndex(a => a.routeKey === cached.routeKey && a.proxy === cached.proxy);
    if (idx > 0) {
      const [item] = attempts.splice(idx, 1);
      attempts.unshift(item);
      item.fromCache = true;
    }
  }
  return attempts;
}

function getRemoteSize(url, config) {
  return (async () => {
    const plan = await buildAttemptPlan(url, config, []);
    const limited = plan.slice(0, 4);
    for (const att of limited) {
      const args = ['-sIL', '--max-time', '8', '--connect-timeout', '5', ...buildCommonHeaders(att.url, config), ...proxyCurlArgs(att.proxy), att.url];
      const sz = await new Promise((resolve) => {
        execFile(getCurlPath(), args, { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) return resolve(0);
          const matches = [...String(stdout).matchAll(/content-length:\s*(\d+)/gi)];
          if (!matches.length) return resolve(0);
          resolve(Number(matches[matches.length - 1][1]) || 0);
        });
      });
      if (sz > 0) return sz;
    }
    return 0;
  })();
}

/**
 * Lightweight speed probe: downloads at most rangeBytes (or runs until timeoutMs) and measures
 * actual throughput. Parses curl -w output even on exit code 28 (timeout), which is expected
 * when a server ignores Range requests.
 */
function probeUrl(candidateUrl, proxy, config, { timeoutMs = 7000, rangeBytes = 262144, signal } = {}) {
  return new Promise((resolve) => {
    const secs = Math.max(2, Math.ceil(timeoutMs / 1000));
    const args = [
      '-sS', '-L', '--max-time', String(secs), '--connect-timeout', '4',
      '-r', `0-${Math.max(1, rangeBytes - 1)}`,
      '-o', '/dev/null', '-w', '\n%{http_code} %{size_download} %{time_total}',
      ...buildCommonHeaders(candidateUrl, config), ...proxyCurlArgs(proxy), candidateUrl
    ];
    let child;
    try { child = spawn(getCurlPath(), args, { windowsHide: true }); } catch (e) { return resolve({ ok: false, speedBps: 0, error: e.message }); }
    let out = '';
    let errOut = '';
    let killed = false;
    const hardTimer = setTimeout(() => { killed = true; try { child.kill('SIGKILL'); } catch (_) {} }, timeoutMs + 2500);
    const onAbort = () => { killed = true; try { child.kill('SIGKILL'); } catch (_) {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', d => { out = (out + d.toString()).slice(-512); });
    child.stderr.on('data', d => { errOut = (errOut + d.toString()).slice(-300); });
    const done = (res) => {
      clearTimeout(hardTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    child.on('error', (e) => done({ ok: false, speedBps: 0, error: e.message }));
    child.on('close', () => {
      if (signal && signal.aborted) return done({ ok: false, cancelled: true, speedBps: 0 });
      const lines = out.trim().split('\n');
      const last = lines[lines.length - 1] || '';
      const parts = last.trim().split(/\s+/);
      const code = Number(parts[0]) || 0;
      const size = Number(parts[1]) || 0;
      const time = Number(parts[2]) || 0;
      const ok = (code === 200 || code === 206) && size > 0 && !killed;
      done({
        ok, code, size, time,
        speedBps: ok && time > 0 ? size / time : (ok ? size : 0),
        error: ok ? '' : (killed ? '超时无响应' : `HTTP ${code} / ${errOut.slice(-120) || '连接失败'}`)
      });
    });
  });
}

/**
 * Parallel race among top candidates to find a working, fast route (typically <7s total).
 */
async function raceAttempts(attempts, config, { timeoutMs = 7000, rangeBytes = 262144, signal, maxRacers = 6, onProgress, label = '' } = {}) {
  if (attempts.length <= 1) return attempts.map((_, i) => i);

  const racerIdx = [];
  for (let i = 0; i < attempts.length && racerIdx.length < maxRacers; i++) {
    if (!racerIdx.some(j => attempts[j].url === attempts[i].url)) racerIdx.push(i);
  }
  for (let i = 1; i < attempts.length && racerIdx.length < maxRacers + 2; i++) {
    if (!racerIdx.includes(i) && !attempts[i].isMirror && attempts[i].proxy !== '') racerIdx.push(i);
  }

  if (onProgress) onProgress({ label, url: attempts[0].url, receivedBytes: 0, totalBytes: 0, percent: 0, speedBps: 0, speedMBs: 0, statusMessage: `正在并行测速 ${racerIdx.length} 条候选线路...` });

  const results = await Promise.all(racerIdx.map(async (idx, order) => {
    const a = attempts[idx];
    const r = await probeUrl(a.url, a.proxy, config, { timeoutMs, rangeBytes, signal });
    return { idx, order, r };
  }));

  if (signal && signal.aborted) return [];

  const good = results.filter(x => x.r.ok).sort((a, b) => {
    const ratio = a.r.speedBps / Math.max(1, b.r.speedBps);
    if (ratio >= 0.85 && ratio <= 1.18) return a.order - b.order;
    return b.r.speedBps - a.r.speedBps;
  });

  const chosen = good.map(x => x.idx);
  const rest = attempts.map((_, i) => i).filter(i => !chosen.includes(i));
  return [...chosen, ...rest];
}

async function fetchWithCandidates(url, config, timeoutMs, kind = 'json') {
  const plan = await buildAttemptPlan(url, config, []);
  const maxTimeSec = Math.min(Math.ceil(timeoutMs / 1000), 15);
  const tryList = plan.slice(0, 8);
  let lastErr = '';
  for (const att of tryList) {
    const args = [
      '-sSL', '--fail', '--max-time', String(maxTimeSec), '--connect-timeout', '6',
      ...buildCommonHeaders(att.url, config), ...proxyCurlArgs(att.proxy), att.url
    ];
    const r = await new Promise((resolve) => {
      execFile(getCurlPath(), args, { windowsHide: true, timeout: timeoutMs + 5000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true, stdout: String(stdout || '') });
      });
    });
    if (r.ok) {
      if (kind === 'text') return { ok: true, text: r.stdout };
      try { return { ok: true, data: JSON.parse(r.stdout), raw: r.stdout }; }
      catch (e) { lastErr = 'JSON 解析失败: ' + e.message; continue; }
    }
    lastErr = r.error || '请求失败';
  }
  return { ok: false, error: lastErr || '请求失败', ...(kind === 'text' ? { text: '' } : { data: null }) };
}

function fetchJson(url, config, timeoutMs = 25000) {
  return fetchWithCandidates(url, config, timeoutMs, 'json');
}

function fetchText(url, config, timeoutMs = 25000) {
  return fetchWithCandidates(url, config, timeoutMs, 'text');
}

async function getRedirectFinalUrl(url, config, timeoutMs = 20000) {
  const plan = await buildAttemptPlan(url, config, []);
  for (const att of plan.slice(0, 5)) {
    const args = ['-sIL', '--max-time', String(Math.min(Math.ceil(timeoutMs / 1000), 12)), '--connect-timeout', '6', ...buildCommonHeaders(att.url, config), ...proxyCurlArgs(att.proxy), att.url];
    const loc = await new Promise((resolve) => {
      execFile(getCurlPath(), args, { windowsHide: true, timeout: timeoutMs + 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout) return resolve('');
        const locs = [...String(stdout).matchAll(/^location:\s*(\S+)/gim)].map(m => m[1]);
        resolve(locs.length ? locs[locs.length - 1] : '');
      });
    });
    if (loc) return loc;
  }
  return '';
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
}

function partSizeOf(partPath) {
  try { return fs.existsSync(partPath) ? fs.statSync(partPath).size : 0; } catch (_) { return 0; }
}

/**
 * Single curl download attempt with JS stall watchdog + curl low-speed timeout.
 */
function runSingleDownloadAttempt({ attempt, dest, partPath, strictExpectedSize, progressTotalSize, config, signal, stallTimeoutMs, minSpeedBps, connectTimeoutSec, label, attemptIndex, totalAttempts, onProgress }) {
  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let killedForStall = false;
    let lastSize = partSizeOf(partPath);
    let lastTime = Date.now();
    let lastGrowthTime = Date.now();
    let speedBps = 0;

    const args = [
      '-sS', '-L', '--fail', '-C', '-',
      '--connect-timeout', String(connectTimeoutSec || 8),
      '--speed-limit', String(Math.max(1, Math.round(minSpeedBps || 32768))),
      '--speed-time', String(Math.max(3, Math.ceil(stallTimeoutMs / 1000))),
      ...buildCommonHeaders(attempt.url, config), ...proxyCurlArgs(attempt.proxy),
      '-o', partPath, attempt.url
    ];

    const child = spawn(getCurlPath(), args, { windowsHide: true });
    const emitProg = (extra = {}) => {
      if (!onProgress) return;
      const size = partSizeOf(partPath);
      const knownSize = progressTotalSize || strictExpectedSize || 0;
      onProgress(Object.assign({
        label,
        url: attempt.url,
        receivedBytes: size,
        totalBytes: knownSize,
        percent: knownSize > 0 ? Math.min(100, +(size * 100 / knownSize).toFixed(1)) : 0,
        speedBps: Math.round(speedBps),
        speedMBs: +(speedBps / (1024 * 1024)).toFixed(2),
        attemptIndex,
        totalAttempts
      }, extra));
    };

    const timer = setInterval(() => {
      const now = Date.now();
      const size = partSizeOf(partPath);
      const dt = (now - lastTime) / 1000;
      if (size > lastSize) {
        speedBps = (size - lastSize) / Math.max(0.1, dt);
        lastSize = size;
        lastGrowthTime = now;
      } else {
        speedBps = speedBps * 0.5;
      }
      lastTime = now;
      if (now - lastGrowthTime >= stallTimeoutMs) {
        killedForStall = true;
        try { child.kill('SIGKILL'); } catch (_) {}
        return;
      }
      emitProg();
    }, 1000);

    const onAbort = () => {
      cancelled = true;
      try { child.kill('SIGKILL'); } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let stderrTail = '';
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-800); });
    child.stdout.on('data', () => {});

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    };

    child.on('error', (err) => finish({ ok: false, error: err.message, cancelled, code: -1 }));
    child.on('close', async (code) => {
      if (cancelled || (signal && signal.aborted)) return finish({ ok: false, cancelled: true, error: '下载已取消', partPath, code });
      if (killedForStall) {
        return finish({ ok: false, stalled: true, error: `下载停滞超过 ${Math.round(stallTimeoutMs / 1000)} 秒`, code });
      }
      if (code !== 0) {
        const pSize = partSizeOf(partPath);
        if (strictExpectedSize && pSize === strictExpectedSize) {
          try { fs.renameSync(partPath, dest); return finish({ ok: true, bytes: pSize, dest, code }); } catch (_) {}
        }
        if (code === 33 || (strictExpectedSize && pSize > strictExpectedSize)) safeUnlink(partPath);
        return finish({ ok: false, error: `下载失败 (curl exit ${code}): ${stderrTail.slice(-200)}`, code });
      }
      try {
        const size = partSizeOf(partPath);
        if (strictExpectedSize && size !== strictExpectedSize) {
          if (size > strictExpectedSize) safeUnlink(partPath);
          return finish({ ok: false, error: `文件大小不完整: ${size} / ${strictExpectedSize} 字节` });
        }
        return finish({ ok: true, bytes: size, code });
      } catch (e) {
        return finish({ ok: false, error: e.message });
      }
    });
  });
}

/**
 * Resumable download with automatic mirror / source / proxy-direct failover:
 * - Parallel speed race picks the fastest working route (cached for subsequent files).
 * - Detects stalled (<minSpeedBps or zero byte growth) transfers and switches to the next route.
 * - Resumes from <dest>.part whenever possible; verifies expectedSize / SHA-256 before atomic rename.
 */
async function downloadFile({
  url, dest, expectedSize = 0, expectedSha256 = '', config, signal, onProgress, label = '',
  fallbackUrls = [], minSpeedBps = 32768, stallTimeoutMs, probeTimeoutMs = 7000, skipProbe = false
}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partPath = dest + '.part';
  const net = (config && config.network) || {};
  const effectiveStallMs = Number(stallTimeoutMs) || (Number(net.stallTimeoutSec) > 0 ? Number(net.stallTimeoutSec) * 1000 : 20000);

  if (fs.existsSync(dest)) {
    const st = fs.statSync(dest);
    if (expectedSize && st.size === expectedSize) {
      if (expectedSha256) {
        const actual = await sha256File(dest);
        if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
          safeUnlink(dest);
        } else {
          return { ok: true, bytes: st.size, dest, skipped: true };
        }
      } else {
        return { ok: true, bytes: st.size, dest, skipped: true };
      }
    } else if (!expectedSize && st.size > 0) {
      return { ok: true, bytes: st.size, dest, skipped: true };
    } else {
      safeUnlink(dest);
    }
  }

  const knownSize = expectedSize || await getRemoteSize(url, config);
  const plan = await buildAttemptPlan(url, config, fallbackUrls);
  if (!plan.length) return { ok: false, error: '无可用下载地址' };

  let order = plan.map((_, i) => i);
  const useCacheHit = Boolean(plan[0] && plan[0].fromCache);
  if (!skipProbe && !useCacheHit && plan.length > 1) {
    order = await raceAttempts(plan, config, {
      timeoutMs: probeTimeoutMs, signal, label,
      onProgress: onProgress ? (p) => onProgress(Object.assign({}, p, { totalBytes: knownSize, percent: 0 })) : undefined
    });
  }

  if (signal && signal.aborted) return { ok: false, cancelled: true, error: '下载已取消', partPath };

  const maxAttempts = Math.min(order.length, 10);
  let lastError = '';
  const triedSummary = [];

  for (let i = 0; i < maxAttempts; i++) {
    const attempt = plan[order[i]];
    if (!attempt) continue;
    if (signal && signal.aborted) return { ok: false, cancelled: true, error: '下载已取消', partPath };

    if (i > 0 && onProgress) {
      const ps = partSizeOf(partPath);
      onProgress({
        label, url: attempt.url, receivedBytes: ps, totalBytes: knownSize,
        percent: knownSize > 0 ? Math.min(99.9, +(ps * 100 / knownSize).toFixed(1)) : 0,
        speedBps: 0, speedMBs: 0, attemptIndex: i + 1, totalAttempts: maxAttempts,
        statusMessage: `线路受阻，自动切换至 ${attempt.label}（${attempt.proxyLabel}）`
      });
    }

    const r = await runSingleDownloadAttempt({
      attempt, dest, partPath, strictExpectedSize: expectedSize || 0, progressTotalSize: knownSize, config, signal,
      stallTimeoutMs: effectiveStallMs, minSpeedBps, connectTimeoutSec: 8,
      label, attemptIndex: i + 1, totalAttempts: maxAttempts, onProgress
    });

    if (r.cancelled || (signal && signal.aborted)) {
      return { ok: false, cancelled: true, error: '下载已取消', partPath };
    }
    if (!r.ok) {
      lastError = r.error || '下载失败';
      triedSummary.push(`${attempt.label}: ${lastError.slice(0, 60)}`);
      continue;
    }

    const size = partSizeOf(partPath) || r.bytes || 0;
    if (expectedSize && size !== expectedSize) {
      lastError = `文件大小不完整: ${size} / ${expectedSize}`;
      if (size > expectedSize) safeUnlink(partPath);
      continue;
    }
    if (expectedSha256) {
      const actual = await sha256File(partPath);
      if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
        safeUnlink(partPath);
        lastError = `SHA-256 校验不一致（源 ${attempt.label}）`;
        triedSummary.push(`${attempt.label}: SHA-256不符`);
        continue;
      }
    }

    try { fs.renameSync(partPath, dest); } catch (_) {
      safeUnlink(dest);
      fs.renameSync(partPath, dest);
    }
    if (attempt.group && attempt.group !== 'other') {
      preferredRoutes.set(attempt.group, { routeKey: attempt.routeKey, proxy: attempt.proxy, at: Date.now() });
    }
    return { ok: true, bytes: size, dest, usedUrl: attempt.url, usedProxy: attempt.proxy, attempts: i + 1 };
  }

  return {
    ok: false,
    error: `所有候选下载线路均失败（已尝试 ${maxAttempts} 条）。最后错误: ${lastError || '未知'}${triedSummary.length > 1 ? '；详情: ' + triedSummary.slice(-3).join(' | ') : ''}`,
    tried: triedSummary
  };
}

/**
 * Manual mirror speed test for UI "一键测速并选择最快镜像" button.
 */
async function probeGithubMirrors({ config, testUrl, timeoutMs = 10000, signal, rangeBytes = 2097152 } = {}) {
  const target = testUrl || 'https://github.com/ggml-org/llama.cpp/releases/download/b13741/llama-b13741-bin-ubuntu-x64.tar.gz';
  const prefixes = getGithubMirrorPrefixes(config);
  const explicit = String(((config && config.network) || {}).proxyUrl || '').trim();
  const sysProxy = await detectSystemProxy({ network: { ...((config && config.network) || {}), proxyUrl: '' } });
  const proxy = explicit || sysProxy || '';

  const tasks = [];
  tasks.push({ mirror: '', label: proxy ? 'GitHub 官方直连（经代理）' : 'GitHub 官方直连', url: target, proxy: proxy });
  if (proxy) tasks.push({ mirror: '', label: 'GitHub 官方直连（不走代理）', url: target, proxy: '' });
  for (const p of prefixes) {
    tasks.push({
      mirror: p,
      label: `镜像 ${urlHostname(p)}`,
      url: buildProxiedGithubUrl(target, p),
      proxy: ''
    });
  }

  const results = await Promise.all(tasks.map(async t => {
    const t0 = Date.now();
    const r = await probeUrl(t.url, t.proxy, config, { timeoutMs, rangeBytes, signal });
    return Object.assign({}, t, {
      ok: r.ok, httpCode: r.code || 0, speedBps: Math.round(r.speedBps || 0),
      speedMBs: +((r.speedBps || 0) / (1024 * 1024)).toFixed(2),
      elapsedMs: Date.now() - t0, error: r.error || ''
    });
  }));

  results.sort((a, b) => {
    if (a.ok && !b.ok) return -1;
    if (!a.ok && b.ok) return 1;
    return b.speedBps - a.speedBps;
  });
  return results;
}

module.exports = {
  downloadFile, fetchJson, fetchText, getRemoteSize, getRedirectFinalUrl,
  detectSystemProxy, buildProxiedGithubUrl, sha256File, getCurlPath, safeUnlink,
  parseMirrorList, getGithubMirrorPrefixes, buildUrlCandidates, buildAttemptPlan,
  probeUrl, probeGithubMirrors, extractCanonicalGithubUrl, DEFAULT_GITHUB_MIRRORS,
  _preferredRoutes: preferredRoutes
};
