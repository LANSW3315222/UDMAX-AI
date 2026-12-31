'use strict';

const fs = require('fs');
const path = require('path');
const { analyzeModelPath, isSidecarName } = require('./modelManager');
const { matchStrataFamily, componentInstalledInOverview } = require('./strataEngines');
const { gpuCompatForEngine } = require('./hardwareRecommend');
const { getAdapter } = require('./engines/registry');

const SKIP_DIR_NAMES = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata',
  '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
  'documents and settings', 'node_modules', '.git', '.hg', '.svn',
  '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'msocache', 'config.msi'
]);

const ENGINE_IDS = ['llamacpp', 'strata', 'seppia', 'basalt'];

function listDrives() {
  const out = [];
  if (process.platform !== 'win32') return ['/'];
  for (let c = 67; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':\\';
    try {
      if (fs.existsSync(root) && fs.statSync(root).isDirectory()) out.push(root);
    } catch (_) {}
  }
  return out;
}

function normalizePathKey(p) {
  try { return path.resolve(p).toLowerCase(); } catch (_) { return String(p || '').toLowerCase(); }
}

function isStrataSpecialtyModel(rec, sm) {
  if (!sm) return false;
  if (sm.family && sm.family !== 'qwen') return true;
  const text = `${rec.name || ''} ${rec.path || ''} ${sm.arch || ''}`.toLowerCase();
  return /flash[-_ ]?next|qwen3\.8|qwen4exp|qwen3[-_ ]?next|qwen4[-_ ]?35b/.test(text);
}

function bestGpuLevel(engineId, gpus, variant) {
  if (!gpus || !gpus.length) return { level: 'warn', reason: '未检测到显卡信息，请确认显卡驱动' };
  const list = gpus.map(g => ({ g, r: gpuCompatForEngine(engineId, g, variant) }));
  const ok = list.find(x => x.r.level === 'ok');
  if (ok) return { level: 'ok', reason: '' };
  const warn = list.find(x => x.r.level === 'warn');
  if (warn) return { level: 'warn', reason: warn.r.reason || warn.r.label || '' };
  const bad = list[0];
  return { level: 'bad', reason: bad.r.reason || bad.r.label || '当前显卡架构不受支持' };
}

function classifyModelForEngines(rec, ctx = {}) {
  const gpus = ctx.gpus || [];
  const variantByEngine = ctx.variantByEngine || {};
  const format = rec.format;
  const missingCount = (rec.missingShards || []).length;
  const sm = (format === 'gguf' || format === 'strata') ? matchStrataFamily(rec) : null;

  let strataInstalled = null;
  if (sm && ctx.strataOverview) {
    try { strataInstalled = Boolean(componentInstalledInOverview(ctx.strataOverview, sm)); } catch (_) { strataInstalled = null; }
  }

  let strataInfo = null;
  if (sm) {
    const stratumRow = (ctx.strataOverview && Array.isArray(ctx.strataOverview.shapes))
      ? ctx.strataOverview.shapes.find(s => s.shape === sm.shape) : null;
    const genericUsable = ctx.strataOverview ? Boolean(ctx.strataOverview.genericUsable) : null;
    strataInfo = {
      family: sm.family, modelSize: sm.modelSize, label: sm.label, shortLabel: sm.shortLabel,
      component: sm.component, engineKind: sm.engineKind, shape: sm.shape,
      installed: sm.engineKind === 'generic' ? genericUsable : (stratumRow ? componentInstalledInOverview(ctx.strataOverview, sm) : strataInstalled)
    };
  }

  const formatEngines = format === 'gguf' ? ['llamacpp', 'strata', 'seppia']
    : format === 'safetensors' ? ['seppia']
      : format === 'basalt' ? ['basalt']
        : format === 'strata' ? ['strata'] : [];

  const strataSpecial = isStrataSpecialtyModel(rec, sm);
  const isMuse = rec.family === 'muse' || (sm && sm.family === 'glimmer') || /glimmer/i.test(rec.name || '');

  const engines = formatEngines.map(eid => {
    const g = bestGpuLevel(eid, gpus, variantByEngine[eid] || 'auto');
    let level = g.level;
    let reason = g.reason || '';
    const notes = [];

    if (eid === 'llamacpp') {
      if (!reason) reason = 'llama.cpp 通用 GGUF 引擎，生态兼容性最好';
      if (rec.family !== 'muse' && sm && !strataSpecial) notes.push('通用 GGUF 模型首选');
      if (sm && !strataSpecial && !isMuse && /flash[-_ ]?next|qwen4exp/i.test(`${rec.name} ${rec.path}`)) {
        notes.length = 0; notes.push('新架构 GGUF，若当前 llama.cpp 版本未支持该架构可改用 Strata');
        if (level === 'ok') level = 'warn';
      }
    } else if (eid === 'strata') {
      if (format === 'strata') {
        notes.push('Strata 原生模型包');
      } else if (strataSpecial) {
        notes.push(`匹配 ${sm.shortLabel}（${sm.family}${sm.modelSize ? ' / ' + sm.modelSize : ''}）`);
      } else {
        notes.push(`模型未明确匹配 Strata 专项族，默认回退 qwen 族，通用模型推荐 llama.cpp`);
        if (level === 'ok') level = 'warn';
      }
      if (sm) {
        if (strataInfo.installed === true) notes.push(`${sm.component} 组件已就绪`);
        else if (strataInfo.installed === false) notes.push(`需下载 ${sm.component} 组件（UDMAX 启动时自动安装）`);
      }
    } else if (eid === 'seppia') {
      if (format === 'safetensors') notes.push('Seppia 支持 Safetensors 原生目录');
      else notes.push('Seppia GGUF 推理');
      if (isMuse) {
        notes.push('稠密 30B 模型在有限显存下易溢出，更推荐 llama.cpp');
        if (level === 'ok') level = 'warn';
      }
      const okGpu = gpus.find(gpu => gpuCompatForEngine('seppia', gpu).level === 'ok');
      if (okGpu) notes.push(`可用显卡: ${okGpu.name || 'sm_86/89/120'}`);
      else if (level !== 'bad') { level = 'bad'; reason = reason || '本机无 sm_86/89/120 显卡，Seppia 预编译版不可用'; }
    } else if (eid === 'basalt') {
      notes.push('Basalt 专家包格式（.basalt）');
    }
    if (reason && level === 'bad') notes.unshift(reason);
    else if (reason && level === 'warn') notes.unshift(reason);
    return { engineId: eid, level, reason: notes.filter(Boolean).join('；') };
  });

  let recommendedEngine = 'llamacpp';
  if (format === 'basalt') recommendedEngine = 'basalt';
  else if (format === 'strata') recommendedEngine = 'strata';
  else if (format === 'safetensors') recommendedEngine = 'seppia';
  else if (isMuse) recommendedEngine = 'llamacpp';
  else if (strataSpecial) recommendedEngine = 'strata';
  else recommendedEngine = 'llamacpp';

  const recEntry = engines.find(e => e.engineId === recommendedEngine);
  if (recEntry && recEntry.level === 'bad') {
    const fallback = engines.find(e => e.level !== 'bad');
    if (fallback) recommendedEngine = fallback.engineId;
  }

  return { recommendedEngine, engines, strataMatch: strataInfo, missingCount };
}

function summarizeItems(items) {
  const stats = { total: items.length, recommended: { llamacpp: 0, strata: 0, seppia: 0, basalt: 0 }, inLibrary: 0, incomplete: 0 };
  for (const it of items) {
    if (stats.recommended[it.recommendedEngine] !== undefined) stats.recommended[it.recommendedEngine]++;
    if (it.alreadyInLibrary) stats.inLibrary++;
    if (it.missingCount) stats.incomplete++;
  }
  return stats;
}

function buildRadarItemFromPath(p, ctx) {
  const rec = analyzeModelPath(p);
  if (!rec || !rec.ok) return null;
  const cls = classifyModelForEngines(rec, ctx);
  const existingId = ctx.existingByPath ? ctx.existingByPath.get(normalizePathKey(rec.path)) : '';
  return {
    id: rec.id,
    name: rec.name,
    path: rec.path,
    foundPath: p,
    dir: path.dirname(rec.path),
    format: rec.format,
    sizeBytes: rec.sizeBytes || 0,
    sizeGiB: rec.sizeGiB || 0,
    shardInfo: rec.shardInfo || '',
    missingCount: cls.missingCount,
    missingSample: (rec.missingShards || []).slice(0, 3),
    family: rec.family || 'generic',
    hasVision: Boolean(rec.visionPath),
    hasDrafter: Boolean(rec.drafterPath),
    hasPle: Boolean(rec.plePath),
    recommendedEngine: cls.recommendedEngine,
    engines: cls.engines,
    strataMatch: cls.strataMatch,
    alreadyInLibrary: Boolean(existingId),
    existingModelId: existingId || ''
  };
}

class ModelRadar {
  constructor({ modelManager, store, emit, getHardware, getStrataOverview, getEngineConfigById } = {}) {
    this.modelManager = modelManager;
    this.store = store;
    this.emit = emit || (() => {});
    this.getHardware = getHardware || (async () => null);
    this.getStrataOverview = getStrataOverview || (async () => null);
    this.getEngineConfigById = getEngineConfigById || (() => ({}));
    this.job = null;
    this.seq = 0;
  }

  _snapshot(job, extra = {}) {
    const items = job ? job.items.slice() : [];
    return Object.assign({
      scanId: job ? job.scanId : '',
      status: job ? job.status : 'idle',
      path: job ? job.path : '',
      startedAt: job ? job.startedAt : 0,
      finishedAt: job ? job.finishedAt : 0,
      scannedDirs: job ? job.scannedDirs : 0,
      scannedFiles: job ? job.scannedFiles : 0,
      skippedDirs: job ? job.skippedDirs : 0,
      currentDir: job ? job.currentDir : '',
      elapsedMs: job ? ((job.finishedAt || Date.now()) - job.startedAt) : 0,
      message: job ? job.message || '' : '',
      items
    }, extra);
  }

  getStatus() {
    return this._snapshot(this.job);
  }

  cancelScan() {
    if (this.job && this.job.status === 'running') {
      this.job.cancelRequested = true;
      this.job.message = '正在取消扫描...';
      this.emit('radar-progress', this._snapshot(this.job, { newItems: [] }));
    }
    return { ok: true };
  }

  async startScan({ path: rootInput, maxDepth } = {}) {
    const raw = String(rootInput || '').trim();
    if (!raw) throw new Error('请填写要扫描的文件夹路径或硬盘分区（如 D:\\ 或 D:\\Models）');
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) throw new Error('扫描路径不存在: ' + resolved);
    let scanRoot = resolved;
    if (fs.statSync(resolved).isFile()) scanRoot = path.dirname(resolved);
    const st = fs.statSync(scanRoot);
    if (!st.isDirectory()) throw new Error('扫描路径不是文件夹: ' + scanRoot);

    if (this.job && this.job.status === 'running') this.job.cancelRequested = true;

    const depth = Math.max(1, Math.min(60, parseInt(maxDepth, 10) || 20));
    const scanId = 'scan_' + (++this.seq) + '_' + Date.now().toString(36);
    const job = {
      scanId, status: 'running', path: scanRoot,
      startedAt: Date.now(), finishedAt: 0,
      scannedDirs: 0, scannedFiles: 0, skippedDirs: 0,
      currentDir: scanRoot, message: '',
      items: [], seenPaths: new Set(),
      cancelRequested: false, emittedCount: 0
    };
    this.job = job;

    let hw = null, strataOverview = null;
    try { hw = await this.getHardware(false); } catch (_) {}
    try { strataOverview = await this.getStrataOverview(); } catch (_) {}
    if (job.cancelRequested || this.job !== job) {
      job.status = 'cancelled'; job.finishedAt = Date.now();
      return { ok: true, scanId, path: scanRoot };
    }

    const variantByEngine = {};
    for (const eid of ENGINE_IDS) {
      try { variantByEngine[eid] = (this.getEngineConfigById(eid) || {}).variant || 'auto'; } catch (_) { variantByEngine[eid] = 'auto'; }
    }
    const ctx = {
      gpus: (hw && hw.gpus) || [],
      variantByEngine,
      strataOverview,
      existingByPath: this._existingModelMap()
    };
    const extraSkip = new Set();
    try {
      const localAppData = process.env.LOCALAPPDATA || '';
      if (localAppData) extraSkip.add(path.join(localAppData, 'UDMAX', 'engines').toLowerCase());
    } catch (_) {}

    this.emit('radar-progress', this._snapshot(job, { newItems: [] }));
    this._runWalk(job, scanRoot, depth, ctx, extraSkip).catch(err => {
      if (this.job !== job) return;
      job.status = 'error';
      job.message = err.message || String(err);
      job.finishedAt = Date.now();
      this.emit('radar-complete', this._snapshot(job, { items: undefined, stats: summarizeItems(job.items), newItems: undefined }));
    });
    return { ok: true, scanId, path: scanRoot };
  }

  _existingModelMap() {
    const map = new Map();
    try {
      for (const m of (this.store.get().models || [])) map.set(normalizePathKey(m.path), m.id);
    } catch (_) {}
    return map;
  }

  async _runWalk(job, scanRoot, maxDepth, ctx, extraSkip) {
    const queue = [{ dir: scanRoot, depth: 0 }];
    let qi = 0;
    let lastYield = Date.now();
    let lastEmit = 0;
    let dirsSinceYield = 0;
    const maxDirs = 150000;

    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 400) return;
      lastEmit = now;
      const newItems = job.items.slice(job.emittedCount);
      job.emittedCount = job.items.length;
      this.emit('radar-progress', this._snapshot(job, { newItems }));
    };

    while (qi < queue.length) {
      if (job.cancelRequested || this.job !== job) {
        if (this.job === job) {
          job.status = 'cancelled';
          job.finishedAt = Date.now();
          job.message = '扫描已取消';
          emitProgress(true);
          this.emit('radar-complete', this._snapshot(job, { stats: summarizeItems(job.items) }));
        }
        return;
      }
      const { dir, depth } = queue[qi++];
      if (depth > maxDepth) continue;
      job.scannedDirs++;
      job.currentDir = dir;

      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) {
        job.skippedDirs++;
        continue;
      }
      if (job.cancelRequested || this.job !== job) continue;

      job.scannedFiles += entries.length;
      const namesLower = new Set();
      let hasConfig = false;
      let stCount = 0;
      for (const e of entries) {
        if (!e.isFile()) continue;
        const low = e.name.toLowerCase();
        namesLower.add(low);
        if (low === 'config.json') hasConfig = true;
        if (low.endsWith('.safetensors')) stCount++;
      }

      let skipChildren = false;
      if (hasConfig && stCount > 0) {
        skipChildren = true;
        try {
          const it = buildRadarItemFromPath(dir, ctx);
          if (it && !job.seenPaths.has(normalizePathKey(it.path))) {
            job.seenPaths.add(normalizePathKey(it.path));
            job.items.push(it);
          }
        } catch (_) {}
      }

      const candidates = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        const name = e.name;
        const low = name.toLowerCase();
        if (low.endsWith('.gguf')) {
          if (isSidecarName(low)) continue;
          const m = low.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/);
          if (m) {
            const total = parseInt(m[3], 10) || 0;
            const shardIdx = parseInt(m[2], 10) || 0;
            const shard1Name = `${m[1]}-00001-of-${m[3]}.gguf`;
            if (shardIdx !== 1 && namesLower.has(shard1Name)) continue;
            if (shardIdx !== 1 && total <= 1) continue;
          }
          candidates.push(path.join(dir, name));
        } else if (low.endsWith('.basalt') || low.endsWith('.strata')) {
          if (isSidecarName(low)) continue;
          candidates.push(path.join(dir, name));
        }
      }
      candidates.sort((a, b) => a.length - b.length || a.localeCompare(b));

      for (const filePath of candidates) {
        try {
          const it = buildRadarItemFromPath(filePath, ctx);
          if (!it) continue;
          const key = normalizePathKey(it.path);
          if (job.seenPaths.has(key)) continue;
          job.seenPaths.add(key);
          job.items.push(it);
        } catch (_) {}
      }

      if (!skipChildren && depth < maxDepth) {
        for (const e of entries) {
          if (!e.isDirectory() || e.isSymbolicLink()) continue;
          const low = e.name.toLowerCase();
          if (SKIP_DIR_NAMES.has(low)) continue;
          const sub = path.join(dir, e.name);
          if (extraSkip.has(sub.toLowerCase())) continue;
          queue.push({ dir: sub, depth: depth + 1 });
        }
      }

      dirsSinceYield++;
      const now = Date.now();
      if (now - lastYield > 20 || dirsSinceYield >= 16) {
        await new Promise(r => setImmediate(r));
        lastYield = Date.now();
        dirsSinceYield = 0;
      }
      emitProgress(false);

      if (job.scannedDirs >= maxDirs) {
        job.message = '已达到目录扫描上限，已返回当前发现的模型';
        break;
      }
    }

    if (this.job !== job) return;
    job.status = job.cancelRequested ? 'cancelled' : 'done';
    job.finishedAt = Date.now();
    if (!job.message) job.message = job.status === 'done' ? '扫描完成' : '扫描已取消';
    job.items.sort((a, b) => {
      if (a.recommendedEngine !== b.recommendedEngine) return a.recommendedEngine.localeCompare(b.recommendedEngine);
      return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    });
    job.emittedCount = job.items.length;
    const snap = this._snapshot(job, { newItems: undefined });
    this.emit('radar-progress', Object.assign({}, snap, { items: undefined, newItems: job.items }));
    this.emit('radar-complete', Object.assign({}, snap, { stats: summarizeItems(job.items) }));
  }

  addModels(paths) {
    const list = Array.isArray(paths) ? paths.slice(0, 500) : [];
    if (!list.length) throw new Error('请先勾选要添加的模型');
    const added = [];
    const errors = [];
    for (const rawPath of list) {
      let p = rawPath;
      if (!fs.existsSync(p) && this.job) {
        const found = this.job.items.find(it => normalizePathKey(it.path) === normalizePathKey(p));
        if (found && found.foundPath && fs.existsSync(found.foundPath)) p = found.foundPath;
      }
      try {
        const rec = this.modelManager.addLocal(p);
        added.push(rec);
      } catch (err) {
        errors.push({ path: rawPath, error: err.message || String(err) });
      }
    }
    ctxRefreshLibraryFlags(this, added);
    return {
      ok: true,
      addedCount: added.length,
      added: added.map(r => ({ id: r.id, name: r.name, path: r.path, format: r.format })),
      errors,
      models: this.modelManager.list()
    };
  }
}

function ctxRefreshLibraryFlags(radar, added) {
  if (radar.job) {
    const map = radar._existingModelMap();
    for (const it of radar.job.items) {
      const id = map.get(normalizePathKey(it.path));
      it.alreadyInLibrary = Boolean(id);
      it.existingModelId = id || '';
    }
  }
}

module.exports = {
  ModelRadar,
  listDrives,
  classifyModelForEngines,
  buildRadarItemFromPath,
  SKIP_DIR_NAMES
};
