'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Parse human context sizes ("128k", "256K", "1m", "1048576") into an integer token count.
 * Returns NaN when the value cannot be parsed.
 */
function parseContextTokens(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
  if (!s || s === 'auto') return NaN;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!m) return NaN;
  const mult = m[2] === 'k' ? 1024 : (m[2] === 'm' ? 1048576 : 1);
  const n = Math.round(Number(m[1]) * mult);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

/**
 * Inspect on-disk GGUF shards for missing files or truncated/aborted shard downloads.
 * Purely size/stat based: non-final shards in a llama.cpp/HF GGUF split are equal-sized and
 * at least as large as the final shard, so a non-final shard much smaller than the largest
 * shard (e.g. a 74 MiB partial download next to a 118 MiB last shard, or a 2 GiB partial next
 * to 16 GiB full shards) is a reliable corruption signal without false positives on tiny test files.
 */
function inspectShardSet(model) {
  const out = { missingFiles: [], anomalousFiles: [], shardSizes: [], isSharded: false };
  if (!model || !model.path) return out;
  const base = path.basename(model.path);
  const m = base.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
  if (!m) {
    if (!fs.existsSync(model.path)) out.missingFiles.push(base);
    return out;
  }
  const total = parseInt(m[3], 10);
  if (!(total >= 2)) return out;
  out.isSharded = true;
  const dir = path.dirname(model.path);
  const sizes = [];
  for (let i = 1; i <= total; i++) {
    const name = `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`;
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) {
      out.missingFiles.push(name);
      sizes.push({ index: i, name, size: 0, exists: false });
    } else {
      const sz = fs.statSync(full).size;
      sizes.push({ index: i, name, size: sz, exists: true });
    }
  }
  out.shardSizes = sizes;
  const maxSize = Math.max(0, ...sizes.map(s => s.size));
  if (maxSize > 0) {
    for (const s of sizes) {
      if (!s.exists || s.index === total) continue; // last shard is allowed to be smaller
      if (s.size < maxSize * 0.7) {
        out.anomalousFiles.push(`${s.name} (${(s.size / 1048576).toFixed(0)} MiB，仅为最大分片 ${(maxSize / 1048576).toFixed(0)} MiB 的 ${Math.round(s.size / maxSize * 100)}%)`);
      }
    }
  }
  return out;
}

function compatibleWithEngine(model, engineId) {
  if (!model || !engineId) return true;
  if (Array.isArray(model.compatibleEngines) && model.compatibleEngines.length) {
    return model.compatibleEngines.includes(engineId);
  }
  return true;
}

/**
 * Return a human-readable Chinese error string when the model cannot be launched on engineId,
 * or '' when healthy. Used by ServerManager preflight and LaunchDoctor pre-checks.
 */
function modelIntegrityError(model, engineId) {
  if (!model || !model.path) return '尚未选择模型文件。';
  const shard = inspectShardSet(model);
  if (shard.missingFiles.length) {
    return `模型缺少 ${shard.missingFiles.length} 个分片文件（如 ${shard.missingFiles[0]}），请补齐分片后再启动。`;
  }
  if (!fs.existsSync(model.path)) return '模型路径不存在: ' + model.path;
  if (shard.anomalousFiles.length) {
    return `模型分片疑似未下载完整或已损坏（非末尾分片体积异常偏小）：${shard.anomalousFiles.slice(0, 2).join('；')}。请重新下载完整分片或更换模型。`;
  }
  if (model.missingShards && model.missingShards.length && !shard.missingFiles.length) {
    // Cached missingShards flag exists but disk check passed -> refresh assumption; don't block.
  }
  if (!compatibleWithEngine(model, engineId)) {
    return `模型「${model.name || model.path}」标记仅兼容引擎 [${model.compatibleEngines.join(', ')}]，与当前引擎 ${engineId} 不匹配。`;
  }
  return '';
}

function findModelVisionPath(model) {
  if (!model || !model.path) return '';
  if (model.visionPath && fs.existsSync(model.visionPath)) return model.visionPath;
  if (model.format && model.format !== 'gguf') return '';
  const dir = path.dirname(model.path);
  const candidates = [];
  for (const d of [dir, path.dirname(dir)]) {
    try {
      for (const f of fs.readdirSync(d)) {
        const low = f.toLowerCase();
        if (low.endsWith('.gguf') && low.includes('mmproj')) {
          const full = path.join(d, f);
          try { if (fs.statSync(full).isFile()) candidates.push(full); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  if (!candidates.length) return '';
  // Prefer sidecar in the same directory as the model, then stable name order
  candidates.sort((a, b) => {
    const da = path.dirname(a) === dir ? 0 : 1;
    const db = path.dirname(b) === dir ? 0 : 1;
    return da !== db ? da - db : a.localeCompare(b);
  });
  return candidates[0];
}

// Fill in missing vision sidecar references from the selected model (non-mutating shallow copy).
function enrichLaunchWithSidecars(engineId, launch = {}, model = null) {
  const out = Object.assign({}, launch);
  const visionPath = findModelVisionPath(model);
  if (!visionPath) return out;
  if (engineId === 'llamacpp' && !out.mmprojPath) out.mmprojPath = visionPath;
  if (engineId === 'seppia' && !out.visionPathOverride) out.visionPathOverride = visionPath;
  return out;
}

module.exports = {
  parseContextTokens, inspectShardSet, compatibleWithEngine, modelIntegrityError,
  findModelVisionPath, enrichLaunchWithSidecars
};
