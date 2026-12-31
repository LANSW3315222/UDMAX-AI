'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runCmd } = require('../hardware');
const { execFile } = require('child_process');
const { fetchJson, fetchText, getRedirectFinalUrl } = require('../download');

function getTarExe() {
  if (process.platform !== 'win32') return 'tar';
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(sysTar) ? sysTar : 'tar.exe';
}

function safeTag(tag) {
  return String(tag || 'unknown').trim().replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'unknown';
}

function normPath(p) {
  const r = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function isSubpathOf(parent, child) {
  if (!parent || !child) return false;
  const p = normPath(parent);
  const c = normPath(child);
  return c.startsWith(p + path.sep);
}

function isDangerousRoot(p) {
  if (!p || typeof p !== 'string') return true;
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  if (normPath(resolved) === normPath(root)) return true;
  if (normPath(resolved) === normPath(os.homedir())) return true;
  if (process.env.SystemRoot && normPath(resolved) === normPath(process.env.SystemRoot)) return true;
  if (process.env.LOCALAPPDATA && normPath(resolved) === normPath(process.env.LOCALAPPDATA)) return true;
  if (normPath(resolved) === normPath(os.tmpdir())) return true;
  return false;
}

/**
 * Strictly remove a directory only if it sits inside one of the allowed roots (or equals a managed version dir).
 */
function safeRemoveDir(target, allowedRoots, { allowEqualTo = [] } = {}) {
  const resolved = path.resolve(target);
  if (isDangerousRoot(resolved)) throw new Error('安全保护：拒绝删除根目录或系统关键目录: ' + resolved);
  const allowed = allowedRoots.some(r => r && isSubpathOf(r, resolved))
    || allowEqualTo.some(r => r && normPath(r) === normPath(resolved));
  if (!allowed) throw new Error('安全保护：目标目录不在允许清理的受管路径内: ' + resolved);
  if (fs.existsSync(resolved)) fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

async function extractArchive(archivePath, destDir, { timeout = 600000 } = {}) {
  if (!fs.existsSync(archivePath)) throw new Error('压缩包不存在: ' + archivePath);
  const tmpBase = path.join(os.tmpdir(), `udmax-x-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const localCopy = path.join(tmpBase, path.extname(archivePath).toLowerCase() === '.gz' ? 'pkg.tar.gz' : 'pkg.zip');
  const outDir = path.join(tmpBase, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  try {
    fs.copyFileSync(archivePath, localCopy);
    const rel = path.basename(localCopy);
    let ok = await new Promise((resolve) => {
      execFile(getTarExe(), ['-xf', rel, '-C', 'out'], { cwd: tmpBase, windowsHide: true, timeout }, (err) => resolve(!err));
    });
    if (!ok && path.extname(archivePath).toLowerCase() === '.zip') {
      if (process.platform !== 'win32') {
        ok = await new Promise((resolve) => {
          execFile('unzip', ['-q', '-o', localCopy, '-d', outDir], { timeout }, (err) => resolve(!err));
        });
      } else {
        const ps = await runCmd('powershell.exe', ['-NoProfile', '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`], { timeout });
        if (ps.ok) ok = true;
      }
    }
    if (!ok) throw new Error('解压失败，压缩包可能已损坏或格式不受支持');
    fs.mkdirSync(destDir, { recursive: true });
    fs.cpSync(outDir, destDir, { recursive: true });
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_) {}
  }
  return destDir;
}

/**
 * Extract only matching entries from a large zip (e.g. cuBLAS DLLs) using .NET ZipArchive.
 */
async function extractZipMatching(zipPath, outDir, nameSuffixes) {
  fs.mkdirSync(outDir, { recursive: true });
  if (process.platform !== 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-zm-'));
    try {
      const ok = await new Promise((resolve) => {
        execFile('unzip', ['-q', '-o', zipPath, '-d', tmpBase], { timeout: 120000 }, (err) => resolve(!err));
      });
      if (!ok) throw new Error('unzip 提取压缩包失败（请确认已安装 unzip）');
      const suffixes = nameSuffixes.map(s => s.replace(/\\/g, '/').toLowerCase());
      const all = walkDir(tmpBase, 12);
      const matched = [];
      for (const f of all) {
        const norm = f.replace(/\\/g, '/').toLowerCase();
        if (suffixes.some(s => norm.endsWith(s))) {
          const dest = path.join(outDir, path.basename(f));
          fs.copyFileSync(f, dest);
          matched.push(path.basename(f));
        }
      }
      return matched;
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_) {}
    }
  }
  const suffixes = nameSuffixes.map(s => s.replace(/\//g, '\\').toLowerCase());
  const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}')
$targets = @(${suffixes.map(s => `'${s}'`).join(',')})
try {
  foreach ($e in $zip.Entries) {
    $full = $e.FullName.ToLower()
    foreach ($t in $targets) {
      if ($full.EndsWith($t)) {
        $dest = Join-Path '${outDir.replace(/'/g, "''")}' ($e.Name)
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true)
        Write-Output ("EXTRACTED:" + $e.Name)
      }
    }
  }
} finally { $zip.Dispose() }
`;
  const res = await runCmd('powershell.exe', ['-NoProfile', '-Command', psScript], { timeout: 120000 });
  if (!res.ok) throw new Error('提取 DLL 失败: ' + (res.stderr || res.error));
  return res.stdout.split(/\r?\n/).filter(l => l.startsWith('EXTRACTED:')).map(l => l.slice(10).trim());
}

function walkDir(dir, maxDepth = 6, out = [], depth = 0) {
  if (depth > maxDepth) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkDir(full, maxDepth, out, depth + 1);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

function findBinaryInDir(rootDir, binaryNames) {
  const wanted = new Set(binaryNames.map(n => n.toLowerCase()));
  const all = walkDir(rootDir, 6).filter(f => wanted.has(path.basename(f).toLowerCase()));
  if (!all.length) return '';
  all.sort((a, b) => {
    const aBin = path.basename(path.dirname(a)).toLowerCase() === 'bin' ? 0 : 1;
    const bBin = path.basename(path.dirname(b)).toLowerCase() === 'bin' ? 0 : 1;
    if (aBin !== bBin) return aBin - bBin;
    return a.length - b.length;
  });
  return all[0];
}

function flattenSingleDirIfNeeded(extractedDir) {
  const entries = fs.readdirSync(extractedDir);
  if (entries.length === 1) {
    const only = path.join(extractedDir, entries[0]);
    if (fs.existsSync(only) && fs.statSync(only).isDirectory()) return only;
  }
  return extractedDir;
}

/**
 * Resolve release info with GitHub API first, and non-rate-limited HTML endpoints as fallback.
 */
async function resolveReleaseAssets(repo, tagInput, cfg) {
  let tag = (tagInput || 'latest').trim();
  if (tag && !tag.startsWith('latest') && !tag.startsWith('v') && !/^b\d+/.test(tag) && /^\d/.test(tag)) {
    // leave numeric tags flexible; adapters prepend v when needed via normalizeTag
  }
  const apiUrl = tag === 'latest'
    ? `https://api.github.com/repos/${repo}/releases?per_page=10`
    : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;

  const apiRes = await fetchJson(apiUrl, cfg, 20000);
  let releaseData = null;
  if (apiRes.ok && apiRes.data) {
    if (Array.isArray(apiRes.data)) {
      releaseData = apiRes.data.find(r => !r.draft && !r.prerelease) || apiRes.data.find(r => !r.draft) || null;
    } else if (!apiRes.data.message) {
      releaseData = apiRes.data;
    }
  }
  if (releaseData) {
    tag = releaseData.tag_name;
    if (Array.isArray(releaseData.assets) && releaseData.assets.length) {
      return {
        ok: true, tag, source: 'api',
        releaseUrl: releaseData.html_url || `https://github.com/${repo}/releases/tag/${tag}`,
        publishedAt: releaseData.published_at || '',
        body: releaseData.body || '',
        assets: releaseData.assets.map(a => ({ name: a.name, url: a.browser_download_url, size: a.size || 0 }))
      };
    }
  }

  // Fallback: non-API endpoints (never hit api.github.com rate limits)
  if (tag === 'latest') {
    const page = await fetchText(`https://github.com/${repo}/releases`, cfg, 20000);
    if (page.ok) {
      const m = page.text.match(/\/releases\/tag\/([^"?#<]+)/);
      if (m) tag = decodeURIComponent(m[1]);
    }
    if (!tag || tag === 'latest') {
      const loc = await getRedirectFinalUrl(`https://github.com/${repo}/releases/latest`, cfg, 20000);
      const rm = loc.match(/\/releases\/tag\/([^/?#]+)/);
      if (rm) tag = decodeURIComponent(rm[1]);
    }
  }

  const htmlRes = await fetchText(`https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`, cfg, 20000);
  if (htmlRes.ok && htmlRes.text) {
    const re = /href="([^"]*\/releases\/download\/[^"]+)"/g;
    const seen = new Set();
    const assets = [];
    let m;
    while ((m = re.exec(htmlRes.text)) !== null) {
      let href = m[1].replace(/&amp;/g, '&');
      if (!href.startsWith('http')) href = 'https://github.com' + href;
      const name = decodeURIComponent(href.split('/').pop().split('?')[0]);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      assets.push({ name, url: href, size: 0 });
    }
    if (assets.length) {
      return {
        ok: true, tag, source: 'html',
        releaseUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
        publishedAt: '', body: '', assets
      };
    }
  }
  return { ok: false, error: `无法解析 ${repo} 的版本 ${tag} 资产（API 可能限流，HTML 兜底也未获取到资源）: ${apiRes.error || ''}` };
}

async function fetchReleaseList(repo, cfg, limit = 10) {
  const res = await fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=${limit + 5}`, cfg, 20000);
  if (res.ok && Array.isArray(res.data)) {
    const list = res.data.filter(r => !r.draft).slice(0, limit).map(r => ({
      tag: r.tag_name, name: r.name || r.tag_name, publishedAt: r.published_at || '', prerelease: Boolean(r.prerelease)
    }));
    if (list.length) return list;
  }
  const page = await fetchText(`https://github.com/${repo}/releases`, cfg, 20000);
  if (page.ok) {
    const tags = [];
    const re = /\/releases\/tag\/([^"?#<]+)/g;
    let m;
    while ((m = re.exec(page.text)) !== null) {
      const t = decodeURIComponent(m[1]);
      if (!tags.includes(t)) tags.push(t);
      if (tags.length >= limit) break;
    }
    return tags.map(t => ({ tag: t, name: t, publishedAt: '', prerelease: false }));
  }
  return [];
}

function versionNumbers(v) {
  const nums = String(v || '').match(/\d+/g);
  return nums ? nums.map(Number) : [];
}

function compareVersionTags(a, b) {
  const na = versionNumbers(a);
  const nb = versionNumbers(b);
  if (!na.length || !nb.length) return String(a) === String(b) ? 0 : 1;
  const len = Math.max(na.length, nb.length);
  for (let i = 0; i < len; i++) {
    const x = na[i] || 0;
    const y = nb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseRuntimeVersion(text, engineId) {
  const s = String(text || '');
  if (engineId === 'llamacpp') {
    const b = s.match(/build\s+(\d+)/i) || s.match(/\bb(\d{4,})\b/);
    if (b) return 'b' + b[1];
  }
  if (engineId === 'strata') {
    const sm = s.match(/strata\s+v?(\d+\.\d+\.\d+)/i);
    if (sm) return 'v' + sm[1];
  }
  const m = s.match(/v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/);
  return m ? m[0] : (s.trim().split(/\r?\n/)[0] || '').slice(0, 60);
}

function shellWrap(exe, args) {
  if (/\.(cmd|bat)$/i.test(exe) && process.platform === 'win32') {
    const clean = (s) => String(s).replace(/[\r\n"]/g, '');
    const quote = (s) => {
      const str = clean(s);
      if (/[\s&|<>^()%!]/.test(str)) return '"' + str + '"';
      return str;
    };
    const inner = [quote(exe), ...(args || []).map(quote)].join(' ');
    return {
      exe: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', '"' + inner + '"'],
      windowsVerbatimArguments: true
    };
  }
  return { exe, args };
}

function execWithOpts(exe, args, { cwd, env, timeout = 30000 } = {}) {
  const w = shellWrap(exe, args);
  return new Promise((resolve) => {
    execFile(w.exe, w.args, {
      cwd: cwd || undefined,
      env: env || process.env,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(w.windowsVerbatimArguments),
      timeout,
      maxBuffer: 32 * 1024 * 1024
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code || 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : ''
      });
    });
  });
}

function parseExpandedAssetsHtml(html) {
  const re = /href="([^"]*\/releases\/download\/[^"]+)"/g;
  const seen = new Set();
  const assets = [];
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    let href = m[1].replace(/&amp;/g, '&');
    if (!href.startsWith('http')) href = 'https://github.com' + href;
    const name = decodeURIComponent(href.split('/').pop().split('?')[0]);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    assets.push({ name, url: href, size: 0 });
  }
  return assets;
}

module.exports = {
  safeTag, normPath, isSubpathOf, isDangerousRoot, safeRemoveDir, extractArchive, extractZipMatching,
  walkDir, findBinaryInDir, flattenSingleDirIfNeeded, resolveReleaseAssets, fetchReleaseList,
  compareVersionTags, parseRuntimeVersion, shellWrap, execWithOpts, parseExpandedAssetsHtml, getTarExe
};
