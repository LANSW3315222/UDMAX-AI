'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execWithOpts } = require('./engines/common');
const { fetchText, downloadFile, getRedirectFinalUrl, buildProxiedGithubUrl, DEFAULT_GITHUB_MIRRORS } = require('./download');

const DEFAULT_FEED_URL = 'https://github.com/Niko1221/Strata/releases/latest/download/strata-feed.json';
const GITHUB_RELEASES_PREFIX = 'https://github.com/Niko1221/Strata/releases/download/';

const STRATA_FAMILIES = [
  { id: 'qwen', label: 'Qwen 通用 / Flash-Next（Qwen3.8 等）', shortLabel: 'Qwen 通用引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'swift', label: 'Swift 系列（通用引擎）', shortLabel: 'Swift 引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'coder', label: 'Coder 系列（通用引擎）', shortLabel: 'Coder 引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'qwen4-35b-a3b', label: 'Qwen4-35B-A3B · q4_lite 形状引擎', shortLabel: 'Qwen4-35B (q4-lite)', shape: 'q4_lite', component: 'strata-q4-lite', engineKind: 'shape' },
  { id: 'glimmer', label: 'Muse-Glimmer 30B · glimmer 形状引擎', shortLabel: 'Muse-Glimmer (glimmer)', shape: 'glimmer', component: 'strata-glimmer', engineKind: 'shape' },
  { id: 'deepseek41', label: 'DeepSeek V4.1 · dsv41 形状引擎', shortLabel: 'DeepSeek V4.1 (dsv41)', shape: 'dsv41', component: 'strata-dsv41', engineKind: 'shape' },
  { id: 'hy4-flash', label: 'Hy4-Flash · hy4 形状引擎', shortLabel: 'Hy4-Flash (hy4)', shape: 'hy4', component: 'strata-hy4', engineKind: 'shape' },
  { id: 'inkling-2-mini', label: 'Inkling-2-Mini · inkling2 形状引擎', shortLabel: 'Inkling-2 (inkling2)', shape: 'inkling2', component: 'strata-inkling', engineKind: 'shape' },
  { id: 'ling-3.2-air', label: 'Ling-3.2-Air · ling32 形状引擎', shortLabel: 'Ling-3.2 (ling32)', shape: 'ling32', component: 'strata-ling32', engineKind: 'shape' },
  { id: 'nemochonk', label: 'NemoChonk · nemochonk 形状引擎', shortLabel: 'NemoChonk', shape: 'nemochonk', component: 'strata-nemochonk', engineKind: 'shape' }
];

const FAMILY_MAP = new Map(STRATA_FAMILIES.map(f => [f.id, f]));
const STRATA_KV_MODES = ['int8', 'q4_0', 'k8v4', 'fp16', 'fp8', 'k8v8', 'bf16', 'q8_0', 'q5_0', 'q4_1', 'nvfp4'];

// Official catalog sizes from Strata v0.2.43 (`Catalog.strata.sizes_of`). `catalog.resolve(model, family)` rejects any --model outside these.
const STRATA_FAMILY_SIZES = {
  qwen: ['Q2_0', 'IQ2_XS', 'IQ3_XXS', 'IQ3_S'],
  swift: ['IQ2_XS', 'IQ3_XXS', 'IQ3_S'],
  coder: ['IQ1_M'],
  'qwen4-35b-a3b': [
    'Compact', 'Balanced', 'Ultra', 'UD-Q4_K_XL', 'UD-IQ4_XS', 'UD-IQ3_XXS', 'UD-Q5_K_XL', 'UD-Q6_K_XL',
    'UD-Q8_K_XL', 'UD-Q4_K_M', 'GSQ-RCO-IQ2_S', 'GSQ-RCO-Q2_K_XL', 'GSQ-RCO-IQ3_XXS', 'GSQ-RCO-IQ3_S',
    'GSQ-RCO-IQ3_XXS-abliterated', 'GSQ-RCO-IQ2_S-abliterated', 'UkisAI-GSQ-RCO-IQ2_S', 'UkisAI-GSQ-RCO-Q2_K_XL',
    'UkisAI-GSQ-RCO-IQ3_XXS', 'UkisAI-GSQ-RCO-IQ3_S', 'GSQ-RCO-Q3_K_XXS', 'GSQ-RCO-Q3_K', 'GSQ-RCO-Q3_K_XL',
    'GSQ-RCO-Q4_K_S', 'AD-Uncensored-IQ2_XXS', 'AD-Uncensored-IQ2_XS', 'AD-Uncensored-IQ3_S', 'AD-Uncensored-IQ4_XS',
    'AD-Uncensored-Q4_K_M', 'AD-Uncensored-Q5_K_M', 'AD-Uncensored-Q6_K', 'AD-Uncensored-Q8_0', 'GSQ-RCO-Q4_K_S-abliterated'
  ],
  glimmer: [
    'GSQ-RCO-IQ2_XS', 'GSQ-RCO-IQ2_S', 'GSQ-RCO-IQ3_XXS', 'GSQ-RCO-IQ3_S', 'NVFP4', 'UD-Q4_K_XL', 'UD-IQ4_XS',
    'UD-Q5_K_XL', 'UD-Q6_K_XL', 'Q8_0', 'BF16', 'INT4-Q4_K', 'GSQ-RCO-CHiPS-IQ2_XS', 'GSQ-RCO-CHiPS-IQ2_S',
    'GSQ-RCO-CHiPS-IQ3_XXS', 'GSQ-RCO-CHiPS-IQ3_S', 'CHiPS-NVFP4', 'CHiPS-UD-Q4_K_XL', 'CHiPS-UD-IQ4_XS',
    'CHiPS-UD-Q5_K_XL', 'CHiPS-UD-Q6_K_XL', 'CHiPS-Q8_0', 'CHiPS-BF16'
  ],
  deepseek41: ['GSQ-RCO-IQ1_S', 'GSQ-RCO-IQ1_M', 'GSQ-RCO-IQ2_XXS'],
  'hy4-flash': ['IQ2_CH', 'IQ2_AH', 'Q4_K_M'],
  'inkling-2-mini': ['SQ-20', 'SQ-15', 'SQ-10', 'GSQ-RCO-IQ3_S', 'UD-Q4_K_XL'],
  'ling-3.2-air': ['SQ-96'],
  nemochonk: ['GSQ-RCO-IQ3_S', 'GSQ-RCO-IQ3_XXS', 'GSQ-RCO-IQ2_S', 'GSQ-RCO-IQ2_XS', 'GSQ-RCO-IQ2_XXS', 'Ultra', 'Compact', 'CHiPS-Ultra', 'CHiPS-Compact']
};

// Extra community builds accepted by special resolvers in catalog.resolve (glimmer_family / nemochonk_family / hy4_gguf).
const STRATA_FAMILY_EXTRA_SIZES = {
  glimmer: [
    'UD-Q5_K_L', 'UD-Q5_K_M', 'UD-Q3_K_XL', 'UD-IQ3_M', 'UD-IQ3_XXS', 'UD-Q2_K_XL', 'UD-IQ2_M', 'UD-IQ2_XS', 'UD-IQ2_XXS',
    'CHiPS-UD-Q5_K_L', 'CHiPS-UD-Q5_K_M', 'CHiPS-UD-Q3_K_XL', 'CHiPS-UD-IQ3_M', 'CHiPS-UD-IQ3_XXS', 'CHiPS-UD-Q2_K_XL',
    'CHiPS-UD-IQ2_M', 'CHiPS-UD-IQ2_XS', 'CHiPS-UD-IQ2_XXS'
  ],
  nemochonk: [
    'BF16-MXFP4', 'Q4_K_M', 'MXFP4_MOE', 'UD-Q4_K_XL', 'Q3_K_M', 'Q8_0', 'UD-IQ2_XXS', 'UD-IQ3_XXS', 'UD-IQ4_XS',
    'IQ2_XXS', 'IQ2_XS', 'IQ3_XXS', 'IQ3_XS', 'IQ4_XS', 'IQ4_NL', 'GGUF'
  ],
  'hy4-flash': ['SQ-64', 'SQ-96', 'SQ-128']
};

const STRATA_FAMILY_PREFERRED_SIZE = {
  qwen: 'IQ3_S',
  'qwen4-35b-a3b': 'UD-IQ4_XS',
  glimmer: 'UD-IQ4_XS',
  swift: 'IQ3_S',
  coder: 'IQ1_M'
};

function listCatalogModelSizes(family) {
  const key = Object.prototype.hasOwnProperty.call(STRATA_FAMILY_SIZES, family) ? family : 'qwen';
  const base = STRATA_FAMILY_SIZES[key] || [];
  const extra = STRATA_FAMILY_EXTRA_SIZES[key] || [];
  const out = [];
  for (const s of base.concat(extra)) {
    if (s && !out.some(x => x.toLowerCase() === String(s).toLowerCase())) out.push(s);
  }
  return out;
}

function quantTier(text) {
  const s = String(text || '').toUpperCase();
  if (/BF16|FP16|F16|Q8_0|Q8_/.test(s)) return s.includes('BF16') || s.includes('FP16') ? 16 : 8;
  if (/NVFP4|FP8|Q6_/.test(s)) return s.includes('Q6') ? 6 : 4.5;
  if (/Q5_|IQ5_/.test(s)) return 5;
  if (/IQ4_|Q4_/.test(s)) return 4;
  if (/IQ3_|Q3_/.test(s)) return 3;
  if (/IQ2_|Q2_/.test(s)) return 2;
  if (/IQ1_|Q1_/.test(s)) return 1.5;
  if (/COMPACT/.test(s)) return 3;
  if (/BALANCED/.test(s)) return 4;
  if (/ULTRA/.test(s)) return 5;
  return 0;
}

function sizeSuffixRank(text) {
  const s = String(text || '').toUpperCase();
  if (/_XXS|IQ2_XXS/.test(s)) return 0;
  if (/_XS|IQ2_XS/.test(s)) return 1;
  if (/_S\b|IQ3_S|Q4_K_S/.test(s)) return 2;
  if (/_M\b|Q4_K_M/.test(s)) return 3;
  if (/_L\b|_XL/.test(s)) return 4;
  return -1;
}

const STRATA_FAMILY_LOW_VRAM_BUILDS = {
  'qwen4-35b-a3b': ['Compact', 'UD-IQ3_XXS', 'GSQ-RCO-IQ3_XXS'],
  glimmer: ['GSQ-RCO-IQ3_XXS', 'UD-IQ3_XXS', 'GSQ-RCO-IQ3_S'],
  qwen: ['IQ3_XXS', 'IQ2_XS'],
  swift: ['IQ2_XS', 'IQ3_XXS'],
  nemochonk: ['Compact', 'GSQ-RCO-IQ3_XXS']
};

const NATIVE_PACK_TIERS = new Set(['compact', 'balanced', 'ultra']);
const isPackTierName = (v) => NATIVE_PACK_TIERS.has(String(v || '').trim().toLowerCase());

// Recommend a legal catalog build for a model when the file quant itself is not an official build name.
function recommendCatalogBuild(family, quantSize, { vramGiB = 0, nativePack = false } = {}) {
  const valid = listCatalogModelSizes(family);
  // Native pack tiers (Compact/Balanced/Ultra) make Strata look for a sibling <Name>-<Tier>.strata file,
  // ignoring the GGUF --model-path. Only allow them when the model itself is a native pack / tier.
  const allowPackTier = nativePack || isPackTierName(quantSize);
  const key = Object.prototype.hasOwnProperty.call(STRATA_FAMILY_SIZES, family) ? family : 'qwen';
  const canon = (v) => {
    const s = String(v || '').trim();
    if (!s || s.toLowerCase() === 'auto') return '';
    return valid.find(x => x.toLowerCase() === s.toLowerCase()) || '';
  };
  const exact = canon(quantSize);
  if (exact) return { modelSize: exact, adjusted: false, reason: '' };
  const pref = canon(STRATA_FAMILY_PREFERRED_SIZE[key]) || valid[0] || '';
  const lowVram = Number(vramGiB) > 0 && Number(vramGiB) < 14;
  const q = String(quantSize || '').toUpperCase();
  const qTier = quantTier(q) || quantTier(pref) || 4;
  const prefTier = quantTier(pref) || 4;

  let best = pref;
  let reason = '';
  if (lowVram) {
    const lvList = STRATA_FAMILY_LOW_VRAM_BUILDS[key] || [];
    best = lvList.map(canon).find(s => s && (allowPackTier || !isPackTierName(s))) || (prefTier > qTier ? pref : '');
    if (!allowPackTier && isPackTierName(best)) best = lvList.map(canon).find(s => s && !isPackTierName(s)) || pref;
    if (!best || quantTier(best) > 4) best = pref;
    reason = `本地量化 ${q || '未知'} 不是 ${key} 的官方构建名；检测到当前显卡显存约 ${Number(vramGiB).toFixed(1)} GiB（偏低），自动选用较轻量的官方构建 ${best} 配置加载本地文件`;
  } else if (pref && Math.abs(qTier - prefTier) <= 1) {
    best = pref;
    reason = `本地量化 ${q} 不是 ${key} 的官方构建名，已选用位宽相近的官方构建预设 ${best} 配置加载本地文件`;
  } else if (q) {
    const qSuffix = sizeSuffixRank(q);
    let bestScore = Infinity;
    for (const b of valid) {
      if (!allowPackTier && isPackTierName(b)) continue;
      const up = b.toUpperCase();
      const t = quantTier(up) || 4;
      let sc = Math.abs(t - qTier) * 10;
      if (q.startsWith('UD-') && up.startsWith('UD-')) sc -= 5;
      if (q.includes('IQ') && up.includes('IQ')) sc -= 3;
      if (q.includes('Q4_K') && up.includes('Q4_K')) sc -= 4;
      if (up.includes(q)) sc -= 8;
      const sRank = sizeSuffixRank(up);
      if (qSuffix >= 0 && sRank >= 0) sc += Math.abs(sRank - qSuffix) * 2;
      if (up.startsWith('AD-') || up.startsWith('CHIPS-') || up.startsWith('UKISAI-')) sc += 8;
      if (b === pref) sc -= 2;
      if (sc < bestScore) { bestScore = sc; best = b; }
    }
    reason = `本地量化 ${q} 不是 ${key} 的官方构建名，按量化位宽接近度推荐构建 ${best}`;
  }
  if (!reason) reason = `已按 ${key} 推荐默认构建 ${best}`;
  return { modelSize: best, adjusted: Boolean(q || !exact), reason };
}

function resolveCatalogModelSize(family, requested, extracted) {
  const valid = listCatalogModelSizes(family);
  const canon = (v) => {
    const s = String(v || '').trim();
    if (!s || s.toLowerCase() === 'auto') return '';
    return valid.find(x => x.toLowerCase() === s.toLowerCase()) || '';
  };
  const hasRequested = Boolean(requested && String(requested).trim() && String(requested).trim().toLowerCase() !== 'auto');
  const fromReq = canon(requested);
  if (fromReq) return { modelSize: fromReq, adjusted: false, requestedModelSize: String(requested).trim() };
  const fromExtracted = canon(extracted);
  if (!hasRequested && fromExtracted) return { modelSize: fromExtracted, adjusted: false, requestedModelSize: '' };
  const rec = recommendCatalogBuild(family, hasRequested ? String(requested).trim() : String(extracted || '').trim());
  const badInput = hasRequested ? String(requested).trim() : String(extracted || '').trim();
  return { modelSize: rec.modelSize, adjusted: Boolean(badInput), requestedModelSize: badInput };
}

const _ggufInfoCache = new Map();
const _scanCache = new Map();
let _feedCache = null;

function cleanLocalEnv() {
  const env = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete env[k];
  return env;
}

function extractQuantSize(text) {
  const s = String(text || '');
  // Native .strata tiers (Compact / Balanced / Ultra) are catalog model names for qwen4-35b-a3b.
  const packTier = s.match(/(?:^|[-_.\s])(Compact|Balanced|Ultra)(?=[-_.\s]|$)/i);
  if (packTier) {
    const w = packTier[1].toLowerCase();
    return w.charAt(0).toUpperCase() + w.slice(1);
  }
  const m = s.match(/(?:^|[^A-Za-z0-9_])(UD-(?:IQ\d+_[A-Z0-9]+|Q\d+_[A-Z0-9_]+)|IQ\d+_[A-Z0-9]+|Q\d+_K_[A-Z]+|Q\d+_K|Q\d_[01]|Q8_0|BF16|FP16|FP8)(?:[-_.\s]|$)/i);
  return m ? m[1].toUpperCase() : '';
}

function readGgufInfo(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !/\.gguf$/i.test(filePath)) return { arch: '', name: '' };
    const st = fs.statSync(filePath);
    const key = `${filePath}:${st.mtimeMs}`;
    if (_ggufInfoCache.has(key)) return _ggufInfoCache.get(key);
    const len = Math.min(st.size, 4 * 1024 * 1024);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    fs.closeSync(fd);
    if (buf.length < 24 || buf.readUInt32LE(0) !== 0x46554747) return { arch: '', name: '' };
    let pos = 8;
    const ok = (n) => pos + n <= buf.length;
    const readStr = () => {
      if (!ok(8)) throw new Error('eof');
      const n = Number(buf.readBigUInt64LE(pos)); pos += 8;
      if (n > 1024 * 1024 || !ok(n)) throw new Error('eof');
      const v = buf.toString('utf8', pos, pos + n); pos += n;
      return v;
    };
    const sizes = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    pos += 16;
    const kvCount = Math.min(2000, Number(buf.readBigUInt64LE(16)));
    const out = { arch: '', name: '' };
    try {
      for (let i = 0; i < kvCount && ok(12); i++) {
        if (out.arch && out.name) break;
        const k = readStr();
        if (!ok(4)) break;
        const t = buf.readUInt32LE(pos); pos += 4;
        if (k === 'general.architecture' && t === 8) { out.arch = readStr().toLowerCase(); continue; }
        if ((k === 'general.name' || k === 'general.basename') && t === 8) {
          const val = readStr();
          if (!out.name || k === 'general.name') out.name = val;
          continue;
        }
        if (t === 8) { readStr(); continue; }
        if (t === 9) {
          if (!ok(12)) throw new Error('eof');
          const cnt = Number(buf.readBigUInt64LE(pos)); pos += 8;
          const et = buf.readUInt32LE(pos); pos += 4;
          if (cnt > 1000000) throw new Error('arr-count');
          if (et === 8) { for (let j = 0; j < cnt && ok(8); j++) readStr(); }
          else if (sizes[et]) pos += cnt * sizes[et];
          else throw new Error('arr-type');
          continue;
        }
        if (!sizes[t]) throw new Error('kvtype');
        pos += sizes[t];
      }
    } catch (_) { /* return whatever header fields were decoded before truncation */ }
    if (_ggufInfoCache.size > 64) _ggufInfoCache.clear();
    _ggufInfoCache.set(key, out);
    return out;
  } catch (_) {
    return { arch: '', name: '' };
  }
}

function readGgufArch(filePath) {
  try {
    return readGgufInfo(filePath).arch;
  } catch (_) {
    return '';
  }
}

function matchStrataFamily(input) {
  const model = typeof input === 'string' ? { path: input, name: path.basename(input) } : (input || {});
  const base = path.basename(model.path || '');
  const name = model.name || base;
  const gguf = model.path ? readGgufInfo(model.path) : { arch: '', name: '' };
  const arch = String(model.ggufArch || gguf.arch || '').toLowerCase();
  const ggufName = String(model.ggufName || gguf.name || '').toLowerCase();
  const text = `${name} ${base} ${model.path || ''} ${ggufName}`.toLowerCase();
  const mfam = String(model.family || '').toLowerCase();
  let family = 'qwen';

  if (arch === 'muse-glimmer' || mfam === 'muse' || /glimmer/.test(text)) family = 'glimmer';
  else if (arch === 'qwen4exp_q4_lite' || /qwen4[-_ .]?35b|35b[-_ ]?a3b/.test(text)) family = 'qwen4-35b-a3b';
  else if (arch === 'deepseek41' || arch === 'deepseek-v4.1-flash' || /deepseek[^\n]{0,12}(4\.1|41)|dsv41/.test(text)) family = 'deepseek41';
  else if (arch === 'hy4flash' || arch === 'hy4' || /hy4(?:[-_ .]?1)?[-_ ]?flash|hy4flash/.test(text)) family = 'hy4-flash';
  else if (arch === 'inkling2_loop' || arch === 'inkling2' || mfam === 'inkling2' || /inkling/.test(text)) family = 'inkling-2-mini';
  else if (arch === 'ling32' || /ling[-_ .]?3\.2|ling32/.test(text)) family = 'ling-3.2-air';
  else if (arch === 'nemochonk' || mfam === 'nemochonk' || /nemochonk/.test(text)) family = 'nemochonk';
  else if (/\bswift\b|swift-/.test(text) && /qwen/.test(text)) family = 'swift';
  else if (/coder/.test(text) && /qwen/.test(text)) family = 'coder';
  else if (/flash[-_ ]?next|qwen3\.8|qwen4exp/.test(text) || arch === 'qwen4exp' || mfam === 'qwen4') family = 'qwen';

  const info = FAMILY_MAP.get(family) || FAMILY_MAP.get('qwen');
  const modelSize = extractQuantSize(`${name} ${base}`);
  return {
    family: info.id,
    modelSize,
    label: info.label,
    shortLabel: info.shortLabel,
    shape: info.shape,
    component: info.component,
    engineKind: info.engineKind,
    arch
  };
}

function parseJsonFromText(stdout) {
  const s = String(stdout || '');
  try { return JSON.parse(s.trim()); } catch (_) {}
  const lines = s.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try { return JSON.parse(t); } catch (_) {}
    }
  }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {}
  }
  return null;
}

async function runStrata(exePath, args, timeout = 90000, extraEnv = null) {
  return execWithOpts(exePath, args, {
    cwd: path.dirname(exePath),
    env: Object.assign({}, cleanLocalEnv(), { STRATA_NO_AUTO_UPDATE: '1' }, extraEnv || {}),
    timeout
  });
}

async function getComponentsOverview(exePath, { timeout = 60000 } = {}) {
  if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata 启动器（strata.cmd）');
  const [engList, engOne] = await Promise.all([
    runStrata(exePath, ['components', 'engines', '--output', 'json'], timeout),
    runStrata(exePath, ['components', 'engine', '--output', 'json'], timeout)
  ]);
  const listJson = parseJsonFromText(engList.stdout) || {};
  const oneJson = parseJsonFromText(engOne.stdout) || {};

  const fams = Array.isArray(listJson.families) ? listJson.families : [];
  const qwenFam = fams.find(f => f.family === 'qwen') || { engines: [] };
  const genericEngines = (qwenFam.engines || []).map(e => ({
    version: e.version, folder: e.folder, active: Boolean(e.active), fits: e.fits !== false,
    variant: e.variant || '', backend: e.backend || '', newest: Boolean(e.newest), canUse: Boolean(e.can_use)
  }));
  const activeGeneric = genericEngines.find(e => e.active) || genericEngines[0] || null;
  const genericUsable = Boolean(oneJson.usable && oneJson.engine);

  const shapeMap = new Map();
  for (const f of STRATA_FAMILIES) {
    if (f.engineKind !== 'shape') continue;
    shapeMap.set(f.shape, {
      shape: f.shape, component: f.component, family: f.id, label: f.label,
      installedCount: 0, usable: false, activeVersion: '', versions: []
    });
  }
  for (const s of (Array.isArray(oneJson.shapes) ? oneJson.shapes : [])) {
    const shapeId = s.shape;
    const fam = STRATA_FAMILIES.find(f => f.shape === shapeId);
    if (!shapeMap.has(shapeId)) {
      shapeMap.set(shapeId, {
        shape: shapeId, component: s.component || ('strata-' + shapeId), family: (fam && fam.id) || shapeId,
        label: (fam && fam.label) || shapeId, installedCount: 0, usable: false, activeVersion: '', versions: []
      });
    }
    const row = shapeMap.get(shapeId);
    row.usable = Boolean(s.usable);
    row.installedCount = (s.installed || []).length;
    row.activeVersion = (s.engine && s.engine.version) || '';
  }
  for (const f of fams) {
    if (!String(f.family || '').startsWith('shape:')) continue;
    const shapeId = f.shape || String(f.family).slice(6);
    if (!shapeMap.has(shapeId)) {
      const known = STRATA_FAMILIES.find(x => x.shape === shapeId);
      shapeMap.set(shapeId, {
        shape: shapeId, component: (known && known.component) || ('strata-' + shapeId),
        family: (known && known.id) || shapeId, label: (known && known.label) || shapeId,
        installedCount: 0, usable: true, activeVersion: '', versions: []
      });
    }
    const row = shapeMap.get(shapeId);
    const vers = (f.engines || []).map(e => ({ version: e.version, folder: e.folder, active: Boolean(e.active), fits: e.fits !== false, variant: e.variant || '' }));
    row.versions = vers;
    row.installedCount = Math.max(row.installedCount, vers.length);
    if (!row.activeVersion) {
      const av = vers.find(v => v.active) || vers[0];
      if (av) row.activeVersion = av.version;
    }
  }

  return {
    ok: true,
    componentsDir: listJson.components_dir || oneJson.components_dir || '',
    genericUsable,
    genericNotice: genericUsable ? '' : (oneJson.notice || '未安装通用 Strata 引擎'),
    genericEngines,
    activeGenericVersion: genericUsable && activeGeneric ? activeGeneric.version : '',
    shapes: Array.from(shapeMap.values()),
    fetchedAt: Date.now()
  };
}

function componentInstalledInOverview(overview, route, version) {
  if (!overview) return false;
  if (route.engineKind === 'shape') {
    const row = (overview.shapes || []).find(s => s.shape === route.shape);
    if (!row) return false;
    if (version) return row.versions.some(v => v.version === version);
    return row.installedCount > 0 && row.usable !== false;
  }
  if (version) return (overview.genericEngines || []).some(e => e.version === version);
  return Boolean(overview.genericUsable);
}

async function scanModel(exePath, modelPath, { timeout = 60000 } = {}) {
  try {
    const st = fs.statSync(modelPath);
    const key = `${modelPath}:${st.mtimeMs}`;
    if (_scanCache.has(key)) return _scanCache.get(key);
    const r = await runStrata(exePath, ['scan', modelPath, '--output', 'json'], timeout);
    const j = parseJsonFromText(r.stdout);
    const out = j && Array.isArray(j.builds) ? { builds: j.builds } : null;
    if (out) {
      if (_scanCache.size > 64) _scanCache.clear();
      _scanCache.set(key, out);
    }
    return out;
  } catch (_) {
    return null;
  }
}

const SCAN_FAMILY_ALIASES = {
  muse: 'glimmer', 'muse-glimmer': 'glimmer', glimmer: 'glimmer',
  q4_lite: 'qwen4-35b-a3b', 'qwen4-35b-a3b': 'qwen4-35b-a3b', qwen4exp_q4_lite: 'qwen4-35b-a3b',
  deepseek41: 'deepseek41', dsv41: 'deepseek41', 'deepseek-v4.1-flash': 'deepseek41',
  hy4: 'hy4-flash', 'hy4-flash': 'hy4-flash', hy4flash: 'hy4-flash',
  inkling2: 'inkling-2-mini', 'inkling-2-mini': 'inkling-2-mini',
  ling32: 'ling-3.2-air', 'ling-3.2-air': 'ling-3.2-air',
  nemochonk: 'nemochonk', qwen: 'qwen', swift: 'swift', coder: 'coder'
};

function normalizeScannedFamily(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  const mapped = SCAN_FAMILY_ALIASES[s] || (FAMILY_MAP.has(s) ? s : '');
  return mapped && FAMILY_MAP.has(mapped) ? mapped : '';
}

function applyScanToRoute(scan, family, modelSize, explicitFamily, explicitModelSize, fallbackModelSize) {
  const builds = scan ? scan.builds.filter(b => b && normalizeScannedFamily(b.family)) : [];
  if (!builds.length) return { family: FAMILY_MAP.has(family) ? family : 'qwen', modelSize };
  if (!explicitFamily) {
    const pick = builds.find(b => normalizeScannedFamily(b.family) === family && String(b.model).toUpperCase() === String(modelSize).toUpperCase())
      || builds.find(b => normalizeScannedFamily(b.family) === family)
      || builds.find(b => b.family === family && String(b.model).toUpperCase() === String(modelSize).toUpperCase())
      || builds.find(b => b.family === family);
    if (pick) {
      const nf = normalizeScannedFamily(pick.family);
      return { family: nf || family, modelSize: (!explicitModelSize ? (pick.model || modelSize) : modelSize) };
    }
    // Only adopt a scan build from another family when our filename/header detection stayed at the generic default.
    if (family === 'qwen') {
      const alt = builds.find(b => b.can_start !== false && normalizeScannedFamily(b.family) !== 'qwen') || null;
      if (alt) return { family: normalizeScannedFamily(alt.family), modelSize: !explicitModelSize ? (alt.model || modelSize) : modelSize };
    }
  } else {
    const same = builds.find(b => normalizeScannedFamily(b.family) === explicitFamily || b.family === explicitFamily);
    if (same && !explicitModelSize && !fallbackModelSize) return { family: FAMILY_MAP.has(explicitFamily) ? explicitFamily : family, modelSize: same.model || modelSize };
  }
  return { family: FAMILY_MAP.has(family) ? family : 'qwen', modelSize };
}

function maxVramGiBForLaunch(hw, launch = {}) {
  const gpus = (hw && Array.isArray(hw.gpus)) ? hw.gpus : [];
  if (!gpus.length) return 0;
  const rawIds = launch.gpuIds !== undefined && launch.gpuIds !== '' ? String(launch.gpuIds) : String(launch.gpu || '');
  const ids = rawIds.split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isInteger);
  const pool = ids.length ? gpus.filter(g => ids.includes(Number(g.index))) : gpus;
  const vals = (pool.length ? pool : gpus).map(g => Number(g.vramTotalGiB) || (Number(g.vramTotalMiB) / 1024) || 0).filter(v => v > 0);
  return vals.length ? Math.max(...vals) : 0;
}

function buildRouteResult(familyRaw, modelSizeRaw, m, resolvedSize, recInfo = null) {
  const info = FAMILY_MAP.get(familyRaw) || FAMILY_MAP.get('qwen');
  const rec = recInfo || recommendCatalogBuild(info.id, resolvedSize.adjusted ? (resolvedSize.requestedModelSize || m.modelSize) : m.modelSize);
  const officialRec = recommendCatalogBuild(info.id, m.modelSize || '');
  return {
    family: info.id,
    modelSize: resolvedSize.modelSize,
    quantSize: m.modelSize || '',
    recommendedSize: officialRec.modelSize,
    modelSizeAdjusted: resolvedSize.adjusted,
    requestedModelSize: resolvedSize.requestedModelSize || '',
    modelSizeReason: resolvedSize.adjusted ? (rec.reason || `已自动替换为 ${info.id} 可用构建 ${resolvedSize.modelSize}`) : '',
    sizes: listCatalogModelSizes(info.id),
    label: info.label, shortLabel: info.shortLabel,
    shape: info.shape, component: info.component, engineKind: info.engineKind, arch: m.arch
  };
}

function getCachedStrataRoute(model, launch = {}, hw = null) {
  const m = matchStrataFamily(model || {});
  const explicitFamily = launch.strataFamily && launch.strataFamily !== 'auto' ? String(launch.strataFamily) : '';
  const explicitModelSize = Boolean(launch.modelSize && String(launch.modelSize).trim() && launch.modelSize !== 'auto');
  let family = explicitFamily || m.family || 'qwen';
  let modelSize = explicitModelSize ? String(launch.modelSize) : m.modelSize;
  if (model && model.path) {
    const st = (() => { try { return fs.statSync(model.path); } catch (_) { return null; } })();
    const cached = st && _scanCache.get(`${model.path}:${st.mtimeMs}`);
    if (cached) ({ family, modelSize } = applyScanToRoute(cached, family, modelSize, explicitFamily, explicitModelSize, m.modelSize));
  }
  const info = FAMILY_MAP.get(family) || FAMILY_MAP.get('qwen');
  const vramGiB = maxVramGiBForLaunch(hw, launch);
  let resolvedSize = resolveCatalogModelSize(info.id, explicitModelSize ? launch.modelSize : modelSize, m.modelSize);
  let recInfo = null;
  if (!explicitModelSize && resolvedSize.adjusted) {
    const rec = recommendCatalogBuild(info.id, m.modelSize || modelSize, { vramGiB, nativePack: Boolean(model && (model.format === 'strata' || /\.strata$/i.test(model.path || ''))) });
    resolvedSize = { modelSize: rec.modelSize, adjusted: true, requestedModelSize: m.modelSize || String(modelSize || '') };
    recInfo = rec;
  }
  return buildRouteResult(family, modelSize, m, resolvedSize, recInfo);
}

async function resolveStrataRoute({ exePath, model, launch = {}, useScan = true, hw = null } = {}) {
  const m = matchStrataFamily(model || {});
  const explicitFamily = launch.strataFamily && launch.strataFamily !== 'auto' ? String(launch.strataFamily) : '';
  const explicitModelSize = Boolean(launch.modelSize && String(launch.modelSize).trim() && launch.modelSize !== 'auto');
  let family = explicitFamily || m.family || 'qwen';
  let modelSize = explicitModelSize ? String(launch.modelSize) : m.modelSize;

  if (useScan && exePath && model && model.path && fs.existsSync(model.path) && /\.(gguf|strata)$/i.test(model.path)) {
    const scan = await scanModel(exePath, model.path);
    ({ family, modelSize } = applyScanToRoute(scan, family, modelSize, explicitFamily, explicitModelSize, m.modelSize));
  }
  const info = FAMILY_MAP.get(family) || FAMILY_MAP.get('qwen');
  const vramGiB = maxVramGiBForLaunch(hw, launch);
  let resolvedSize = resolveCatalogModelSize(info.id, explicitModelSize ? launch.modelSize : modelSize, m.modelSize);
  let recInfo = null;
  if (!explicitModelSize && resolvedSize.adjusted) {
    const rec = recommendCatalogBuild(info.id, m.modelSize || modelSize, { vramGiB, nativePack: Boolean(model && (model.format === 'strata' || /\.strata$/i.test(model.path || ''))) });
    resolvedSize = { modelSize: rec.modelSize, adjusted: true, requestedModelSize: m.modelSize || String(modelSize || '') };
    recInfo = rec;
  }
  return buildRouteResult(family, modelSize, m, resolvedSize, recInfo);
}

function versionCmpDesc(a, b) {
  const pa = String(a || '0').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return 0;
}

function driverVersionTuple(s) {
  return String(s || '').split('.').slice(0, 2).map(x => parseInt(x, 10) || 0);
}

function pickFeedPackage(feed, { engineKind, shape, version, hw } = {}) {
  const pool = engineKind === 'shape'
    ? (((feed.shape_engines && feed.shape_engines.packages) || []).filter(p => p.shape === shape))
    : ((feed.engine && feed.engine.packages) || []);
  const plat = process.platform === 'win32' ? 'windows-x86_64' : `${process.platform}-x86_64`;
  let cands = pool.filter(p => p.platform === plat && p.backend === 'cuda');
  if (!cands.length) cands = pool.filter(p => p.platform === plat);
  if (version) cands = cands.filter(p => p.version === version);
  if (!cands.length) throw new Error(`Strata feed 中未找到匹配的引擎包（shape=${shape || '通用引擎'}, version=${version || '最新'}）`);

  const driverCuda = String((hw && (hw.driverCuda || hw.driverCudaVersion || hw.cudaVersion)) || '');
  const cudaMajor = parseInt(driverCuda.split('.')[0], 10) || 0;
  const gpuDrv = ((hw && hw.gpus) || []).map(g => g.driverVersion).find(Boolean) || '';
  const drvNums = driverVersionTuple((hw && (hw.driverVersion || hw.nvidiaDriver)) || gpuDrv);
  const gpuArchs = new Set(((hw && hw.gpus) || []).map(g => g.smCode).filter(Boolean));

  const fits = (p) => {
    if (p.min_driver && p.min_driver.nvidia && drvNums.length && drvNums[0] > 0) {
      const mn = driverVersionTuple(p.min_driver.nvidia);
      if (drvNums[0] < mn[0] || (drvNums[0] === mn[0] && (drvNums[1] || 0) < (mn[1] || 0))) return false;
    }
    if (gpuArchs.size && Array.isArray(p.archs) && p.archs.length) {
      if (!p.archs.some(a => gpuArchs.has(a))) return false;
    }
    return true;
  };

  const usable = cands.filter(fits);
  const list = usable.length ? usable : cands;
  list.sort((a, b) => {
    const v = versionCmpDesc(a.version, b.version);
    if (v) return v;
    const score = (p) => {
      const va = p.variant || '';
      if (va === 'cuda13') return cudaMajor >= 13 ? 5 : 3;
      if (va === 'cuda12') return 2;
      return 0;
    };
    return score(b) - score(a);
  });
  return list[0];
}

function resolvePackageUrl(pkgUrl, feed, feedUrl = DEFAULT_FEED_URL) {
  const u = String(pkgUrl || '').trim();
  if (!u) return u;
  if (/^https?:\/\//i.test(u)) return u;
  // Match Strata Feed.url(ref): relative refs resolve against the feed URL's own directory
  // (https://github.com/Niko1221/Strata/releases/latest/download/), never another package's release tag.
  try { return new URL(u.replace(/^\/+/, ''), feedUrl).href; }
  catch (_) { return feedUrl.slice(0, feedUrl.lastIndexOf('/') + 1) + u.replace(/^\/+/, ''); }
}

async function loadFeedBundle({ exePath, store, config = {}, force = false, emit = () => {} }) {
  if (!force && _feedCache && Date.now() - _feedCache.at < 10 * 60 * 1000 && fs.existsSync(_feedCache.file)) {
    return _feedCache;
  }
  const dir = path.join(store.dataDir, 'strata-feed');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'strata-feed.json');
  emit({ stage: 'feed', percent: 0, message: '正在获取 Strata 官方签名源清单 (strata-feed.json)...' });
  let r = await fetchText(DEFAULT_FEED_URL, config, 35000);
  if (!r.ok) r = await fetchText(buildProxiedGithubUrl(DEFAULT_FEED_URL, (config.network && config.network.githubMirror) || DEFAULT_GITHUB_MIRRORS[0]), config, 35000);
  if (!r.ok) {
    if (fs.existsSync(file)) {
      try {
        const cachedFeed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (cachedFeed && cachedFeed.engine && Array.isArray(cachedFeed.engine.packages)) {
          return { at: Date.now(), feed: cachedFeed, file, dir, feedVerified: false, fromLocalCache: true };
        }
      } catch (_) {}
    }
    throw new Error('获取 Strata feed 清单失败: ' + r.error);
  }
  const feed = JSON.parse(r.text);
  if (!feed || !feed.engine || !Array.isArray(feed.engine.packages)) throw new Error('Strata feed 格式异常');
  fs.writeFileSync(file, r.text, 'utf8');

  let feedVerified = false;
  try {
    const sig = await fetchText(DEFAULT_FEED_URL + '.sig', config, 20000);
    if (sig.ok && sig.text && sig.text.trim()) {
      fs.writeFileSync(file + '.sig', sig.text.trim() + '\n', 'utf8');
      if (exePath && fs.existsSync(exePath)) {
        const chk = await runStrata(exePath, ['update', '--check', '--no-control', '--feed', dir, '--output', 'json'], 45000);
        const cj = parseJsonFromText(chk.stdout);
        feedVerified = Boolean(chk.ok && cj && cj.ok);
      }
    }
  } catch (_) { feedVerified = false; }

  _feedCache = { at: Date.now(), feed, file, dir, feedVerified };
  return _feedCache;
}

async function switchGenericEngine(exePath, target, { backend = '', wait = 20 } = {}) {
  const args = ['components', 'use', String(target || 'newest'), '--family', 'qwen', '--wait', String(Number(wait) >= 0 ? Number(wait) : 20), '--output', 'json'];
  const b = String(backend || '').trim().toLowerCase();
  if (b && b !== 'auto' && /^[a-z0-9-]+$/.test(b)) args.push('--backend', b);
  const r = await runStrata(exePath, args, 180000);
  const j = parseJsonFromText(r.stdout);
  if (!r.ok || (j && j.ok === false)) {
    throw new Error('切换 Strata 通用引擎失败: ' + String((j && (j.error && j.error.message || j.message || j.error)) || r.stderr || r.stdout || r.error).slice(0, 400));
  }
  return j || { ok: true };
}

function formatSizeText(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return n ? n + ' B' : '';
}

// Pure parser for `components engines|engine|backends --output json` (unit-testable without spawning Strata).
function parseEngineBuilds(listJson = {}, oneJson = {}, backendsJson = {}) {
  const groups = [];
  for (const f of (Array.isArray(listJson.families) ? listJson.families : [])) {
    const rawFam = String(f.family || '');
    const shape = f.shape || (rawFam.startsWith('shape:') ? rawFam.slice(6) : '');
    const group = rawFam === 'qwen' ? 'generic' : (shape || rawFam);
    const known = STRATA_FAMILIES.find(x => (group === 'generic' && x.engineKind === 'generic') || (shape && x.shape === shape));
    const items = (f.engines || []).map(e => ({
      group,
      family: rawFam,
      shape,
      version: e.version || '',
      folder: e.folder || '',
      backend: e.backend || '',
      variant: e.variant || '',
      backendTag: [e.backend, e.variant].filter(Boolean).join('-'),
      active: Boolean(e.active),
      newest: Boolean(e.newest),
      pinned: Boolean(e.pinned),
      fits: e.fits !== false,
      whyNot: e.why_not || '',
      local: Boolean(e.local),
      running: Boolean(e.running),
      canUse: Boolean(e.can_use),
      sizeBytes: e.bytes || 0,
      sizeText: formatSizeText(e.bytes),
      path: e.path || '',
      buildId: e.build_id || ''
    }));
    groups.push({
      group,
      family: rawFam,
      shape,
      label: group === 'generic' ? '通用主引擎 (strata-engine)' : (known ? known.label : (shape || rawFam)),
      engines: items
    });
  }

  const activeBuilds = {};
  if (oneJson.engine && oneJson.engine.root) {
    activeBuilds.generic = {
      version: oneJson.engine.version || '',
      folder: path.basename(String(oneJson.engine.root)),
      backend: oneJson.engine.backend || '',
      variant: oneJson.engine.variant || '',
      exe: oneJson.engine.exe || ''
    };
  }
  for (const s of (Array.isArray(oneJson.shapes) ? oneJson.shapes : [])) {
    if (s.engine && s.engine.root) {
      activeBuilds[s.shape] = {
        version: s.engine.version || '',
        folder: path.basename(String(s.engine.root)),
        backend: s.engine.backend || '',
        variant: s.engine.variant || '',
        exe: s.engine.exe || ''
      };
    }
  }

  const backends = [];
  for (const m of (Array.isArray(backendsJson.matrix) ? backendsJson.matrix : [])) {
    if (m.here !== false && m.backend && !backends.includes(m.backend)) backends.push(m.backend);
  }
  for (const g of groups) {
    for (const e of g.engines) if (e.backend && !backends.includes(e.backend)) backends.push(e.backend);
  }
  if (!backends.length) backends.push('cuda', 'cpu');

  return {
    ok: true,
    componentsDir: listJson.components_dir || oneJson.components_dir || '',
    defaultBackend: oneJson.backend || 'cuda',
    backends,
    serving: Boolean(listJson.serving),
    groups,
    activeBuilds
  };
}

async function listInstalledEngineBuilds(exePath, { timeout = 60000 } = {}) {
  if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata 启动器（strata.cmd）');
  const [listR, oneR, backR] = await Promise.all([
    runStrata(exePath, ['components', 'engines', '--output', 'json'], timeout),
    runStrata(exePath, ['components', 'engine', '--output', 'json'], timeout),
    runStrata(exePath, ['components', 'backends', '--output', 'json'], timeout)
  ]);
  const out = parseEngineBuilds(parseJsonFromText(listR.stdout) || {}, parseJsonFromText(oneR.stdout) || {}, parseJsonFromText(backR.stdout) || {});
  if (oneR && oneR.ok === false) out.error = String(oneR.stderr || '').slice(0, 200);
  return out;
}

function readJsonFileSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.udmax-' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

// Pin a shape engine folder in its own .updates/state.json (mirrors strata_control.engine_library._use_shape).
function setShapeEnginePin(componentsDir, shape, folderOrNull) {
  if (!componentsDir || !shape || !/^[a-z0-9_-]+$/i.test(shape)) throw new Error('无效的 shape 引擎标识: ' + shape);
  if (folderOrNull && (folderOrNull.includes('/') || folderOrNull.includes('\\') || folderOrNull.startsWith('.'))) {
    throw new Error('无效的引擎目录名: ' + folderOrNull);
  }
  const shapeRoot = path.join(componentsDir, 'shapes', shape);
  const stateFile = path.join(shapeRoot, '.updates', 'state.json');
  const data = readJsonFileSafe(stateFile) || { schema_version: 1 };
  if (!data.engine || typeof data.engine !== 'object') data.engine = {};
  if (folderOrNull) data.engine.pinned = folderOrNull;
  else delete data.engine.pinned;
  if (!Array.isArray(data.history)) data.history = [];
  data.history.push({
    at: new Date().toISOString(), action: 'use-shape-engine', shape,
    from: null, to: folderOrNull || 'newest', ok: true, by: 'udmax'
  });
  if (data.history.length > 100) data.history = data.history.slice(-100);
  writeJsonAtomic(stateFile, data);
  return stateFile;
}

// Switch a shape engine to a specific installed folder, or clear pin with target='newest'.
async function switchShapeEngine(exePath, shape, target, { wait = 20, backend = '' } = {}) {
  const info = await listInstalledEngineBuilds(exePath);
  if (info.serving) {
    throw new Error('当前有 Strata 模型正在运行（serving），为避免中断推理未切换引擎构建；请先停止 Strata 服务后再切换');
  }
  const group = info.groups.find(g => g.shape === shape);
  if (!group) throw new Error(`形状引擎 ${shape} 未在组件目录中找到`);
  const wantNewest = String(target || 'newest').toLowerCase() === 'newest' || String(target || '').toLowerCase() === 'auto';
  let item = null;
  if (!wantNewest) {
    const b = String(backend || '').toLowerCase();
    const pool = group.engines.filter(e => !b || b === 'auto' || e.backend.toLowerCase() === b);
    item = pool.find(e => e.folder === target) || pool.find(e => e.version === target);
    if (!item) throw new Error(`形状引擎 ${shape} 未安装构建 ${target}（已安装：${group.engines.map(e => e.version + '/' + e.folder).join(', ') || '无'}）`);
    if (!item.fits) throw new Error(`构建 ${item.version} 不适合当前电脑：${item.whyNot || '架构或驱动不匹配'}`);
  }
  const activeFolder = (info.activeBuilds[shape] && info.activeBuilds[shape].folder) || '';
  if (wantNewest) {
    setShapeEnginePin(info.componentsDir, shape, null);
  } else {
    if (activeFolder === item.folder) return { ok: true, status: 'already', folder: item.folder, version: item.version };
    setShapeEnginePin(info.componentsDir, shape, item.folder);
  }
  // Verify via read-only components engine that Strata now resolves to the requested folder.
  const oneR = await runStrata(exePath, ['components', 'engine', '--output', 'json'], 60000);
  const oneJ = parseJsonFromText(oneR.stdout) || {};
  const sh = (Array.isArray(oneJ.shapes) ? oneJ.shapes : []).find(s => s.shape === shape);
  const gotFolder = sh && sh.engine && sh.engine.root ? path.basename(String(sh.engine.root)) : '';
  if (wantNewest) {
    if (!gotFolder || !sh.usable) throw new Error(`切换形状引擎 ${shape} 到 newest 后组件自检未通过`);
    return { ok: true, status: 'switched', to: gotFolder, folder: gotFolder };
  }
  if (gotFolder !== item.folder) {
    throw new Error(`形状引擎 ${shape} 切换校验失败：期望 ${item.folder}，实际解析为 ${gotFolder || '空'}`);
  }
  return { ok: true, status: 'switched', to: item.folder, folder: item.folder, version: item.version };
}

// Unified engine build switch across generic (components use --family qwen) and shape engines (pin).
async function switchEngineBuild(exePath, { target, versionOrFolder, group = 'generic', shape = '', backend = '', wait = 20 } = {}) {
  const spec = String(target || versionOrFolder || 'newest').trim() || 'newest';
  const isGeneric = !shape && (group === 'generic' || group === 'qwen');
  if (isGeneric) {
    return switchGenericEngine(exePath, spec, { backend, wait });
  }
  const shapeId = shape || group.replace(/^shape:/, '');
  return switchShapeEngine(exePath, shapeId, spec, { wait, backend });
}

async function addLocalEngineBuild(exePath, folder, { backend = '', wait = 20, force = false } = {}) {
  const dir = String(folder || '').trim();
  if (!dir) throw new Error('请提供本地编译引擎所在文件夹路径');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('本地编译引擎目录不存在: ' + dir);
  const hasExe = fs.existsSync(path.join(dir, 'strata.exe')) || fs.existsSync(path.join(dir, 'strata'));
  if (!hasExe) throw new Error(`目录中未找到引擎程序 strata.exe（或 strata）: ${dir}`);
  const hasBuildJson = fs.existsSync(path.join(dir, 'BUILD.json'));
  const b = String(backend || '').trim().toLowerCase();
  if (!hasBuildJson && (!b || b === 'auto')) {
    throw new Error('目录中缺少 BUILD.json（无法识别显卡后端/架构）；请提供含 BUILD.json 的编译目录，或指定 --backend 后端类型');
  }
  const args = ['components', 'add-build', dir, '--wait', String(Number(wait) >= 0 ? Number(wait) : 20), '--output', 'json'];
  if (b && b !== 'auto' && /^[a-z0-9-]+$/.test(b)) args.push('--backend', b);
  if (force) args.push('--force');
  const r = await runStrata(exePath, args, 240000);
  const j = parseJsonFromText(r.stdout);
  if (!r.ok || (j && j.ok === false)) {
    const why = (j && ((j.error && j.error.message) || j.message || j.error)) || r.stderr.split('\n').filter(Boolean).slice(-4).join(' ') || r.stdout.slice(-400) || r.error;
    throw new Error('导入本地编译引擎失败: ' + String(why).slice(0, 500));
  }
  return j || { ok: true };
}

async function importStrataPackageFile(exePath, filePath, { force = false, emit = () => {} } = {}) {
  const file = String(filePath || '').trim();
  if (!file) throw new Error('请提供引擎包文件路径');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('引擎包文件不存在: ' + file);
  if (!/(\.tar\.gz|\.tgz|\.zip)$/i.test(file)) {
    throw new Error('仅支持 Strata 官方引擎包 (.tar.gz / .zip)；若导入自己编译的目录请使用「导入本地编译构建」。');
  }
  emit({ stage: 'install', percent: 30, message: `正在离线校验签名并安装本地引擎包 ${path.basename(file)}（含组件自测）...` });
  const args = ['components', 'install-file', file, '--output', 'json', '--wait', '60'];
  if (force) args.push('--force');
  const ins = await runStrata(exePath, args, 1200000);
  const ij = parseJsonFromText(ins.stdout);
  if (!ins.ok || (ij && ij.ok === false)) {
    const why = (ij && ((ij.error && ij.error.message) || ij.message || ij.error)) || ins.stderr.split('\n').filter(Boolean).slice(-3).join(' ') || ins.stdout.slice(-400) || ins.error;
    throw new Error(`本地引擎包安装失败: ${String(why).slice(0, 500)}`);
  }
  emit({ stage: 'done', percent: 100, message: `本地引擎包 ${path.basename(file)} 已安装（签名验证通过）` });
  return ij || { ok: true };
}

async function ensureStrataEngine({ exePath, route, store, hw, config = {}, emit = () => {}, signal, version, force = false, checkLatest = false, componentsOverview = null }) {
  const targetVersion = version || route.engineVersion || '';
  const ov = componentsOverview || await getComponentsOverview(exePath);
  const already = componentInstalledInOverview(ov, route, targetVersion);
  if (already && !targetVersion && !force && !checkLatest) {
    return { ok: true, installed: true, alreadyInstalled: true, family: route.family, engineKind: route.engineKind, component: route.component, overview: ov };
  }

  const bundle = await loadFeedBundle({ exePath, store, config, emit });
  const pkg = pickFeedPackage(bundle.feed, { engineKind: route.engineKind, shape: route.shape, version: targetVersion, hw });
  if (already && !targetVersion && !force) {
    const installedActive = route.engineKind === 'shape'
      ? (((ov.shapes || []).find(s => s.shape === route.shape) || {}).activeVersion || '')
      : (ov.activeGenericVersion || '');
    if (installedActive && installedActive === pkg.version) {
      emit({ stage: 'done', percent: 100, version: pkg.version, component: route.component, message: `${route.component} 已是官方最新版 v${pkg.version}，无需重复下载` });
      return { ok: true, installed: true, alreadyInstalled: true, version: pkg.version, family: route.family, engineKind: route.engineKind, component: route.component, overview: ov };
    }
  }
  const sizeGB = +(pkg.size / (1024 ** 3)).toFixed(2);
  emit({
    stage: 'download', percent: 0, sizeGB, version: pkg.version, component: route.component,
    message: `正在下载 ${route.component} ${pkg.version} 引擎包（约 ${sizeGB} GB）...`
  });

  const pkgDir = path.join(store.dataDir, 'strata-packages');
  const baseName = path.basename(new URL(resolvePackageUrl(pkg.url, bundle.feed)).pathname) || `${route.component}-${pkg.version}.tar.gz`;
  const dest = path.join(pkgDir, baseName);
  const url = resolvePackageUrl(pkg.url, bundle.feed);

  let dl = await downloadFile({
    url, dest, expectedSize: pkg.size || 0, expectedSha256: pkg.sha256 || '',
    config, signal, label: route.component,
    onProgress: (p) => emit({
      stage: 'download', percent: p.percent, speedMBs: p.speedMBs, receivedBytes: p.receivedBytes, totalBytes: p.totalBytes,
      sizeGB, version: pkg.version, component: route.component,
      message: p.statusMessage ? `${route.component}: ${p.statusMessage}` : `下载 ${route.component} ${pkg.version}: ${p.percent}% (${p.speedMBs} MB/s)`
    })
  });
  if (!dl.ok && !dl.cancelled) {
    const mirror = (config.network && config.network.githubMirror) || DEFAULT_GITHUB_MIRRORS[0];
    const mUrl = buildProxiedGithubUrl(url, mirror);
    if (mUrl !== url) {
      emit({ stage: 'download', percent: 0, sizeGB, version: pkg.version, message: `直连下载受阻，改用优选镜像重试 ${route.component}...` });
      dl = await downloadFile({
        url: mUrl, dest, expectedSize: pkg.size || 0, expectedSha256: pkg.sha256 || '',
        config: { ...config, network: { ...(config.network || {}), githubMirror: mirror } },
        signal, label: route.component,
        onProgress: (p) => emit({ stage: 'download', percent: p.percent, speedMBs: p.speedMBs, sizeGB, version: pkg.version, message: `镜像下载 ${route.component}: ${p.percent}%` })
      });
    }
  }
  if (!dl.ok) throw new Error(`Strata 引擎包下载失败: ${dl.error}`);

  emit({ stage: 'install', percent: 100, sizeGB, version: pkg.version, message: `正在离线校验签名并安装 ${route.component} ${pkg.version}（含组件自检）...` });
  const args = ['components', 'install-file', dl.dest, '--output', 'json', '--wait', '30'];
  if (force) args.push('--force');
  const ins = await runStrata(exePath, args, 1200000);
  const ij = parseJsonFromText(ins.stdout);
  if (!ins.ok || (ij && ij.ok === false)) {
    const why = (ij && ((ij.error && ij.error.message) || ij.message || ij.error)) || ins.stderr.split('\n').filter(Boolean).slice(-3).join(' ') || ins.stdout.slice(-400) || ins.error;
    throw new Error(`Strata 引擎组件安装失败 (${route.component} ${pkg.version}): ${String(why).slice(0, 500)}`);
  }

  if (route.engineKind === 'generic') {
    const after = await getComponentsOverview(exePath);
    const activeIsTarget = after.activeGenericVersion === pkg.version || (after.genericUsable && !targetVersion);
    if (!activeIsTarget) {
      emit({ stage: 'switch', percent: 100, message: `切换默认通用引擎到 ${pkg.version}...` });
      await switchGenericEngine(exePath, pkg.version);
    }
  }

  const afterOv = await getComponentsOverview(exePath);
  emit({ stage: 'done', percent: 100, version: pkg.version, message: `${route.component} ${pkg.version} 引擎组件已就绪` });
  return {
    ok: true, installed: true, alreadyInstalled: false, version: pkg.version, sizeGB,
    family: route.family, engineKind: route.engineKind, component: route.component, overview: afterOv
  };
}

// Unique installable engine packages for this Strata architecture: 1 generic (strata-engine, shared by qwen/swift/coder)
// plus the 7 shape engine packages. Never duplicates strata-engine when iterating model families.
function listStrataComponentPackages() {
  const genericLabel = '通用主引擎（Qwen / Swift / Coder / Flash-Next）';
  const out = [{
    component: 'strata-engine', engineKind: 'generic', shape: '', family: 'qwen',
    families: STRATA_FAMILIES.filter(f => f.engineKind === 'generic').map(f => f.id),
    label: genericLabel
  }];
  for (const f of STRATA_FAMILIES) {
    if (f.engineKind !== 'shape') continue;
    if (out.some(p => p.component === f.component)) continue;
    out.push({
      component: f.component, engineKind: 'shape', shape: f.shape, family: f.id,
      families: [f.id], label: f.label
    });
  }
  return out;
}

async function listFeedEnginePackages({ exePath, store, hw, config = {}, force = false } = {}) {
  const bundle = await loadFeedBundle({ exePath, store, config, force });
  const plat = process.platform === 'win32' ? 'windows-x86_64' : `${process.platform}-x86_64`;
  return listStrataComponentPackages().map(desc => {
    try {
      const pkg = pickFeedPackage(bundle.feed, { engineKind: desc.engineKind, shape: desc.shape, hw });
      return Object.assign({}, desc, {
        available: true,
        version: pkg.version || '',
        size: Number(pkg.size) || 0,
        sizeLabel: formatSizeText(pkg.size),
        backend: pkg.backend || 'cuda',
        variant: pkg.variant || '',
        platform: pkg.platform || plat
      });
    } catch (e) {
      return Object.assign({}, desc, { available: false, error: e.message || String(e), version: '', size: 0, sizeLabel: '' });
    }
  });
}

// Sequential, cancellable batch installer with per-package dedup, overall progress events and continue-on-error.
async function installStrataComponentsBatch({ packages, installOne, emit = () => {}, shouldCancel = () => {} }) {
  const uniq = [];
  const seen = new Set();
  for (const p of (packages || [])) {
    if (!p || !p.component || seen.has(p.component)) continue;
    seen.add(p.component);
    uniq.push(p);
  }
  const batchTotal = uniq.length;
  const installed = [], failed = [], skipped = [];
  for (let i = 0; i < uniq.length; i++) {
    const item = uniq[i];
    const batchIndex = i + 1;
    if (shouldCancel()) {
      skipped.push(item.component);
      continue;
    }
    const baseMsg = (m) => `[${batchIndex}/${batchTotal}] ${item.component}: ${m || ''}`;
    const emitWrapped = (p = {}) => {
      const innerStage = p.stage || 'download';
      const stage = innerStage === 'done' ? 'item-done' : innerStage;
      const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
      const frac = innerStage === 'done' ? 1 : (innerStage === 'download' ? (pct / 100) * 0.95 : (innerStage === 'install' ? 0.97 : 0.05));
      const overallPercent = batchTotal ? +(((i + frac) / batchTotal) * 100).toFixed(1) : 100;
      emit(Object.assign({}, p, {
        batch: true, stage, itemDone: innerStage === 'done', batchIndex, batchTotal, overallPercent, percent: pct,
        component: item.component, message: baseMsg(p.message || innerStage || '处理中')
      }));
    };
    emitWrapped({ stage: 'start', percent: 0, message: `开始准备引擎组件 ${item.label || item.component}` });
    try {
      const res = await installOne(item, emitWrapped);
      installed.push({
        component: item.component, family: item.family,
        version: (res && res.version) || '',
        alreadyInstalled: Boolean(res && res.alreadyInstalled)
      });
    } catch (e) {
      if (shouldCancel()) {
        skipped.push(item.component);
        emit({ batch: true, stage: 'cancelled', batchIndex, batchTotal, percent: 0, overallPercent: +((i / Math.max(1, batchTotal)) * 100).toFixed(1), message: `已取消批量安装（${item.component} 下载已中止）` });
        continue;
      }
      const msg = String((e && e.message) || e || '未知错误');
      failed.push({ component: item.component, family: item.family, error: msg });
      emit({ batch: true, stage: 'item-error', batchIndex, batchTotal, percent: 100, overallPercent: +(((i + 1) / Math.max(1, batchTotal)) * 100).toFixed(1), component: item.component, message: `[${batchIndex}/${batchTotal}] ${item.component} 安装失败（已跳过继续其余组件）: ${msg}` });
    }
  }
  const cancelled = shouldCancel();
  emit({
    batch: true, stage: cancelled ? 'cancelled' : (failed.length ? 'done-with-errors' : 'done'),
    status: cancelled ? 'cancelled' : (failed.length ? 'partial' : 'done'),
    batchIndex: batchTotal, batchTotal, percent: 100, overallPercent: cancelled ? undefined : 100,
    installedCount: installed.length, failedCount: failed.length, skippedCount: skipped.length,
    message: cancelled
      ? `批量安装已取消：完成 ${installed.length} 个，跳过/剩余 ${skipped.length} 个，失败 ${failed.length} 个`
      : (failed.length
        ? `批量处理完成（部分失败）：共 ${batchTotal} 个，成功 ${installed.length} 个，失败 ${failed.length} 个（${failed.map(f => f.component).join('、')}）`
        : `批量处理完成：${batchTotal} 个引擎组件全部就绪`)
  });
  return { ok: failed.length === 0 && !cancelled, cancelled, total: batchTotal, installed, failed, skipped };
}

function strataLaunchDir() {
  if (process.env.STRATA_LAUNCH_DIR) return process.env.STRATA_LAUNCH_DIR;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'Strata', 'launch');
  }
  const stateRoot = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(process.env.STRATA_STATE_DIR || path.join(stateRoot, 'strata'), 'launch');
}

function strataContextLabel(ctx) {
  const raw = String(ctx || '').trim().toLowerCase();
  const m = raw.match(/^(\d+(?:\.\d+)?)([km])$/);
  const tokens = m ? Math.round(Number(m[1]) * (m[2] === 'k' ? 1024 : 1048576)) : (/^\d+$/.test(raw) ? Number(raw) : 0);
  if (!tokens) return '';
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}k` : String(tokens);
}

module.exports = {
  strataLaunchDir,
  strataContextLabel,
  DEFAULT_FEED_URL,
  STRATA_FAMILIES,
  FAMILY_MAP,
  STRATA_KV_MODES,
  extractQuantSize,
  matchStrataFamily,
  getCachedStrataRoute,
  resolveStrataRoute,
  scanModel,
  getComponentsOverview,
  componentInstalledInOverview,
  switchGenericEngine,
  ensureStrataEngine,
  runStrata,
  pickFeedPackage,
  STRATA_FAMILY_SIZES,
  STRATA_FAMILY_EXTRA_SIZES,
  STRATA_FAMILY_PREFERRED_SIZE,
  listCatalogModelSizes,
  recommendCatalogBuild,
  resolveCatalogModelSize,
  switchEngineBuild,
  switchShapeEngine,
  listInstalledEngineBuilds,
  parseEngineBuilds,
  setShapeEnginePin,
  addLocalEngineBuild,
  readGgufInfo,
  normalizeScannedFamily,
  applyScanToRoute,
  listStrataComponentPackages,
  listFeedEnginePackages,
  installStrataComponentsBatch,
  importStrataPackageFile,
  resolvePackageUrl
};
