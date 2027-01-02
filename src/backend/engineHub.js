'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getEngineConfig, getLaunchForEngine } = require('./configStore');
const { downloadFile, fetchJson, fetchText, buildProxiedGithubUrl, sha256File, safeUnlink } = require('./download');
const { EnvManager, WINDOWS_VERSION_PROFILES, UBUNTU_VERSION_PROFILES } = require('./envManager');
const { getAdapter, listAdapters, publicMeta, ENGINE_ORDER } = require('./engines/registry');
const {
  safeTag, normPath, isSubpathOf, safeRemoveDir, extractArchive, extractZipMatching,
  walkDir, findBinaryInDir, flattenSingleDirIfNeeded, resolveReleaseAssets, fetchReleaseList,
  compareVersionTags, parseRuntimeVersion, execWithOpts
} = require('./engines/common');

function nowStamp() { return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'); }

function entryId(e) {
  return e.id || normPath(e.external ? (e.binaryPath || e.versionDir || '') : (e.versionDir || e.binaryPath || ''));
}

function inferVariantFromPath(...parts) {
  const s = parts.filter(Boolean).join(' ').toLowerCase();
  if (/vulkan/.test(s)) return 'vulkan';
  if (/cuda[-_.]?12|cuda-12/.test(s)) return 'cuda12';
  if (/cuda[-_.]?13|cuda-13/.test(s)) return 'cuda13';
  if (/\bcpu\b|ubuntu-x64|win-x64-cpu/.test(s) && !/cuda/.test(s)) return '';
  return '';
}

const BINARY_BACKEND_VARIANTS = new Set(['vulkan', 'cuda12', 'cuda13', 'cuda', 'cpu']);
const BASALT_BINARY_VARIANTS = new Set(['win-x64', 'win-x64-ada', 'win-x64-ampere', 'win-x64-3060', 'local-sm75']);
function isBinaryBackendVariant(v) {
  return BINARY_BACKEND_VARIANTS.has(String(v || '').trim().toLowerCase());
}
function isEngineBinaryVariant(engineId, v) {
  const s = String(v || '').trim().toLowerCase();
  if (engineId === 'basalt') return BASALT_BINARY_VARIANTS.has(s);
  if (engineId === 'llamacpp') return BINARY_BACKEND_VARIANTS.has(s);
  return false; // Strata variant='control' 等运行模式标签绝不参与二进制选择
}
function looksLikeBasaltSm75Path(...parts) {
  // Only inspect the tail segments (version folder / bin dir / filename), not unrelated parent folder names
  const s = parts.filter(Boolean).map(p => String(p).split(/[\\/]/).slice(-3).join('/')).join(' ').toLowerCase();
  if (/ampere|win-x64|blackwell/.test(s)) return false;
  return /sm[_-]?75|turing/.test(s);
}

function entryVariantOf(entry) {
  if (!entry) return '';
  const v = String(entry.variant || '').trim();
  if (v && v !== 'auto') return v;
  return inferVariantFromPath(entry.versionDir, entry.binaryPath, entry.version);
}

function dirSize(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  try { for (const f of walkDir(dir, 8)) { try { total += fs.statSync(f).size; } catch (_) {} } } catch (_) {}
  return total;
}

class EngineHub {
  constructor(configStore, emit) {
    this.store = configStore;
    this.emit = emit || (() => {});
    this.activeJob = null;
    this.cancelController = null;
    this.versionCache = new Map();
    this.releaseCache = new Map();
    this.beforeUninstall = null; // async (engineId, entry) => void hook set by core (stops running server)
    this.envManager = new EnvManager(configStore, this.emit);
  }

  log(engineId, step, message) {
    this.emit('deploy-log', { engineId, step, message: `[${new Date().toLocaleTimeString()}] ${message}` });
  }

  progress(engineId, stepIndex, totalSteps, stepTitle, stepPercent = 0, detail = '', overallPercent = 0) {
    this.emit('deploy-progress', {
      engineId, stepIndex, totalSteps, stepTitle,
      percent: overallPercent,
      stepPercent: Math.round(stepPercent),
      detail, running: true
    });
  }

  findVersionForVariant(ecfg, variant, engineId = 'llamacpp') {
    if (!isEngineBinaryVariant(engineId, variant)) return null;
    const vWant = String(variant).trim().toLowerCase();
    const versions = Array.isArray(ecfg.versions) ? ecfg.versions : [];
    const alive = versions.filter(v => v && v.binaryPath && fs.existsSync(v.binaryPath));
    return alive.find(v => String(v.variant || '').toLowerCase() === vWant) ||
      alive.find(v => (!v.variant || v.variant === 'auto') && entryVariantOf(v) === vWant) ||
      (engineId === 'basalt' && vWant === 'local-sm75' ? alive.find(v => (!v.variant || v.variant === 'auto') && looksLikeBasaltSm75Path(v.versionDir, v.binaryPath, v.version)) : null) ||
      null;
  }

  applyVariantSelection(engineId, variant) {
    const id = engineId || 'llamacpp';
    const ecfg = getEngineConfig(this.store.get(), id);
    if (!isEngineBinaryVariant(id, variant)) {
      return { ok: true, matched: false, variant, binaryPath: ecfg.binaryPath || '' };
    }
    const entry = this.findVersionForVariant(ecfg, variant, id);
    if (entry) {
      this.saveActiveEntry(id, Object.assign({}, entry, { variant }), variant);
      return { ok: true, matched: true, variant, binaryPath: entry.binaryPath };
    }
    this.updateConfig(id, { variant });
    return { ok: true, matched: false, variant, binaryPath: ecfg.binaryPath || '' };
  }

  resolveExe(cfg, engineId, launch = null) {
    const adapter = getAdapter(engineId);
    const ecfg = getEngineConfig(cfg, engineId);
    const launchVar = launch && launch.variant && launch.variant !== 'auto' ? launch.variant : '';
    const cfgVar = ecfg.variant && ecfg.variant !== 'auto' ? ecfg.variant : '';
    // Only binary-selecting variants pick a different binary from versions list; Strata's variant='control'
    // is a run-mode label and must never override binaryPath via the versions list.
    const wantVar = isEngineBinaryVariant(engineId, launchVar) ? String(launchVar).toLowerCase()
      : (isEngineBinaryVariant(engineId, cfgVar) ? String(cfgVar).toLowerCase() : '');
    if (wantVar) {
      const match = this.findVersionForVariant(ecfg, wantVar, engineId);
      if (match && fs.existsSync(match.binaryPath)) return match.binaryPath;
    }
    if (engineId === 'basalt' && wantVar === 'local-sm75') {
      // Never return an Ampere/Blackwell prebuilt binary for the local sm_75 variant.
      const ownedByPrebuilt = (p) => (Array.isArray(ecfg.versions) ? ecfg.versions : []).some(v =>
        v && v.binaryPath && normPath(v.binaryPath) === normPath(p) && v.variant && v.variant !== 'local-sm75' && v.variant !== 'auto');
      const okLocal = (p) => Boolean(p && fs.existsSync(p) && looksLikeBasaltSm75Path(p) && !ownedByPrebuilt(p));
      if (okLocal(ecfg.binaryPath)) return ecfg.binaryPath;
      if (ecfg.versionDir && fs.existsSync(ecfg.versionDir)) {
        const found = adapter.findExe(ecfg.versionDir);
        if (okLocal(found)) return found;
      }
      return '';
    }
    if (ecfg.binaryPath && fs.existsSync(ecfg.binaryPath)) return ecfg.binaryPath;
    if (ecfg.versionDir && fs.existsSync(ecfg.versionDir)) {
      const found = adapter.findExe(ecfg.versionDir);
      if (found) return found;
    }
    if (engineId === 'seppia') return this.envManager.getBinaryPath();
    if (ecfg.installDir && fs.existsSync(ecfg.installDir)) {
      const direct = adapter.findExe(ecfg.installDir);
      if (direct) return direct;
    }
    return '';
  }

  async probeVersion(exe, engineId) {
    if (!exe || !fs.existsSync(exe)) return '';
    const adapter = getAdapter(engineId);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(exe).mtimeMs; } catch (_) {}
    const key = normPath(exe);
    const hit = this.versionCache.get(key);
    if (hit && hit.mtimeMs === mtimeMs && Date.now() - hit.at < 60000) return hit.version;
    let cwd = path.dirname(exe);
    if (engineId === 'basalt') {
      const root = this.findBasaltRoot(exe);
      if (root) cwd = root;
    }
    let res;
    try { res = await execWithOpts(exe, adapter.versionArgs, { cwd, timeout: 15000 }); } catch (_) { return ""; }
    const out = (res.stdout || '') + '\n' + (res.stderr || '');
    const v = parseRuntimeVersion(out, engineId);
    this.versionCache.set(key, { mtimeMs, version: v, at: Date.now() });
    return v;
  }

  findBasaltRoot(exePath) {
    let dir = path.dirname(exePath);
    for (let i = 0; i < 4; i++) {
      if (
        fs.existsSync(path.join(dir, 'pyproject.toml')) ||
        fs.existsSync(path.join(dir, 'requirements.txt')) ||
        fs.existsSync(path.join(dir, 'serve'))
      ) return dir;
      const p = path.dirname(dir);
      if (p === dir) break;
      dir = p;
    }
    return path.dirname(path.dirname(exePath));
  }

  async status(engineId, hw) {
    const id = engineId || this.store.get().activeEngineId || 'seppia';
    const adapter = getAdapter(id);
    const cfg = this.store.get();
    const ecfg = getEngineConfig(cfg, id);
    const exe = this.resolveExe(cfg, id);
    const runtimeVersion = exe ? await this.probeVersion(exe, id) : '';
    const versions = (Array.isArray(ecfg.versions) ? ecfg.versions : []).map(v => ({
      ...v,
      id: entryId(v),
      exists: Boolean(v.binaryPath && fs.existsSync(v.binaryPath))
    }));
    const curVariant = ecfg.variant || ecfg.cudaVariant || adapter.defaultVariant;
    let helpOk = Boolean(exe);
    if (id === 'seppia' && exe) {
      try { const help = await execWithOpts(exe, ['--help'], { timeout: 12000 }); helpOk = help.ok || Boolean(runtimeVersion); } catch (_) { helpOk = Boolean(runtimeVersion); }
    }

    return {
      id,
      meta: publicMeta(adapter),
      installed: Boolean(exe && helpOk),
      exe,
      binaryPath: ecfg.binaryPath || '',
      version: runtimeVersion,
      installedVersion: ecfg.installedVersion || runtimeVersion || '',
      versionDir: ecfg.versionDir || '',
      installDir: ecfg.installDir,
      variant: curVariant,
      resolvedVariant: adapter.resolveVariant ? adapter.resolveVariant(curVariant, hw || null) : curVariant,
      activeRepo: adapter.repoForVariant ? adapter.repoForVariant(curVariant, hw || null) : adapter.repo,
      cudaVariant: id === 'seppia' ? (ecfg.cudaVariant || curVariant) : undefined,
      engineVersion: ecfg.version || 'latest',
      versions,
      compatibility: adapter.compatibility(hw || null, curVariant),
      helpOk,
      binaryExists: Boolean(exe),
      activeJob: this.activeJob && this.activeJob.engineId === id
        ? { kind: this.activeJob.kind, title: this.activeJob.title, engineId: id } : null,
      anyActiveJob: this.activeJob ? { engineId: this.activeJob.engineId, title: this.activeJob.title } : null,
      windowsProfiles: WINDOWS_VERSION_PROFILES,
      ubuntuProfiles: UBUNTU_VERSION_PROFILES,
      ubuntuVersion: cfg.systemVersion.ubuntuVersion,
      ubuntuMode: cfg.systemVersion.ubuntuMode,
      wsl: hw ? hw.wsl : { available: false, distros: [] }
    };
  }

  async listStatuses(hw) {
    const out = [];
    for (const id of ENGINE_ORDER) out.push(await this.status(id, hw));
    return out;
  }

  variantAdapter(adapter, variant, hw) {
    if (!adapter.repoForVariant) return adapter;
    const repo = adapter.repoForVariant(variant, hw || null);
    return repo === adapter.repo ? adapter : { ...adapter, repo };
  }

  getReleasesCached(cacheKey) {
    const hit = this.releaseCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 300000) return Promise.resolve(hit.data);
    return null;
  }

  async listReleases(engineId, opts = {}) {
    const id = engineId || this.store.get().activeEngineId;
    const adapter = getAdapter(id);
    const ecfg = getEngineConfig(this.store.get(), id);
    if (id === 'basalt' && (opts.variant || ecfg.variant) === 'local-sm75') {
      return { ok: false, error: 'local-sm75 为本地源码编译版，无在线预编译安装包。请在「引擎管理」使用「导入本地引擎」选择编译产出的 bin/basalt（可运行开源包一键部署脚本自动编译）。' };
    }
    const vAdapter = this.variantAdapter(adapter, opts.variant || ecfg.variant || ecfg.cudaVariant, opts.hw || null);
    const cacheKey = `${id}:${vAdapter.repo}`;
    const cached = this.getReleasesCached(cacheKey);
    if (cached) return { ok: true, releases: cached, repo: vAdapter.repo };
    const releases = await fetchReleaseList(vAdapter.repo, this.store.get(), 12);
    this.releaseCache.set(cacheKey, { at: Date.now(), data: releases });
    return { ok: true, releases, repo: vAdapter.repo };
  }

  async resolveRelease(adapter, versionInput) {
    const cfg = this.store.get();
    const input = (versionInput || 'latest').trim() || 'latest';
    if (input === 'latest') return resolveReleaseAssets(adapter.repo, 'latest', cfg);
    const candidates = [input];
    if (/^\d/.test(input) && !input.startsWith('b')) candidates.push('v' + input);
    if (input.startsWith('v') && /^\d/.test(input.slice(1))) candidates.push(input.slice(1));
    let lastErr = '';
    for (const c of candidates) {
      const r = await resolveReleaseAssets(adapter.repo, c, cfg);
      if (r.ok) return r;
      lastErr = r.error;
    }
    return { ok: false, error: lastErr || `未找到版本 ${input}` };
  }

  async checkUpdate(engineId, opts = {}) {
    const id = engineId || this.store.get().activeEngineId;
    const adapter = getAdapter(id);
    const cfg = this.store.get();
    const ecfg = getEngineConfig(cfg, id);
    const versionInput = opts.version || ecfg.version || 'latest';
    const st = await this.status(id, null);
    const vAdapter = this.variantAdapter(adapter, opts.variant || ecfg.variant || ecfg.cudaVariant, opts.hw || null);
    try {
      const rel = await this.resolveRelease(vAdapter, versionInput);
      if (!rel.ok) return { ok: false, engineId: id, error: rel.error };
      const current = ecfg.installedVersion || st.installedVersion || st.version || '';
      let hasUpdate = false;
      if (!st.installed) hasUpdate = true;
      else if (current) {
        const cmp = compareVersionTags(rel.tag, current);
        hasUpdate = cmp !== 0 && !(cmp < 0);
        // Exact tag mismatch for build-style tags (b13710) also means an available different build
        if (String(current).toLowerCase() !== String(rel.tag).toLowerCase() && cmp === 0) hasUpdate = false;
      }
      return {
        ok: true, engineId: id, installed: st.installed, currentVersion: current,
        repo: vAdapter.repo,
        runtimeVersion: st.version, latestTag: rel.tag, hasUpdate,
        releaseUrl: rel.releaseUrl, publishedAt: rel.publishedAt || '',
        assetsCount: rel.assets.length
      };
    } catch (e) {
      return { ok: false, engineId: id, error: e.message };
    }
  }

  mirrorUrl(url) {
    const cfg = this.store.get();
    return buildProxiedGithubUrl(url, cfg.network && cfg.network.githubMirror);
  }

  async fetchShaMap(adapter, tag, checksumAsset) {
    if (!checksumAsset) return {};
    // Pass canonical URL so downloadFile races and fails over across the full mirror pool.
    const sumsUrl = checksumAsset.url || `https://github.com/${adapter.repo}/releases/download/${tag}/${checksumAsset.name}`;
    const tmp = path.join(os.tmpdir(), `udmax-sums-${Date.now()}.txt`);
    const r = await downloadFile({ url: sumsUrl, dest: tmp, config: this.store.get() });
    const map = {};
    if (r.ok && fs.existsSync(tmp)) {
      const text = fs.readFileSync(tmp, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
        if (m) map[path.basename(m[2].trim())] = m[1].toLowerCase();
      }
      safeUnlink(tmp);
    }
    return map;
  }

  upsertVersionEntry(ecfg, entry) {
    const id = entryId(entry);
    const list = (Array.isArray(ecfg.versions) ? ecfg.versions : []).filter(v => entryId(v) !== id);
    return [entry, ...list];
  }

  saveActiveEntry(engineId, entry, variant) {
    const adapter = getAdapter(engineId);
    const ecfg = getEngineConfig(this.store.get(), engineId);
    const nextVersions = this.upsertVersionEntry(ecfg, entry);
    const patch = {
      binaryPath: entry.binaryPath,
      versionDir: entry.versionDir || '',
      installedVersion: entry.version || '',
      versions: nextVersions
    };
    if (variant) {
      patch.variant = variant;
      if (engineId === 'seppia') patch.cudaVariant = variant;
    }
    this.store.updateEngine(engineId, patch);
  }

  async deployOnline({ engineId, version, variant, hw } = {}) {
    if (engineId === 'basalt' && variant === 'local-sm75') {
      throw new Error('local-sm75 为本地源码编译变体，不支持在线下载预编译包。请使用开源包的 install.sh 一键编译后，在引擎管理中「导入本地引擎」选择 bin/basalt。');
    }
    if (this.activeJob) throw new Error('已有引擎部署任务正在进行中，请等待完成或先取消');
    const id = engineId || this.store.get().activeEngineId || 'seppia';
    const adapter = getAdapter(id);
    const controller = new AbortController();
    this.cancelController = controller;
    this.activeJob = { kind: 'online', engineId: id, title: `在线部署 ${adapter.name}` };
    this.emit('deploy-started', { engineId: id, title: this.activeJob.title });

    try {
      const result = await this.runOnlineJob(id, adapter, { version, variant, hw }, controller.signal);
      this.emit('deploy-finished', { engineId: id, ok: true, exe: result.binaryPath, version: result.version, message: `${adapter.name} ${result.version} 部署完成` });
      return result;
    } catch (err) {
      const cancelled = Boolean(controller.signal.aborted || err.cancelled);
      this.emit('deploy-finished', { engineId: id, ok: false, cancelled, error: cancelled ? '部署已取消' : (err.message || String(err)) });
      throw err;
    } finally {
      this.activeJob = null;
      this.cancelController = null;
    }
  }

  async runOnlineJob(id, adapter, opts, signal) {
    const cfg = this.store.get();
    const ecfg = getEngineConfig(cfg, id);
    const installDir = ecfg.installDir;
    const versionsRoot = path.join(installDir, 'versions');
    const downloadDir = path.join(installDir, 'downloads');
    const toolsDir = path.join(installDir, 'tools');
    fs.mkdirSync(versionsRoot, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });

    const effVariant = adapter.resolveVariant(opts.variant || ecfg.variant || ecfg.cudaVariant || adapter.defaultVariant, opts.hw || null);
    const vAdapter = this.variantAdapter(adapter, effVariant, opts.hw || null);

    this.progress(id, 1, 4, '解析发行版本', 5, '正在查询 GitHub Release...', 5);
    this.log(id, 1, `正在解析 ${vAdapter.repo} 版本: ${opts.version || ecfg.version || 'latest'}（变体 ${effVariant}）`);
    const rel = await this.resolveRelease(vAdapter, opts.version || ecfg.version || 'latest');
    if (!rel.ok) throw new Error(rel.error);
    const picked = adapter.selectAssets(rel.assets, { variant: effVariant, hw: opts.hw || null, tag: rel.tag });
    if (picked) picked.variantUsed = effVariant;
    if (!picked.ok) throw new Error(picked.error);
    this.log(id, 1, `目标版本 ${rel.tag}，待下载 ${picked.files.length} 个文件：${picked.files.map(f => f.name).join('、')}`);

    const shaMap = await this.fetchShaMap(vAdapter, rel.tag, picked.checksumAsset);
    const localArchives = [];
    for (let i = 0; i < picked.files.length; i++) {
      const a = picked.files[i];
      const dest = path.join(downloadDir, a.name);
      const expectedSha = shaMap[a.name] || '';
      this.log(id, 2, `开始下载 ${a.name}`);
      const dl = await downloadFile({
        url: a.url,
        dest,
        expectedSize: a.size || 0,
        expectedSha256: expectedSha,
        config: this.store.get(),
        signal,
        label: a.name,
        onProgress: (p) => {
          const fileFrac = (i + p.percent / 100) / picked.files.length;
          const msg = p.statusMessage
            ? `${p.label || a.name} · ${p.statusMessage}`
            : `${p.label || a.name} · ${p.speedMBs || 0} MB/s · ${p.totalBytes ? p.percent + '%' : ''}`;
          this.progress(id, 2, 4, `下载安装包 (${i + 1}/${picked.files.length})`, fileFrac * 100,
            msg, 25 + Math.round(fileFrac * 45));
        }
      });
      if (dl.cancelled) { const e = new Error('下载已取消'); e.cancelled = true; throw e; }
      if (!dl.ok) throw new Error(dl.error || '下载失败');
      this.log(id, 2, `${a.name} 下载完成（${((dl.bytes || 0) / 1048576).toFixed(1)} MB${dl.skipped ? '，已存在跳过' : ''}）`);
      localArchives.push(dest);
    }

    this.progress(id, 3, 4, '解压并安装引擎文件', 10, '解压压缩包到临时目录...', 72);
    const tagDir = safeTag(rel.tag);
    const targetVersionDir = path.join(versionsRoot, tagDir);
    const staging = path.join(versionsRoot, `.incoming-${tagDir}-${Date.now()}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      for (const arch of localArchives) {
        this.log(id, 3, `解压 ${path.basename(arch)}`);
        await extractArchive(arch, staging);
      }
      const bundleDir = flattenSingleDirIfNeeded(staging);
      let exe = adapter.findExe(bundleDir);
      if (!exe) throw new Error(`压缩包中未找到 ${adapter.binaryNames.join(' / ')}`);
      // Move/flatten into targetVersionDir (same volume)
      if (fs.existsSync(targetVersionDir)) safeRemoveDir(targetVersionDir, [versionsRoot]);
      if (path.resolve(bundleDir) !== path.resolve(staging)) {
        fs.renameSync(bundleDir, targetVersionDir);
      } else {
        fs.renameSync(staging, targetVersionDir);
      }
      exe = adapter.findExe(targetVersionDir);
      if (!exe) throw new Error('安装后未找到引擎可执行文件');

      this.progress(id, 3, 4, '自检引擎环境', 60, '正在初始化依赖与验证版本...', 84);
      if (id === 'basalt') {
        const uvRes = await this.ensureBasaltEnv(exe, { signal, log: (m) => this.log(id, 3, m), bestEffort: true });
        if (uvRes && uvRes.warning) this.log(id, 3, '提示: ' + uvRes.warning);
      }

      const runtimeVersion = await this.probeVersion(exe, id);
      const entry = {
        id: normPath(targetVersionDir),
        version: rel.tag,
        runtimeVersion,
        versionDir: targetVersionDir,
        binaryPath: exe,
        variant: picked.variantUsed || effVariant,
        external: false,
        installedAt: new Date().toISOString()
      };
      this.progress(id, 4, 4, '注册并启用版本', 100, '写入引擎配置并设为当前版本', 98);
      this.saveActiveEntry(id, entry, picked.variantUsed || effVariant);
      this.log(id, 4, `版本 ${rel.tag}（运行时 ${runtimeVersion || '未知'}）已设为当前激活版本`);
      return { ok: true, version: rel.tag, runtimeVersion, binaryPath: exe, versionDir: targetVersionDir };
    } finally {
      try { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    }
  }

  cancelDeploy() {
    if (this.cancelController) {
      this.cancelController.abort();
      return { ok: true };
    }
    return { ok: false, error: '当前没有正在进行的部署任务' };
  }

  async importLocal({ engineId, path: inputPath, kind = 'auto', version = '', inPlace } = {}) {
    const id = engineId || this.store.get().activeEngineId || 'seppia';
    const adapter = getAdapter(id);
    if (!inputPath || !fs.existsSync(inputPath)) throw new Error('本地路径不存在: ' + inputPath);

    let realKind = kind;
    if (kind === 'auto' || !kind) {
      const st = fs.statSync(inputPath);
      if (st.isDirectory()) realKind = 'dir';
      else if (/\.exe$/i.test(inputPath)) realKind = 'exe';
      else if (/\.(zip|tar\.gz|tgz|tar|7z)$/i.test(inputPath)) realKind = 'zip';
      else realKind = 'exe'; // Linux ELF executables (e.g. bin/basalt) usually have no .exe suffix
    }

    let exe = '';
    let versionDir = '';
    let external = false;
    const labelHint = version ? safeTag(version) : safeTag(path.basename(inputPath).replace(/\.(zip|tar\.gz|tgz)$/i, ''));

    if (realKind === 'dir') {
      versionDir = path.resolve(inputPath);
      exe = adapter.findExe(inputPath);
      if (!exe) throw new Error(`在目录 ${inputPath} 下未找到 ${adapter.binaryNames.join(' / ')}`);
      if (inPlace === undefined || inPlace === null) inPlace = true; // default reference in place for directories
      external = Boolean(inPlace);
      if (!external) {
        const managed = path.join(getEngineConfig(this.store.get(), id).installDir, 'versions', labelHint);
        fs.mkdirSync(path.dirname(managed), { recursive: true });
        if (fs.existsSync(managed)) safeRemoveDir(managed, [path.join(getEngineConfig(this.store.get(), id).installDir, 'versions')]);
        fs.cpSync(inputPath, managed, { recursive: true });
        versionDir = managed;
        exe = adapter.findExe(managed);
      }
    } else if (realKind === 'exe') {
      exe = path.resolve(inputPath);
      versionDir = path.dirname(exe);
      external = inPlace !== false; // default reference single exe in place so DLL neighbors stay
      if (!external) {
        const installDir = getEngineConfig(this.store.get(), id).installDir;
        const managed = path.join(installDir, 'versions', 'import-' + labelHint);
        fs.mkdirSync(managed, { recursive: true });
        const destExe = path.join(managed, path.basename(exe));
        fs.copyFileSync(exe, destExe);
        exe = destExe;
        versionDir = managed;
      }
    } else {
      // zip / tar.gz archive -> always extract into managed versions dir
      const installDir = getEngineConfig(this.store.get(), id).installDir;
      const managed = path.join(installDir, 'versions', 'import-' + labelHint);
      fs.mkdirSync(managed, { recursive: true });
      await extractArchive(path.resolve(inputPath), managed);
      const flat = flattenSingleDirIfNeeded(managed);
      let foundExe = adapter.findExe(flat);
      if (!foundExe) {
        try { fs.rmSync(managed, { recursive: true, force: true }); } catch (_) {}
        throw new Error(`导入压缩包中未找到 ${adapter.binaryNames.join(' / ')}`);
      }
      if (path.resolve(flat) !== path.resolve(managed)) {
        const tmpMoved = path.join(installDir, 'versions', `.mv-${Date.now()}`);
        fs.renameSync(flat, tmpMoved);
        fs.rmSync(managed, { recursive: true, force: true });
        fs.renameSync(tmpMoved, managed);
        exe = adapter.findExe(managed);
      } else {
        exe = foundExe;
      }
      versionDir = managed;
      external = false;
    }

    const runtimeVersion = await this.probeVersion(exe, id);
    const versionLabel = version || runtimeVersion || 'local-' + nowStamp().slice(5, 16);
    const ecfg = getEngineConfig(this.store.get(), id);
    const detectedVar = inferVariantFromPath(inputPath, versionDir, exe);
    const looksPrebuiltRelease = /(ampere|blackwell|win-x64|cuda[-_.]\d)/i.test(versionDir + ' ' + exe);
    const tagLocalSm75 = looksLikeBasaltSm75Path(inputPath, versionDir, exe) ||
      (realKind === 'exe' && !looksPrebuiltRelease && (ecfg.variant === 'auto' || ecfg.variant === 'local-sm75'));
    const entryVar = id === 'basalt' && tagLocalSm75
      ? 'local-sm75'
      : (detectedVar || (ecfg.variant && ecfg.variant !== 'auto' ? ecfg.variant : adapter.defaultVariant));
    const entry = {
      id: entryId({ external, versionDir, binaryPath: exe }),
      version: versionLabel,
      runtimeVersion,
      versionDir,
      binaryPath: exe,
      variant: entryVar,
      external: Boolean(external),
      installedAt: new Date().toISOString()
    };
    this.saveActiveEntry(id, entry, entryVar);
    return { ok: true, engineId: id, version: versionLabel, binaryPath: exe, external: entry.external };
  }

  switchVersion({ engineId, id, versionDir, binaryPath, version } = {}) {
    const eid = engineId || this.store.get().activeEngineId || 'seppia';
    const ecfg = getEngineConfig(this.store.get(), eid);
    const list = Array.isArray(ecfg.versions) ? ecfg.versions : [];
    const match = list.find(v =>
      (id && entryId(v) === id) ||
      (versionDir && normPath(v.versionDir || '') === normPath(versionDir)) ||
      (binaryPath && normPath(v.binaryPath || '') === normPath(binaryPath)) ||
      (version && v.version === version)
    );
    if (!match) throw new Error('未找到指定的已安装引擎版本');
    if (match.binaryPath && !fs.existsSync(match.binaryPath)) throw new Error('该版本的二进制文件已不存在: ' + match.binaryPath);
    const patch = {
      binaryPath: match.binaryPath,
      versionDir: match.versionDir || '',
      installedVersion: match.version || ''
    };
    if (match.variant) {
      patch.variant = match.variant;
      if (eid === 'seppia') patch.cudaVariant = match.variant;
    }
    this.store.updateEngine(eid, patch);
    return { ok: true, active: match };
  }

  setActive(engineId) {
    const id = engineId || 'seppia';
    getAdapter(id);
    this.store.update({ activeEngineId: id });
    return { ok: true, activeEngineId: id };
  }

  updateConfig(engineId, patch = {}) {
    const id = engineId || 'seppia';
    getAdapter(id);
    let next = patch || {};
    if (next && next.variant && next.binaryPath === undefined) {
      const ecfg = getEngineConfig(this.store.get(), id);
      const prevVar = ecfg.variant || ecfg.cudaVariant || '';
      if (next.variant !== prevVar) {
        const match = this.findVersionForVariant(ecfg, next.variant, id);
        if (match && match.binaryPath) {
          next = Object.assign({}, next, {
            binaryPath: match.binaryPath,
            versionDir: match.versionDir || path.dirname(match.binaryPath),
            installedVersion: match.version || ''
          });
          if (id === 'seppia') next.cudaVariant = next.variant;
        }
      }
    }
    this.store.updateEngine(id, next);
    return { ok: true, config: getEngineConfig(this.store.get(), id) };
  }

  async uninstall({ engineId, id, versionDir, binaryPath, version, all = false } = {}) {
    const eid = engineId || this.store.get().activeEngineId || 'seppia';
    const cfg = this.store.get();
    const ecfg = getEngineConfig(cfg, eid);
    const versionsRoot = path.join(ecfg.installDir, 'versions');
    let list = Array.isArray(ecfg.versions) ? ecfg.versions.slice() : [];

    let targets = [];
    if (all) {
      targets = list.slice();
      // Also include current legacy active pointer if not in versions list (e.g. old seppia install at installDir/bin)
      if (ecfg.binaryPath && fs.existsSync(ecfg.binaryPath) && !targets.some(t => normPath(t.binaryPath) === normPath(ecfg.binaryPath))) {
        targets.push({ version: ecfg.installedVersion || 'current', binaryPath: ecfg.binaryPath, versionDir: ecfg.versionDir || '', external: false });
      }
    } else {
      const found = list.find(v =>
        (id && entryId(v) === id) ||
        (versionDir && normPath(v.versionDir || '') === normPath(versionDir)) ||
        (binaryPath && normPath(v.binaryPath || '') === normPath(binaryPath)) ||
        (version && v.version === version)
      );
      if (found) targets = [found];
      else if (versionDir || binaryPath) {
        const p = path.resolve(versionDir || path.dirname(binaryPath));
        if (isSubpathOf(versionsRoot, p)) targets = [{ version: version || '', versionDir: p, binaryPath: binaryPath || '', external: false }];
      }
    }
    if (!targets.length) return { ok: false, error: '未找到要卸载的版本记录' };

    const removedManaged = [];
    const unlinkedExternal = [];
    let freedBytes = 0;

    for (const t of targets) {
      const tDir = t.versionDir ? path.resolve(t.versionDir) : '';
      const isManagedInside = Boolean(tDir && isSubpathOf(versionsRoot, tDir));
      if (this.beforeUninstall) {
        try { await this.beforeUninstall(eid, t); } catch (_) {}
      }
      if (t.external || !isManagedInside) {
        // External reference or outside managed versions root -> NEVER delete files on disk
        unlinkedExternal.push(t.binaryPath || tDir);
      } else {
        freedBytes += dirSize(tDir);
        safeRemoveDir(tDir, [versionsRoot]);
        removedManaged.push(tDir);
      }
      const idStr = entryId(t);
      list = list.filter(v => entryId(v) !== idStr && !(tDir && v.versionDir && normPath(v.versionDir) === normPath(tDir)));
    }

    // If nothing matched list for `all`, reset list
    if (all) list = [];
    const removedActive = targets.some(t =>
      (t.binaryPath && ecfg.binaryPath && normPath(t.binaryPath) === normPath(ecfg.binaryPath)) ||
      (t.versionDir && ecfg.versionDir && normPath(t.versionDir) === normPath(ecfg.versionDir))
    );

    const patch = { versions: list };
    if (all || removedActive) {
      const next = list.find(v => v.binaryPath && fs.existsSync(v.binaryPath)) || null;
      patch.binaryPath = next ? next.binaryPath : '';
      patch.versionDir = next ? (next.versionDir || '') : '';
      patch.installedVersion = next ? (next.version || '') : '';
    }
    this.store.updateEngine(eid, patch);
    return { ok: true, removedManaged, unlinkedExternal, freedBytes };
  }

  async runDoctor(engineId, modelPath) {
    const id = engineId || this.store.get().activeEngineId || 'seppia';
    if (id === 'seppia') {
      return this.envManager.runDoctor(modelPath);
    }
    const exe = this.resolveExe(this.store.get(), id);
    if (!exe) throw new Error(`尚未安装 ${getAdapter(id).name}，请先在线部署或本地导入引擎。`);
    if (id === 'llamacpp') {
      const [v, dev] = await Promise.all([
        execWithOpts(exe, ['--version'], { timeout: 20000 }),
        execWithOpts(exe, ['--list-devices'], { timeout: 20000 })
      ]);
      const output = [
        '$ llama-server --version',
        (v.stdout || v.stderr || '').trim(),
        '',
        '$ llama-server --list-devices',
        (dev.stdout || dev.stderr || dev.error || '').trim()
      ].join('\n');
      return { ok: v.ok, code: v.code, output };
    }
    const adapter = getAdapter(id);
    if (id === 'basalt') {
      const cwd = this.findBasaltRoot(exe);
      const [v, plan] = await Promise.all([
        execWithOpts(exe, ['--version'], { cwd, timeout: 20000 }),
        execWithOpts(exe, ['--gpu-plan'], { cwd, timeout: 30000 })
      ]);
      const venvPy = path.join(cwd, '.venv', 'Scripts', 'python.exe');
      const venvOk = fs.existsSync(venvPy);
      const py = venvOk ? await execWithOpts(venvPy, ['--version'], { cwd, timeout: 15000 }) : null;
      const cublasOk = fs.existsSync(path.join(path.dirname(exe), 'cublas64_13.dll'));
      const parts = [
        '$ basalt --version',
        (v.stdout || v.stderr || v.error || '').trim(),
        '',
        '$ basalt --gpu-plan',
        (plan.stdout || plan.stderr || plan.error || '').trim(),
        '',
        `cuBLAS 13 DLL: ${cublasOk ? '已找到 (bin/cublas64_13.dll)' : '未找到（可在引擎管理点击「一键下载 cuBLAS 13」，3060 整合包已自带）'}`,
        venvOk
          ? `.venv Python: ${((py && (py.stdout || py.stderr)) || '').trim() || '就绪'}`
          : '[UDMAX 提示] 未找到 .venv Python 环境。可点击下方「初始化 Python 环境」自动执行 uv sync / uv pip install。'
      ];
      return { ok: Boolean(v.ok && plan.ok), exitOk: Boolean(v.ok && plan.ok), code: plan.code, output: parts.join('\n') };
    }
    const spec = adapter.doctorArgs({ exePath: exe });
    const r = await execWithOpts(exe, spec.args, { cwd: spec.cwd || path.dirname(exe), timeout: spec.timeout || 60000 });
    const text = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
    return { ok: r.ok || Boolean(spec.okWithNonZero), exitOk: r.ok, code: r.code, output: text || r.error };
  }

  async ensureUvTool(installDir) {
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'uv.exe' : 'uv';
    const toolsDir = path.join(installDir, 'tools');
    let uvExe = path.join(toolsDir, binName);
    if (fs.existsSync(uvExe)) return uvExe;
    const found = findBinaryInDir(toolsDir, [binName]);
    if (found) return found;
    if (!isWin) {
      try {
        const sysUv = await execWithOpts('uv', ['--version'], { timeout: 5000 });
        if (sysUv.ok) return 'uv';
      } catch (_) {}
    }
    fs.mkdirSync(toolsDir, { recursive: true });
    const assetName = isWin ? 'uv-x86_64-pc-windows-msvc.zip'
      : (process.arch === 'arm64' ? 'uv-aarch64-unknown-linux-gnu.tar.gz' : 'uv-x86_64-unknown-linux-gnu.tar.gz');
    const zipPath = path.join(toolsDir, isWin ? 'uv-download.zip' : 'uv-download.tar.gz');
    const url = 'https://github.com/astral-sh/uv/releases/latest/download/' + assetName;
    const dl = await downloadFile({ url, dest: zipPath, config: this.store.get() });
    if (!dl.ok) throw new Error('下载 uv 工具失败: ' + (dl.error || ''));
    const extractDir = path.join(toolsDir, 'uv-pkg');
    await extractArchive(zipPath, extractDir);
    const extractedExe = findBinaryInDir(extractDir, [binName]);
    if (!extractedExe) throw new Error(`uv 压缩包内未找到 ${binName}`);
    fs.copyFileSync(extractedExe, uvExe);
    if (!isWin) fs.chmodSync(uvExe, 0o755);
    return uvExe;
  }

  async ensureBasaltEnv(exePath, { signal, log = () => {}, bestEffort = false } = {}) {
    const ecfg = getEngineConfig(this.store.get(), 'basalt');
    const root = this.findBasaltRoot(exePath || this.resolveExe(this.store.get(), 'basalt'));
    try {
      const hasPyproject = fs.existsSync(path.join(root, 'pyproject.toml'));
      const hasReqs = fs.existsSync(path.join(root, 'requirements.txt'));
      if (!hasPyproject && !hasReqs) {
        const msg = `在 ${root} 未找到 pyproject.toml 或 requirements.txt，无法自动安装 Python 依赖。`;
        if (bestEffort) return { ok: false, warning: msg };
        throw new Error(msg);
      }
      const uvExe = await this.ensureUvTool(ecfg.installDir);
      const env = { ...process.env, UV_NO_PROGRESS: '1' };
      env.UV_HTTP_TIMEOUT = env.UV_HTTP_TIMEOUT || '60';
      env.UV_HTTP_RETRIES = env.UV_HTTP_RETRIES || '5';
      if (process.platform !== 'win32') env.UV_PYTHON_PREFERENCE = env.UV_PYTHON_PREFERENCE || 'system';
      const mirror = this.store.get().network.pypiMirror;
      if (mirror) {
        env.UV_DEFAULT_INDEX = mirror;
        env.UV_INDEX_URL = mirror;
      }
      if (hasPyproject) {
        log(`已就绪 uv: ${uvExe}，在 ${root} 执行 uv sync（首次需下载 Python 与依赖包）...`);
        const r = await execWithOpts(uvExe, ['sync'], { cwd: root, env, timeout: 1200000 });
        if (!r.ok) {
          const msg = 'uv sync 未成功完成: ' + (r.stderr || r.stdout || r.error).slice(-500);
          if (bestEffort) return { ok: false, warning: msg };
          throw new Error(msg);
        }
        log('uv sync 完成，Basalt Python 虚拟环境已创建');
        return { ok: true, text: (r.stdout || '') + '\n' + (r.stderr || '') };
      }

      log(`检测到整合包 requirements.txt（无 pyproject.toml），使用 uv venv + uv pip install 初始化 Python 3.12 环境...`);
      const vr = await execWithOpts(uvExe, ['venv', '--python', '3.12', '.venv'], { cwd: root, env, timeout: 600000 });
      if (!vr.ok) {
        const msg = 'uv venv 创建失败: ' + (vr.stderr || vr.stdout || vr.error).slice(-500);
        if (bestEffort) return { ok: false, warning: msg };
        throw new Error(msg);
      }
      const venvPy = process.platform === 'win32'
        ? path.join(root, '.venv', 'Scripts', 'python.exe')
        : path.join(root, '.venv', 'bin', 'python');
      log('虚拟环境已创建，正在安装 requirements.txt 锁定依赖...');
      const pr = await execWithOpts(uvExe, ['pip', 'install', '--python', venvPy, '-r', 'requirements.txt'], { cwd: root, env, timeout: 1200000 });
      if (!pr.ok) {
        const msg = 'uv pip install 依赖安装失败: ' + (pr.stderr || pr.stdout || pr.error).slice(-500);
        if (bestEffort) return { ok: false, warning: msg };
        throw new Error(msg);
      }
      log('Python 依赖安装完成');
      return { ok: true, text: (vr.stdout || '') + '\n' + (pr.stdout || '') + '\n' + (pr.stderr || '') };
    } catch (e) {
      if (bestEffort) return { ok: false, warning: e.message };
      throw e;
    }
  }

  async fetchCublas(engineId = 'basalt') {
    const cfg = this.store.get();
    const ecfg = getEngineConfig(cfg, engineId);
    const exe = this.resolveExe(cfg, engineId) || (ecfg.binaryPath || '');
    let binDir = path.join(ecfg.installDir, 'versions', '_current', 'bin');
    if (exe) binDir = path.dirname(exe);
    else {
      const found = adapterBinFallback(ecfg.installDir);
      if (found) binDir = path.dirname(found);
    }
    if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });

    if (process.platform !== 'win32') {
      let url = 'https://developer.download.nvidia.com/compute/cuda/redist/libcublas/linux-x86_64/libcublas-linux-x86_64-13.2.0.9-archive.tar.xz';
      try {
        const meta = await fetchJson('https://developer.download.nvidia.com/compute/cuda/redist/redistrib_13.1.0.json', cfg, 20000);
        const entry = meta.ok && meta.data && meta.data.libcublas && meta.data.libcublas['linux-x86_64'];
        if (entry && entry.relative_path) url = 'https://developer.download.nvidia.com/compute/cuda/redist/' + entry.relative_path;
      } catch (_) {}
      const archivePath = path.join(ecfg.installDir, 'downloads', path.basename(url));
      this.emit('cublas-progress', { percent: 5, message: '开始下载 NVIDIA libcublas (Linux)...' });
      const dl = await downloadFile({
        url, dest: archivePath, config: cfg, label: 'libcublas',
        onProgress: (p) => this.emit('cublas-progress', { percent: p.percent, speedMBs: p.speedMBs, message: `下载 libcublas: ${p.percent}% (${p.speedMBs} MB/s)` })
      });
      if (!dl.ok) throw new Error('下载 cuBLAS 失败: ' + (dl.error || ''));
      this.emit('cublas-progress', { percent: 92, message: '正在提取 libcublas.so.13 / libcublasLt.so.13...' });
      const tmpOut = path.join(ecfg.installDir, 'downloads', 'cublas-extract');
      await extractArchive(archivePath, tmpOut);
      const found = [];
      for (const name of walkDir(tmpOut, 5)) {
        const base = path.basename(name);
        if (/^libcublas(Lt)?\.so\.13(\.|$)/.test(base) || /^libcudart\.so\.13/.test(base)) {
          if (fs.lstatSync(name).isFile() && !name.includes('static')) {
            fs.copyFileSync(name, path.join(binDir, base));
            found.push(base);
          }
        }
      }
      try { fs.rmSync(tmpOut, { recursive: true, force: true }); } catch (_) {}
      if (!found.length) throw new Error('压缩包内未提取到 libcublas.so.13');
      this.emit('cublas-progress', { percent: 100, message: 'cuBLAS 库已放置到 ' + binDir });
      return { ok: true, dir: binDir, files: found };
    }

    let url = 'https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/libcublas-windows-x86_64-13.2.0.9-archive.zip';
    let sha256 = 'ffefe0885c8d94d07eb544e5f9520d0c56c0726df5f16e8db9803d9628832f5d';
    try {
      const meta = await fetchJson('https://developer.download.nvidia.com/compute/cuda/redist/redistrib_13.1.0.json', cfg, 20000);
      const entry = meta.ok && meta.data && meta.data.libcublas && meta.data.libcublas['windows-x86_64'];
      if (entry && entry.relative_path) {
        url = 'https://developer.download.nvidia.com/compute/cuda/redist/' + entry.relative_path;
        if (entry.sha256 && /^[0-9a-f]{64}$/i.test(entry.sha256)) sha256 = entry.sha256;
      }
    } catch (_) {}

    const zipPath = path.join(ecfg.installDir, 'downloads', path.basename(url));
    this.emit('cublas-progress', { percent: 5, message: '开始下载 NVIDIA libcublas (~400MB)...' });
    const dl = await downloadFile({
      url, dest: zipPath, expectedSha256: sha256, config: cfg,
      label: 'libcublas',
      onProgress: (p) => this.emit('cublas-progress', { percent: p.percent, speedMBs: p.speedMBs, message: `下载 libcublas: ${p.percent}% (${p.speedMBs} MB/s)` })
    });
    if (!dl.ok) throw new Error('下载 cuBLAS 失败: ' + (dl.error || ''));
    this.emit('cublas-progress', { percent: 95, message: '正在提取 cublas64_13.dll 与 cublasLt64_13.dll...' });
    const extracted = await extractZipMatching(zipPath, binDir, ['cublas64_13.dll', 'cublaslt64_13.dll']);
    if (!extracted.length) throw new Error('压缩包内未提取到 cuBLAS DLL，请检查压缩包内容');
    this.emit('cublas-progress', { percent: 100, message: 'cuBLAS DLL 已放置到 ' + binDir });
    return { ok: true, dir: binDir, files: extracted };
  }
}

function adapterBinFallback(installDir) {
  return findBinaryInDir(installDir, ['basalt.exe']);
}

module.exports = { EngineHub, dirSize, entryVariantOf, inferVariantFromPath, isBinaryBackendVariant, isEngineBinaryVariant, looksLikeBasaltSm75Path };
