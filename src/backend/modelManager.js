'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { downloadFile, fetchJson } = require('./download');

const CATALOG = [
  {
    family: 'Qwen4-35B-A3B',
    desc: '35B MoE (Gated DeltaNet + 全注意力 VLM)，支持 NVFP4 / FP8 / GGUF / PLE 主机流式表，最高 1M 原生上下文。',
    tags: ['主推', '支持视觉', '1M 上下文'],
    options: [
      { label: '3090/4090 推荐 UD-IQ4_XS (GGUF 2分片 ~32GB)', repo: 'unsloth/Qwen4-35B-A3B-GGUF', subdir: 'UD-IQ4_XS', quantHint: 'kv=int8', mmproj: 'mmproj-BF16.gguf', drafterRepo: 'RadixArk/Qwen4-35B-A3B-Dflash2' },
      { label: '高质量 UD-Q4_K_XL (GGUF ~38GB)', repo: 'unsloth/Qwen4-35B-A3B-GGUF', subdir: 'UD-Q4_K_XL', quantHint: 'kv=seal2', mmproj: 'mmproj-BF16.gguf', drafterRepo: '' },
      { label: '5090/PRO6000 NVFP4 官方量化', repo: 'nvidia/Qwen4-35B-A3B-NVFP4', subdir: '', quantHint: 'kv=fp8', mmproj: '', drafterRepo: '' },
      { label: 'FP8 官方精度 (需 ≥32GB 显存或卸载)', repo: 'Qwen/Qwen4-35B-A3B-FP8', subdir: '', quantHint: 'kv=fp8', mmproj: '', drafterRepo: '' }
    ]
  },
  {
    family: 'Qwen3.6-35B-A3B',
    desc: '35B MoE 多模态模型，支持 NVFP4 / FP8 / GGUF / 视觉与 Hybrid DFlash2 推测解码。',
    tags: ['支持视觉', 'DFlash2'],
    options: [
      { label: 'GGUF UD-IQ4_XS (性价比首选)', repo: 'unsloth/Qwen3.6-35B-A3B-GGUF', subdir: 'UD-IQ4_XS', quantHint: 'kv=int8', mmproj: '', drafterRepo: 'incoai/Qwen3.6-35B-A3B-DFlash2' },
      { label: 'NVFP4 官方量化', repo: 'nvidia/Qwen3.6-35B-A3B-NVFP4', subdir: '', quantHint: 'kv=int8', mmproj: '', drafterRepo: '' }
    ]
  },
  {
    family: 'Inkling-2-Mini',
    desc: '交错滑窗+全注意力 MoE，独占 k8v4/int4/fp4/tq4 与 2-bit SealKV 压缩格式，支持 DSpark。',
    tags: ['KV压缩最强', 'SealKV'],
    options: [
      { label: 'GGUF UD-IQ4_XS', repo: 'unsloth/Inkling-2-Mini-GGUF', subdir: '', quantHint: 'kv=seal2', mmproj: '', drafterRepo: 'incoai/Inkling-2-Mini-DFlash2' },
      { label: '官方 NVFP4', repo: 'thinkingmachines/Inkling-2-Mini', subdir: '', quantHint: 'kv=seal2', mmproj: '', drafterRepo: 'incoai/Inkling-2-Mini-DFlash2' }
    ]
  },
  {
    family: 'Muse-Glimmer-1.5-30B',
    desc: '30B 稠密多模态 Transformer，3:1 滑窗注意力，支持 mmproj 视觉与 Tree-DFlash2。',
    tags: ['多模态', '稠密模型'],
    options: [
      { label: 'GGUF UD-Q4_K_XL (unsloth)', repo: 'unsloth/Muse-Glimmer-1.5-30B-GGUF', subdir: '', quantHint: 'kv=int8', mmproj: '', drafterRepo: '' },
      { label: 'NVFP4 官方量化', repo: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4', subdir: '', quantHint: 'kv=fp8', mmproj: '', drafterRepo: '' }
    ]
  },
  {
    family: 'NemoChonk-Nano-95B-A7B',
    desc: 'Mistral 95B MoE (A7B) 多模态模型，支持 MXFP4、GGUF 混合 CPU+GPU 专家外溢与原生 MTP。',
    tags: ['95B MoE', '混合卸载'],
    options: [
      { label: 'GGUF UD-Q4_K_XL (配合混合外溢)', repo: 'unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF', subdir: '', quantHint: 'kv=int8', mmproj: '', drafterRepo: '' }
    ]
  }
];

const CATALOG_BY_ENGINE = {
  seppia: CATALOG,
  llamacpp: [
    {
      family: '轻量快速体验 (0.5B)',
      desc: '体积小巧（Q4_K_M 约 470MB），下载快、CPU 即可流畅运行，适合测试 llama.cpp 部署与连通性。',
      tags: ['入门体验', 'CPU可跑', '秒级下载'],
      options: [
        { label: 'Qwen2.5-0.5B Q4_K_M (约470MB)', repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF', subdir: '', quantHint: '', mmproj: '' },
        { label: 'Qwen2.5-0.5B Q8_0 (约650MB)', repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF', subdir: '', quantHint: '' }
      ]
    },
    {
      family: '通用均衡 (4B)',
      desc: '新一代 4B 稠密 GGUF，适合消费级显卡日常对话与代码辅助。',
      tags: ['高性价比', 'GGUF'],
      options: [
        { label: 'unsloth Qwen3.5-4B-GGUF (自选量化)', repo: 'unsloth/Qwen3.5-4B-GGUF', subdir: '', quantHint: '' }
      ]
    },
    {
      family: '7B 经典通用 (Qwen2.5)',
      desc: '官方 Qwen2.5-7B-Instruct GGUF，生态成熟，支持 CUDA / Vulkan / CPU 全后端。',
      tags: ['7B 主流', '多后端'],
      options: [
        { label: '官方 Q4_K_M / 多量化可选', repo: 'Qwen/Qwen2.5-7B-Instruct-GGUF', subdir: '', quantHint: '' }
      ]
    }
  ],
  strata: [
    {
      family: 'Qwen4-35B-A3B-Strata (原生 .strata 包)',
      desc: 'Strata 官方原生包，提供 Balanced / Compact / Ultra 档位，支持 GPU+内存混合专家推理。',
      tags: ['官方原生', '.strata', 'MoE'],
      options: [
        { label: 'Compact 版本 (约11~15GB，更低显存门槛)', repo: 'strata-engine/Qwen4-35B-A3B-Strata', subdir: '', quantHint: '', groupMatch: 'Compact' },
        { label: 'Balanced 均衡版本 (约22GB)', repo: 'strata-engine/Qwen4-35B-A3B-Strata', subdir: '', quantHint: '', groupMatch: 'Balanced' }
      ]
    },
    {
      family: 'Inkling-2-Mini-Strata',
      desc: 'Strata 官方 Inkling-2-Mini 原生包，交错滑窗 MoE，长上下文高效推理。',
      tags: ['官方原生', '.strata'],
      options: [
        { label: '浏览 Inkling-2-Mini 所有包', repo: 'strata-engine/Inkling-2-Mini-Strata', subdir: '', quantHint: '' }
      ]
    },
    {
      family: 'Ling-3.2-Air-Strata',
      desc: 'Ling 3.2 Air 的 Strata 专用打包版本。',
      tags: ['.strata', '多后端'],
      options: [
        { label: '浏览 Ling-3.2-Air 包', repo: 'strata-engine/Ling-3.2-Air-Strata', subdir: '', quantHint: '' }
      ]
    },
    {
      family: 'GGUF 通用模型 (Strata 同样兼容)',
      desc: 'Strata 的 --model-path 可直接读取单个 GGUF 或 GGUF 分片目录。',
      tags: ['GGUF', '跨引擎'],
      options: [
        { label: 'unsloth Qwen3.5-4B-GGUF', repo: 'unsloth/Qwen3.5-4B-GGUF', subdir: '', quantHint: '' }
      ]
    }
  ],
  basalt: [
    {
      family: '16GB 显存友好 STQ 社区包 (30/40系推荐)',
      desc: 'STQ-Trellis 混合比特打包，内嵌 DFlash 2 草稿模型与视觉塔；建议搭配 --kv int8 与 --spec 16（加载参数中 kv 选 int8）。',
      tags: ['.basalt', '16GB显存', 'DFlash 2'],
      options: [
        { label: 'Muse-Glimmer-1.5-30B STQ 3.00bpw (13.86GiB，16GB全显存)', repo: 'florian862-art/Muse-Glimmer-1.5-30B-STQ-Basalt', subdir: '', quantHint: '3.00bpw' },
        { label: 'Muse-Glimmer-1.5-30B STQ 2.50bpw (12.39GiB，12/16GB)', repo: 'florian862-art/Muse-Glimmer-1.5-30B-STQ-Basalt', subdir: '', quantHint: '2.50bpw' },
        { label: 'Qwen4-35B-A3B STQ 3.00bpw 16GB版 (26.55GiB)', repo: 'florian862-art/Qwen4-35B-A3B-STQ-Basalt', subdir: '', quantHint: '3.000bpw' }
      ]
    },
    {
      family: 'Qwen4-35B-A3B-Basalt 官方包',
      desc: 'Basalt 官方 NVFP4 / MXFP8 模型包。Blackwell 用原生 FP4，Ampere/Ada 分支通过 FP16 MMA 支持 NVFP4（专家外溢内存，体积较大）。',
      tags: ['NVFP4', '.basalt', '官方'],
      options: [
        { label: 'NVFP4 精度包 (~32GB，需内存协同)', repo: 'jesdga/Qwen4-35B-A3B-Basalt', subdir: '', quantHint: '', groupMatch: 'NVFP4' },
        { label: 'MXFP8 精度包 (~58GB，高内存需求)', repo: 'jesdga/Qwen4-35B-A3B-Basalt', subdir: '', quantHint: '', groupMatch: 'MXFP8' }
      ]
    },
    {
      family: '更多 Basalt 官方量化档',
      desc: '提供 IQ1~Q8 等多档量化 .basalt 包，可按显存与内存余量自由选择。',
      tags: ['多档量化', '.basalt'],
      options: [
        { label: 'Qwen3.8-Flash-Next (IQ1~Q8 全档，65GB起)', repo: 'jesdga/Qwen3.8-Flash-Next-Basalt', subdir: '', quantHint: '' },
        { label: 'Qwen3.8-27B-Basalt', repo: 'jesdga/Qwen3.8-27B-Basalt', subdir: '', quantHint: '' },
        { label: 'Inkling-2-Mini-Basalt', repo: 'jesdga/Inkling-2-Mini-Basalt', subdir: '', quantHint: '' },
        { label: 'Muse-Glimmer-1.5-Basalt 官方 NVFP4 (约18GiB)', repo: 'jesdga/Muse-Glimmer-1.5-Basalt', subdir: '', quantHint: '' }
      ]
    }
  ]
};

const FORMAT_ENGINE_MAP = {
  gguf: ['seppia', 'llamacpp', 'strata'],
  safetensors: ['seppia'],
  basalt: ['basalt'],
  strata: ['strata']
};

const KV_COMMON = ['auto', 'bf16', 'fp8', 'int8', 'seal4', 'seal42', 'seal3', 'seal2'];
const KV_INKLING = ['auto', 'bf16', 'fp8', 'int8', 'k8v4', 'int4', 'fp4', 'tq4', 'tq3', 'seal4', 'seal42', 'seal3', 'seal2'];

function kvOptionsForFamily(family) {
  return family === 'inkling2' ? KV_INKLING.slice() : KV_COMMON.slice();
}

function isSidecarName(filename) {
  const n = String(filename || '').toLowerCase();
  if (n.endsWith('.strata')) {
    return /[-_](mtp|vision|dflash|dspark|engram|draft)[-_.]/.test(n) || /[-_](mtp|vision|dflash|engram)\.strata$/.test(n);
  }
  if (n.endsWith('.basalt')) {
    return /[-_](mtp|vision|engram|draft)\.basalt$/.test(n);
  }
  return n.startsWith('mmproj') || n.startsWith('mtp') || n.includes('-mtp.') || n.includes('_mtp_') ||
    n.startsWith('dflash') || n.startsWith('dspark') || n.startsWith('ple') || n.startsWith('engram') ||
    /-ple-/.test(n);
}

function detectFamily(text) {
  const s = (text || '').toLowerCase();
  if (s.includes('inkling')) return 'inkling2';
  if (s.includes('nemochonk')) return 'nemochonk';
  if (s.includes('glimmer') || s.includes('muse-glimmer') || s.includes('muse_glimmer')) return 'muse';
  if (s.includes('qwen4') || s.includes('qwen3.6') || s.includes('qwen3_6')) return 'qwen4';
  return 'generic';
}

function walkFiles(dir, maxDepth, out = [], depth = 0) {
  if (depth > maxDepth) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, maxDepth, out, depth + 1);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function safeRelPath(rel) {
  const raw = String(rel || '').trim();
  if (!raw || raw.includes('\0')) throw new Error('非法的文件路径: ' + raw);
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error('拒绝绝对路径文件条目: ' + raw);
  }
  const norm = raw.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '..' || p === '.')) {
    throw new Error('拒绝包含目录穿越(..)的路径: ' + raw);
  }
  return parts.join('/');
}

function normalizeRepoInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return { repo: '', sourceHint: '' };
  const urlMatch = raw.match(/https?:\/\/(?:www\.)?(huggingface\.co|hf-mirror\.com|modelscope\.cn)\/([^?\s#]+)/i);
  if (urlMatch) {
    const host = urlMatch[1].toLowerCase();
    const segs = urlMatch[2].replace(/^models\//, '').split('/').filter(Boolean);
    if (segs.length >= 2 && !['resolve', 'tree', 'blob', 'files'].includes(segs[0])) {
      return {
        repo: decodeURIComponent(segs[0] + '/' + segs[1]),
        sourceHint: host === 'modelscope.cn' ? 'modelscope' : (host === 'hf-mirror.com' ? 'hf-mirror' : 'huggingface')
      };
    }
  }
  const clean = raw.replace(/^@/, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  return { repo: clean, sourceHint: '' };
}

function isPackWeightFile(fname) {
  const n = String(fname || '').toLowerCase();
  return (n.endsWith('.gguf') || n.endsWith('.basalt') || n.endsWith('.strata')) && !isSidecarName(fname);
}

function analyzeModelPath(inputPath) {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, path: resolved, error: '路径不存在: ' + resolved };
  }
  const st = fs.statSync(resolved);
  if (st.isFile()) {
    const fname = path.basename(resolved);
    const ext = path.extname(fname).toLowerCase();
    if (ext === '.basalt' || ext === '.strata') {
      const fmt = ext.slice(1);
      return buildModelRecord({
        name: path.basename(fname, ext),
        path: resolved,
        format: fmt,
        totalBytes: st.size,
        shardInfo: fmt === 'basalt' ? 'Basalt 原生模型包' : 'Strata 原生模型包',
        missingShards: [],
        family: detectFamily(fname),
        visionPath: '', drafterPath: '', plePath: ''
      });
    }
    if (ext === '.gguf') {
      if (isSidecarName(fname)) {
        return { ok: false, path: resolved, error: `${fname} 属于伴随组件 (视觉投影/草稿模型/PLE)，不能作为主模型启动。` };
      }
      const m = fname.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
      let mainPath = resolved;
      let totalBytes = st.size;
      const missingShards = [];
      const anomalousShards = [];
      let shardInfo = '';
      if (m) {
        const prefix = m[1];
        const total = parseInt(m[3], 10);
        const dir = path.dirname(resolved);
        shardInfo = `${total} 个分片`;
        totalBytes = 0;
        const sizes = [];
        for (let i = 1; i <= total; i++) {
          const shardName = `${prefix}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`;
          const shardPath = path.join(dir, shardName);
          if (i === 1) mainPath = shardPath;
          if (fs.existsSync(shardPath)) {
            const sz = fs.statSync(shardPath).size;
            totalBytes += sz;
            sizes.push({ index: i, shardName, size: sz });
          } else missingShards.push(shardName);
        }
        const maxSize = Math.max(0, ...sizes.map(s => s.size));
        if (maxSize > 0) {
          for (const s of sizes) {
            if (s.index < total && s.size < maxSize * 0.7) anomalousShards.push(s.shardName);
          }
        }
      }
      const sidecars = findSidecars(path.dirname(mainPath));
      const name = path.basename(path.dirname(mainPath)) + '/' + path.basename(mainPath);
      return buildModelRecord({
        name: path.basename(mainPath, '.gguf'),
        path: mainPath,
        format: 'gguf',
        totalBytes,
        shardInfo,
        missingShards,
        anomalousShards,
        family: detectFamily(name),
        ...sidecars
      });
    }
    if (ext === '.safetensors') {
      const dir = path.dirname(resolved);
      return analyzeModelPath(dir);
    }
    return { ok: false, path: resolved, error: '不支持的文件类型 (请选择 .gguf、.basalt、.strata 文件或 Safetensors 模型目录)' };
  }

  // Directory
  const files = walkFiles(resolved, 1);
  const hasConfig = files.some(f => path.dirname(f) === resolved && path.basename(f) === 'config.json');
  const safetensors = files.filter(f => f.endsWith('.safetensors'));
  if (hasConfig && safetensors.length > 0) {
    const totalBytes = safetensors.reduce((acc, f) => acc + fs.statSync(f).size, 0);
    const sidecars = findSidecars(resolved);
    const stFiles = files.filter(f => /\.(safetensors|json|model)$/.test(f) || path.basename(f).startsWith('tiktoken'));
    const dirBytes = stFiles.reduce((acc, f) => acc + fs.statSync(f).size, 0);
    return buildModelRecord({
      name: path.basename(resolved),
      path: resolved,
      format: 'safetensors',
      totalBytes: dirBytes || totalBytes,
      shardInfo: `${safetensors.length} 个权重文件`,
      missingShards: [],
      family: detectFamilyFromConfig(resolved),
      ...sidecars
    });
  }

  // Look for primary candidates inside dir (top level first)
  const candidates = [];
  const topFiles = fs.readdirSync(resolved);
  for (const f of topFiles) {
    if (!isPackWeightFile(f)) continue;
    const mm = f.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    if (mm && parseInt(mm[1], 10) !== 1) continue;
    candidates.push(path.join(resolved, f));
  }
  if (candidates.length === 1) return analyzeModelPath(candidates[0]);
  if (candidates.length > 1) {
    return { ok: false, path: resolved, multiple: true, candidates, error: '该目录下存在多个主模型文件，请直接选择具体的模型文件。' };
  }
  // one level nested
  for (const sub of topFiles) {
    const subPath = path.join(resolved, sub);
    try {
      if (fs.statSync(subPath).isDirectory() && !sub.startsWith('.')) {
        const r = analyzeModelPath(subPath);
        if (r.ok) return r;
      }
    } catch (_) {}
  }
  return { ok: false, path: resolved, error: '目录中未找到 config.json + safetensors、.gguf、.basalt 或 .strata 模型文件。' };
}

function detectFamilyFromConfig(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    const arch = JSON.stringify(j.architectures || '') + ' ' + (j.model_type || '');
    const f = detectFamily(arch + ' ' + path.basename(dir));
    if (f !== 'generic') return f;
  } catch (_) {}
  return detectFamily(path.basename(dir));
}

function findSidecars(dir) {
  const out = { visionPath: '', drafterPath: '', plePath: '' };
  for (const baseDir of [dir, path.dirname(dir)]) {
    try {
      for (const f of fs.readdirSync(baseDir)) {
        const full = path.join(baseDir, f);
        const low = f.toLowerCase();
        if (low.endsWith('.gguf') && low.includes('mmproj') && !out.visionPath) out.visionPath = full;
        if ((low.startsWith('dflash') || low.startsWith('dspark')) && (low.endsWith('.gguf') || fs.statSync(full).isDirectory()) && !out.drafterPath) out.drafterPath = full;
      }
    } catch (_) {}
  }
  return out;
}

function buildModelRecord(fields) {
  const kvOpts = kvOptionsForFamily(fields.family);
  let defaultKv = 'int8';
  if (fields.family === 'inkling2') defaultKv = 'seal2';
  return {
    ok: true,
    id: 'm_' + crypto.createHash('md5').update(fields.path.toLowerCase()).digest('hex').slice(0, 10),
    name: fields.name,
    path: fields.path,
    format: fields.format,
    compatibleEngines: FORMAT_ENGINE_MAP[fields.format] || [],
    sizeBytes: fields.totalBytes || 0,
    sizeGiB: +(((fields.totalBytes || 0) / 1073741824)).toFixed(1),
    shardInfo: fields.shardInfo || '',
    missingShards: fields.missingShards || [],
    anomalousShards: fields.anomalousShards || [],
    family: fields.family,
    visionPath: fields.visionPath || '',
    drafterPath: fields.drafterPath || '',
    plePath: fields.plePath || '',
    defaultKv: kvOpts.includes(defaultKv) ? defaultKv : 'auto',
    addedAt: new Date().toISOString()
  };
}

function computeCommonDirPrefix(paths) {
  if (!paths.length) return '';
  const split = paths.map(p => String(p).replace(/\\/g, '/').split('/').slice(0, -1));
  if (split.some(s => s.length === 0)) return '';
  let prefix = [];
  for (let i = 0; i < Math.min(...split.map(s => s.length)); i++) {
    const seg = split[0][i];
    if (split.every(s => s[i] === seg)) prefix.push(seg);
    else break;
  }
  return prefix.length ? prefix.join('/') + '/' : '';
}

function isSubpathOfDir(parent, child) {
  const p = path.resolve(parent).toLowerCase();
  const c = path.resolve(child).toLowerCase();
  return c.startsWith(p + path.sep);
}

function isDangerousDir(p) {
  if (!p) return true;
  const r = path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const root = path.parse(path.resolve(p)).root.replace(/[\\/]+$/, '').toLowerCase();
  return r === root || r === path.resolve(require('os').homedir()).toLowerCase() || r === (process.env.SystemRoot || 'c:\\windows').toLowerCase();
}

function cleanupTaskFiles(state) {
  let removed = 0;
  let freedBytes = 0;
  const delFile = (p) => {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        freedBytes += fs.statSync(p).size;
        fs.unlinkSync(p);
        removed++;
      }
    } catch (_) {}
  };
  // Remove partial .part files and any files newly created by this task
  for (const dest of state.plannedDests || []) {
    delFile(dest + '.part');
    if ((state.ownedFiles || []).includes(dest)) delFile(dest);
  }
  // Remove emptied directories strictly inside targetDir
  if (state.targetDir && fs.existsSync(state.targetDir)) {
    const dirs = [];
    const collect = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { dirs.push(path.join(d, e.name)); collect(path.join(d, e.name)); }
      }
    };
    try { collect(state.targetDir); } catch (_) {}
    dirs.sort((a, b) => b.length - a.length).forEach(d => {
      try { if (fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch (_) {}
    });
    // Remove targetDir itself only if empty AND it was created inside modelStoreDir or was the explicit custom targetDir
    try {
      if (fs.readdirSync(state.targetDir).length === 0 && (state.targetDirCustom || state.createdTargetDir)) {
        if (!isDangerousDir(state.targetDir)) fs.rmdirSync(state.targetDir);
      }
    } catch (_) {}
  }
  return { removed, freedBytes };
}

class ModelManager {
  constructor(configStore, emit) {
    this.store = configStore;
    this.emit = emit || (() => {});
    this.downloads = new Map();
  }

  list() {
    const cfg = this.store.get();
    return cfg.models.map(m => {
      const check = analyzeModelPath(m.path);
      if (check.ok) {
        const compat = (Array.isArray(m.compatibleEngines) && m.compatibleEngines.length) ? m.compatibleEngines : check.compatibleEngines;
        return { ...m, ...check, compatibleEngines: compat, visionPath: m.visionPath || check.visionPath, drafterPath: m.drafterPath || check.drafterPath, name: m.name || check.name };
      }
      return { ...m, compatibleEngines: m.compatibleEngines || FORMAT_ENGINE_MAP[m.format] || [], missing: true, error: check.error };
    });
  }

  getById(id) {
    return this.list().find(m => m.id === id) || null;
  }

  addLocal(modelPath) {
    const r = analyzeModelPath(modelPath);
    if (!r.ok) throw new Error(r.error);
    const cfg = this.store.get();
    const models = cfg.models.filter(m => path.resolve(m.path) !== path.resolve(r.path));
    models.push(r);
    this.store.update({ models });
    return r;
  }

  updateModelMeta(id, patch) {
    const cfg = this.store.get();
    const models = cfg.models.map(m => m.id === id ? { ...m, ...patch } : m);
    this.store.update({ models });
    return models.find(m => m.id === id);
  }

  removeModel(id) {
    const cfg = this.store.get();
    const models = cfg.models.filter(m => m.id !== id);
    const patch = { models };
    if (cfg.activeModelId === id) patch.activeModelId = models[0] ? models[0].id : '';
    this.store.update(patch);
    return { ok: true };
  }

  deleteModelFiles({ id, mode = 'files', includeSidecars = false } = {}) {
    const cfg = this.store.get();
    const m = cfg.models.find(x => x.id === id);
    if (!m) throw new Error('未找到该模型记录');
    const modelPath = path.resolve(m.path);
    const modelStoreDir = cfg.modelStoreDir;
    const allowedRoots = [modelStoreDir, ...(cfg.scanDirs || [])].filter(Boolean);
    const insideAllowed = allowedRoots.some(r => isSubpathOfDir(r, modelPath) || isSubpathOfDir(r, path.dirname(modelPath)));

    let targets = [];
    let removeDir = '';

    if (mode === 'folder') {
      const dirToRemove = m.format === 'safetensors' && fs.existsSync(modelPath) && fs.statSync(modelPath).isDirectory()
        ? modelPath : path.dirname(modelPath);
      if (isDangerousDir(dirToRemove) || dirToRemove === path.dirname(modelStoreDir) || path.resolve(dirToRemove) === path.resolve(modelStoreDir)) {
        throw new Error('安全保护：拒绝删除默认模型总目录或系统目录，请选择「删除权重文件」模式。');
      }
      if (!insideAllowed) {
        // Allow self-contained model folder (has config.json or only weight files) even outside modelStoreDir? Require confirmation explicit flag.
        const files = fs.existsSync(dirToRemove) ? fs.readdirSync(dirToRemove) : [];
        const weightOnly = files.filter(f => !['config.json', 'README.md', '.gitattributes'].includes(f)).every(f => /\.(gguf|basalt|strata|safetensors|json|model|txt|jinja)$/i.test(f));
        if (!weightOnly || !files.length) {
          throw new Error('安全保护：该模型目录不在已设置的模型库目录内，且含非模型文件。仅允许删除「权重文件」或先移动到模型库目录后再删除整个目录。');
        }
      }
      removeDir = dirToRemove;
      if (fs.existsSync(removeDir)) {
        const allF = walkFiles(removeDir, 8);
        for (const f of allF) { try { targets.push(f); } catch (_) {} }
      }
    } else {
      if (m.format === 'safetensors') {
        const dir = fs.existsSync(modelPath) && fs.statSync(modelPath).isDirectory() ? modelPath : path.dirname(modelPath);
        targets = walkFiles(dir, 1).filter(f => f.toLowerCase().endsWith('.safetensors'));
      } else if (m.format === 'gguf') {
        const dir = path.dirname(modelPath);
        const base = path.basename(modelPath);
        const mm = base.match(/^(.*)-\d{5}-of-\d{5}\.gguf$/i);
        if (mm && fs.existsSync(dir)) {
          const re = new RegExp('^' + mm[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-\\d{5}-of-\\d{5}\\.gguf$', 'i');
          targets = fs.readdirSync(dir).filter(f => re.test(f)).map(f => path.join(dir, f));
        } else {
          targets = [modelPath];
        }
      } else {
        targets = [modelPath];
      }
      if (includeSidecars && m.visionPath && /\.gguf$/i.test(m.visionPath)) targets.push(m.visionPath);
      targets = Array.from(new Set(targets.map(t => path.resolve(t))));
      for (const t of targets) {
        if (!/\.(gguf|basalt|strata|safetensors)$/i.test(t)) throw new Error('安全保护：拒绝删除非模型权重文件 ' + t);
      }
    }

    let deletedCount = 0;
    let freedBytes = 0;
    for (const t of targets) {
      try {
        if (fs.existsSync(t) && fs.statSync(t).isFile()) {
          freedBytes += fs.statSync(t).size;
          fs.unlinkSync(t);
          deletedCount++;
        }
      } catch (_) {}
    }
    if (removeDir && fs.existsSync(removeDir)) {
      try { fs.rmSync(removeDir, { recursive: true, force: true }); } catch (_) {}
    } else {
      // clean empty parent folder of shards if inside modelStoreDir
      try {
        const dir = path.dirname(modelPath);
        if (isSubpathOfDir(modelStoreDir, dir) && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch (_) {}
    }

    const models = cfg.models.filter(x => x.id !== id);
    const patch = { models };
    if (cfg.activeModelId === id) patch.activeModelId = models[0] ? models[0].id : '';
    this.store.update(patch);
    return { ok: true, deletedCount, freedBytes, removedDir: removeDir };
  }

  scanDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) throw new Error('扫描目录不存在');
    const allFiles = walkFiles(dirPath, 4);
    const foundMap = new Map();
    for (const f of allFiles) {
      const base = path.basename(f);
      if (isPackWeightFile(base)) {
        const mm = base.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
        if (mm && parseInt(mm[1], 10) !== 1) continue;
        const r = analyzeModelPath(f);
        if (r.ok) foundMap.set(path.resolve(r.path), r);
      } else if (base === 'config.json') {
        const dir = path.dirname(f);
        const r = analyzeModelPath(dir);
        if (r.ok && r.format === 'safetensors') foundMap.set(path.resolve(r.path), r);
      }
    }
    const cfg = this.store.get();
    const merged = cfg.models.filter(m => !foundMap.has(path.resolve(m.path)));
    const found = Array.from(foundMap.values());
    this.store.update({ models: [...merged, ...found] });
    return { count: found.length, models: found };
  }

  getCatalog(engineId) {
    return CATALOG_BY_ENGINE[engineId || 'seppia'] || CATALOG;
  }

  async browseRepo(repoInput, opts = {}) {
    const parsed = normalizeRepoInput(repoInput);
    const repo = parsed.repo;
    if (!repo) throw new Error('请填写模型仓库名或链接 (如 org/repo 或 HuggingFace/ModelScope 链接)');
    const cfg = this.store.get();
    const primary = opts.source || parsed.sourceHint || cfg.network.modelSource || 'modelscope';
    const allKinds = ['modelscope', 'huggingface', 'hf-mirror'];
    const order = [primary, ...allKinds.filter(k => k !== primary)];
    const candidates = order.map(kind => ({
      kind,
      url: kind === 'modelscope'
        ? `https://modelscope.cn/api/v1/models/${repo}/repo/files?Recursive=true`
        : `${kind === 'hf-mirror' ? 'https://hf-mirror.com' : 'https://huggingface.co'}/api/models/${repo}/tree/main?recursive=true`
    }));

    let lastErr = '';
    for (const c of candidates) {
      const res = await fetchJson(c.url, cfg, 30000);
      if (res.ok && res.data) {
        let files = [];
        if (c.kind === 'modelscope' && res.data.Data && Array.isArray(res.data.Data.Files)) {
          files = res.data.Data.Files.filter(f => f.Type === 'blob' || f.Size > 0).map(f => ({ path: f.Path, size: f.Size || 0 }));
        } else if (Array.isArray(res.data)) {
          files = res.data.filter(f => f.type === 'file').map(f => ({ path: f.path, size: f.size || 0 }));
        }
        if (files.length) {
          const mmprojFiles = files.filter(f => path.basename(f.path).toLowerCase().startsWith('mmproj') && f.path.toLowerCase().endsWith('.gguf'));
          const formats = new Set();
          for (const f of files) {
            const low = f.path.toLowerCase();
            if (low.endsWith('.gguf')) formats.add('gguf');
            if (low.endsWith('.basalt')) formats.add('basalt');
            if (low.endsWith('.strata')) formats.add('strata');
            if (low.endsWith('.safetensors')) formats.add('safetensors');
          }
          return { ok: true, source: c.kind, repo, files, mmprojFiles, formats: Array.from(formats), dirs: summarizeQuantDirs(files) };
        }
      }
      lastErr = res.error || '未找到文件或仓库不存在';
    }
    return { ok: false, error: `查询模型仓库失败 (${lastErr})。已尝试 ModelScope、HuggingFace 与 hf-mirror 源。` };
  }

  async searchRepos(query) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: '请输入搜索关键词' };
    const cfg = this.store.get();
    for (const host of ['https://huggingface.co', 'https://hf-mirror.com']) {
      const url = `${host}/api/models?search=${encodeURIComponent(q)}&limit=20&sort=downloads&direction=-1`;
      const res = await fetchJson(url, cfg, 20000);
      if (res.ok && Array.isArray(res.data)) {
        return {
          ok: true,
          results: res.data.map(m => ({
            id: m.id, downloads: m.downloads || 0, likes: m.likes || 0,
            tags: (m.tags || []).filter(t => /gguf|safetensors|basalt|strata|text-generation/i.test(t)).slice(0, 5)
          }))
        };
      }
    }
    return { ok: false, error: '仓库搜索失败，请检查网络或代理设置（也可直接输入 org/repo 查询）' };
  }

  downloadUrlFor(source, repo, filePath) {
    const cleanP = filePath.split('/').map(encodeURIComponent).join('/');
    if (source === 'modelscope') {
      return `https://modelscope.cn/models/${repo}/resolve/master/${cleanP}`;
    }
    if (source === 'hf-mirror') {
      return `https://hf-mirror.com/${repo}/resolve/main/${cleanP}`;
    }
    return `https://huggingface.co/${repo}/resolve/main/${cleanP}`;
  }

  async startModelDownload(opts = {}) {
    const { repo, source = 'auto', subdirLabel = '', includeMmproj = false, mmprojPath = '' } = opts;
    const cfg = this.store.get();
    let normFiles = [];
    let isDirect = Array.isArray(opts.directUrls) && opts.directUrls.length > 0;
    let customTarget = opts.targetDir && String(opts.targetDir).trim() ? path.resolve(String(opts.targetDir).trim()) : '';

    if (isDirect) {
      normFiles = opts.directUrls.map(item => {
        const u = typeof item === 'string' ? item : item.url;
        if (!/^https?:\/\//i.test(u)) throw new Error('仅支持 http(s) 直链: ' + u);
        let name = (typeof item === 'object' && item.name) ? item.name : path.basename(u.split('?')[0]);
        name = safeRelPath(path.basename(name)).replace(/\//g, '_');
        return { path: name, url: u, size: (item && item.size) || 0 };
      });
      if (!customTarget) customTarget = path.join(cfg.modelStoreDir, 'direct-downloads');
    } else {
      if (!repo || !Array.isArray(opts.files) || !opts.files.length) throw new Error('缺少下载仓库或文件列表');
      const parsed = normalizeRepoInput(repo);
      if (!parsed.repo || !parsed.repo.includes('/')) throw new Error('仓库名格式应为 org/repo');
      normFiles = opts.files.map(f => {
        const rawPath = typeof f === 'string' ? f : f.path;
        const clean = safeRelPath(rawPath);
        return { path: clean, size: (typeof f === 'object' && f.size) || 0 };
      });
      if (mmprojPath && !normFiles.some(f => f.path === mmprojPath)) {
        normFiles.push({ path: safeRelPath(mmprojPath), size: 0, isMmproj: true });
      } else if (includeMmproj) {
        try {
          const browsed = await this.browseRepo(parsed.repo);
          const mm = (browsed.mmprojFiles || [])[0];
          if (mm && !normFiles.some(f => f.path === mm.path)) normFiles.push(mm);
        } catch (_) {}
      }
    }

    const repoStr = isDirect ? 'direct-url' : normalizeRepoInput(repo).repo;
    let useSource = source;
    if (useSource === 'auto' || isDirect) useSource = isDirect ? 'direct' : (cfg.network.modelSource || 'modelscope');

    const repoFolder = (repoStr.split('/').pop() || 'models').replace(/[^\w.-]/g, '_');
    const cleanSub = subdirLabel ? safeRelPath(subdirLabel).replace(/\//g, '_') : '';
    let targetDir = customTarget;
    if (!targetDir) {
      targetDir = cleanSub && !opts.flat
        ? path.join(cfg.modelStoreDir, repoFolder, cleanSub)
        : path.join(cfg.modelStoreDir, repoFolder);
    }

    const relPrefix = opts.preservePaths ? '' : computeCommonDirPrefix(normFiles.map(f => f.path));
    const mappedFiles = normFiles.map(f => {
      const rel = relPrefix && f.path.startsWith(relPrefix) ? f.path.slice(relPrefix.length) : f.path;
      const destRel = safeRelPath(rel);
      return { ...f, destRel, url: isDirect ? f.url : this.downloadUrlFor(useSource, repoStr, f.path) };
    });

    const plannedDests = mappedFiles.map(f => path.resolve(path.join(targetDir, f.destRel)));
    for (const d of plannedDests) {
      if (!isSubpathOfDir(targetDir, d)) throw new Error('安全保护：下载目标路径越界');
    }

    const ownedFiles = plannedDests.filter(d => !fs.existsSync(d));
    const createdTargetDir = !fs.existsSync(targetDir);

    const id = 'dl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    const controller = new AbortController();
    const state = {
      id, repo: repoStr, source: useSource, files: mappedFiles, targetDir,
      targetDirCustom: Boolean(customTarget), createdTargetDir,
      plannedDests, ownedFiles,
      direct: isDirect,
      formatHint: mappedFiles.some(f => /\.basalt$/i.test(f.path)) ? 'basalt' : (mappedFiles.some(f => /\.strata$/i.test(f.path)) ? 'strata' : ''),
      status: 'running', currentFile: '', overallPercent: 0,
      completedFiles: 0, totalFiles: mappedFiles.length,
      totalBytes: mappedFiles.reduce((s, f) => s + (f.size || 0), 0),
      receivedBytes: 0, speedMBs: 0, logs: [],
      controller, resultModel: null, resultModels: [],
      createdAt: new Date().toISOString(), cleanOnCancel: false
    };
    this.downloads.set(id, state);
    this.runModelDownload(state).catch(e => {
      state.status = state.controller.signal.aborted ? 'cancelled' : 'error';
      state.error = e.message;
      this.emit('model-download-update', this.publicDownloadState(state));
    });
    return { id, targetDir };
  }

  publicDownloadState(state) {
    const { controller, plannedDests, ownedFiles, _fileProg, ...rest } = state;
    return rest;
  }

  async runModelDownload(state) {
    if (!state._fileProg) state._fileProg = {};
    state.statusMessage = state.statusMessage || '';
    const emitUpd = () => this.emit('model-download-update', this.publicDownloadState(state));
    let lastProgressEmitAt = 0;
    const recomputeProgress = () => {
      let received = 0;
      let speedBps = 0;
      let pctSum = 0;
      state.files.forEach((f, i) => {
        const d = path.join(state.targetDir, f.destRel);
        const prog = state._fileProg[i];
        if (fs.existsSync(d)) {
          let sz = 0;
          try { sz = fs.statSync(d).size; } catch (_) {}
          received += sz;
          pctSum += 100;
        } else if (prog) {
          received += (prog.receivedBytes || 0);
          speedBps += (prog.speedBps || 0);
          const tot = (f.size || prog.totalBytes || 0);
          pctSum += tot > 0 ? Math.min(100, prog.receivedBytes * 100 / tot) : 0;
        }
      });
      state.receivedBytes = received;
      state.completedFilesBytes = received;
      state.speedMBs = +(speedBps / (1024 * 1024)).toFixed(2);
      state.overallPercent = state.totalBytes > 0
        ? Math.min(99.9, +(received * 100 / state.totalBytes).toFixed(1))
        : +(pctSum / Math.max(1, state.files.length)).toFixed(1);
    };
    const pushLog = (text) => {
      state.logs.push(text);
      if (state.logs.length > 80) state.logs.splice(0, state.logs.length - 80);
    };
    const tryDownloadFrom = async (srcKind, file, fileIdx, dest) => {
      const allSources = ['modelscope', 'hf-mirror', 'huggingface'];
      const ordered = [srcKind, ...allSources.filter(s => s !== srcKind)];
      const url = srcKind === 'direct' ? file.url : this.downloadUrlFor(srcKind, state.repo, file.path);
      // Hand fallback source URLs to downloadFile directly so probing/failover happens in one pass
      // instead of waiting for the primary source to exhaust every retry first.
      const fallbackUrls = srcKind === 'direct' ? [] : ordered.slice(1).map(s => this.downloadUrlFor(s, state.repo, file.path));
      state.activeSource = srcKind;
      return downloadFile({
        url, dest, fallbackUrls, expectedSize: file.size || 0, config: this.store.get(),
        signal: state.controller.signal, label: file.path,
        onProgress: (p) => {
          state._fileProg[fileIdx] = { receivedBytes: p.receivedBytes || 0, totalBytes: file.size || p.totalBytes || 0, speedBps: p.speedBps || 0 };
          state.statusMessage = p.statusMessage || '';
          recomputeProgress();
          const now = Date.now();
          if (now - lastProgressEmitAt >= 800) {
            lastProgressEmitAt = now;
            emitUpd();
          }
        }
      });
    };
    const sourceForUrl = (usedUrl, repo, filePath) => {
      if (!usedUrl) return '';
      for (const s of ['modelscope', 'hf-mirror', 'huggingface']) {
        if (this.downloadUrlFor(s, repo, filePath) === usedUrl) return s;
      }
      return '';
    };

    try {
      const concurrency = 2;
      let idx = 0;
      const worker = async () => {
        while (idx < state.files.length) {
          if (state.controller.signal.aborted) return;
          const fileIdx = idx++;
          const file = state.files[fileIdx];
          const dest = path.join(state.targetDir, file.destRel);
          state.currentFile = file.destRel;
          state.statusMessage = '';
          delete state._fileProg[fileIdx];
          emitUpd();
          const primarySrc = state.source;
          const r = await tryDownloadFrom(primarySrc, file, fileIdx, dest);
          if (state.controller.signal.aborted) return;
          let ok = r.ok;
          if (ok && primarySrc !== 'direct') {
            const wonSrc = sourceForUrl(r.usedUrl, state.repo, file.path) || primarySrc;
            state.source = wonSrc;
            if (wonSrc !== primarySrc) pushLog(`主源较慢或不可用，自动择优改用 ${wonSrc} 源完成: ${file.path}（后续文件优先该源）`);
            else if (r.attempts > 1) pushLog(`已通过自动择优线路完成: ${file.path}`);
          }
          if (!ok && !state.direct) {
            pushLog(`主源 ${primarySrc} 下载失败或停滞 (${file.path})，自动切换备用源...`);
            const allSources = ['modelscope', 'hf-mirror', 'huggingface'];
            const fallbackOrder = allSources.filter(s => s !== primarySrc);
            for (const fb of fallbackOrder) {
              if (state.controller.signal.aborted) return;
              pushLog(`尝试备用源 ${fb}: ${file.path}`);
              state.statusMessage = `正在切换备用源 ${fb}...`;
              emitUpd();
              const rr = await tryDownloadFrom(fb, file, fileIdx, dest);
              if (rr.ok) {
                ok = true;
                // Prefer the proven working source for remaining files in this task
                state.source = fb;
                state.statusMessage = '';
                pushLog(`备用源 ${fb} 下载成功，后续文件优先使用该源`);
                break;
              }
              pushLog(`备用源 ${fb} 也未成功: ${(rr.error || '').slice(0, 100)}`);
            }
          }
          if (!ok) {
            if (state.controller.signal.aborted) return;
            state.status = 'error';
            state.error = `文件 ${file.destRel} 下载失败：已尝试所有候选线路。${(r.error || '').slice(0, 160)}`;
            state.finishedAt = new Date().toISOString();
            emitUpd();
            return;
          }
          state.completedFiles += 1;
          state.speedMBs = 0;
          recomputeProgress();
          emitUpd();
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, state.files.length) }, worker));
      if (state.controller.signal.aborted) {
        state.status = 'cancelled';
        state.finishedAt = new Date().toISOString();
        if (state.cleanOnCancel) {
          const c = cleanupTaskFiles(state);
          state.cleanedUp = c;
          state.logs.push(`已清理下载残留：删除 ${c.removed} 个未完成文件`);
        }
        emitUpd();
        return;
      }
      if (state.status === 'error') {
        emitUpd();
        return;
      }
      state.overallPercent = 100;
      state.status = 'done';
      state.finishedAt = new Date().toISOString();

      // Register all downloaded primary models into library
      const cfgNow = this.store.get();
      let models = cfgNow.models.slice();
      const candidates = [];
      const entryMain = findEntryModelFile(state.targetDir);
      if (entryMain) candidates.push(entryMain);
      for (const f of state.files) {
        const full = path.join(state.targetDir, f.destRel);
        if (isPackWeightFile(path.basename(full))) candidates.push(full);
        else if (f.destRel.endsWith('.safetensors') && candidates.length === 0) candidates.push(path.dirname(full));
      }
      for (const c of candidates) {
        const rec = analyzeModelPath(c);
        if (rec.ok && !models.some(m => path.resolve(m.path) === path.resolve(rec.path))) {
          models.push(rec);
          if (!state.resultModel) state.resultModel = rec;
          state.resultModels.push(rec);
        }
      }
      if (state.resultModels.length) {
        const patch = { models };
        if (state.resultModel) patch.activeModelId = state.resultModel.id;
        // Track custom download dir in scanDirs if outside default modelStoreDir
        const scanDirs = cfgNow.scanDirs || [];
        if (state.targetDirCustom && !scanDirs.some(d => path.resolve(d) === path.resolve(state.targetDir)) &&
            !isSubpathOfDir(cfgNow.modelStoreDir, state.targetDir)) {
          patch.scanDirs = [...scanDirs, state.targetDir];
        }
        this.store.update(patch);
      }
      emitUpd();
    } catch (e) {
      state.status = 'error';
      state.error = e.message;
      emitUpd();
    }
  }

  listDownloads() {
    return Array.from(this.downloads.values())
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(s => this.publicDownloadState(s));
  }

  cancelDownload(id, opts = {}) {
    const st = this.downloads.get(id);
    if (!st) return { ok: false, error: '下载任务不存在' };
    if (st.status !== 'running') {
      if (opts.cleanup) {
        st.cleanedUp = cleanupTaskFiles(st);
        this.emit('model-download-update', this.publicDownloadState(st));
      }
      return { ok: true, alreadyFinished: true };
    }
    st.cleanOnCancel = Boolean(opts.cleanup);
    st.status = 'cancelling';
    st.controller.abort();
    this.emit('model-download-update', this.publicDownloadState(st));
    return { ok: true };
  }

  cleanDownloadPartials(id) {
    const st = this.downloads.get(id);
    if (!st) return { ok: false, error: '下载任务不存在' };
    if (st.status === 'running' || st.status === 'cancelling') return { ok: false, error: '任务仍在进行中，请先取消' };
    st.cleanedUp = cleanupTaskFiles(st);
    this.emit('model-download-update', this.publicDownloadState(st));
    return { ok: true, ...st.cleanedUp };
  }

  deleteDownloadRecord({ id, deleteFiles = false } = {}) {
    const st = this.downloads.get(id);
    if (!st) return { ok: false, error: '下载任务记录不存在' };
    if (st.status === 'running' || st.status === 'cancelling') {
      throw new Error('该任务正在下载中，请先点击「取消」后再删除记录');
    }
    let cleaned = { removed: 0, freedBytes: 0 };
    if (deleteFiles) cleaned = cleanupTaskFiles(st);
    this.downloads.delete(id);
    return { ok: true, ...cleaned };
  }
}

function summarizeQuantDirs(files) {
  const map = new Map();
  for (const f of files) {
    if (!f.path.toLowerCase().endsWith('.gguf') || isSidecarName(path.basename(f.path))) continue;
    const parts = f.path.split('/');
    const key = parts.length > 1 ? parts.slice(0, -1).join('/') : '(根目录)';
    const m = path.basename(f.path).match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    if (m && parseInt(m[1], 10) !== 1) continue;
    const quantTag = (f.path.match(/(UD-[A-Za-z0-9_]+|[A-Z]+[0-9]_[A-Za-z0-9_]+|NVFP4|MXFP4)/) || [])[1] || key;
    const groupKey = key + ' | ' + quantTag;
    if (!map.has(groupKey)) map.set(groupKey, { key: groupKey, dir: key, label: `${key} (${quantTag})`, size: 0, files: [], subdirLabel: key === '(根目录)' ? '' : key.replace(/[\\/]/g, '_') });
    const g = map.get(groupKey);
    g.files.push(f.path);
    g.size += f.size || 0;
  }
  const byDir = new Map();
  for (const g of map.values()) {
    const dirKey = g.dir;
    if (!byDir.has(dirKey)) byDir.set(dirKey, []);
    byDir.get(dirKey).push(g);
  }
  const result = [];
  for (const [dirKey, groups] of byDir) {
    const allInDir = files.filter(f => {
      const d = f.path.includes('/') ? f.path.split('/').slice(0, -1).join('/') : '(根目录)';
      return d === dirKey && f.path.toLowerCase().endsWith('.gguf') && !isSidecarName(path.basename(f.path));
    });
    for (const g of groups) {
      const sampleBase = path.basename(g.files[0]);
      const prefix = sampleBase.replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '');
      const related = allInDir.filter(f => path.basename(f.path).startsWith(prefix));
      const size = related.reduce((s, f) => s + (f.size || 0), 0);
      result.push({ ...g, size, files: related.map(f => f.path), groupKey: g.key, kind: 'gguf' });
    }
  }

  // .basalt pack files: each .basalt file is an independent model pack
  for (const f of files) {
    if (!f.path.toLowerCase().endsWith('.basalt') || isSidecarName(path.basename(f.path))) continue;
    const base = path.basename(f.path);
    const labelBase = base.replace(/\.basalt$/i, '');
    result.push({
      key: 'basalt:' + f.path,
      groupKey: 'basalt:' + f.path,
      dir: f.path.includes('/') ? f.path.split('/').slice(0, -1).join('/') : '(根目录)',
      label: `${labelBase} (Basalt 模型包)`,
      size: f.size || 0,
      files: [f.path],
      subdirLabel: labelBase.replace(/[^\w.-]/g, '_'),
      kind: 'basalt'
    });
  }

  // .strata pack files: one group per main pack (excluding MTP/Vision sidecar packs)
  for (const f of files) {
    if (!f.path.toLowerCase().endsWith('.strata') || isSidecarName(path.basename(f.path))) continue;
    const base = path.basename(f.path);
    const labelBase = base.replace(/\.strata$/i, '');
    result.push({
      key: 'strata:' + f.path,
      groupKey: 'strata:' + f.path,
      dir: f.path.includes('/') ? f.path.split('/').slice(0, -1).join('/') : '(根目录)',
      label: `${labelBase} (Strata 原生包)`,
      size: f.size || 0,
      files: [f.path],
      subdirLabel: labelBase.replace(/[^\w.-]/g, '_'),
      kind: 'strata'
    });
  }

  if (result.length === 0) {
    const groupsByDir = new Map();
    for (const f of files) {
      const base = path.basename(f.path).toLowerCase();
      if (f.path.toLowerCase().endsWith('.gguf')) continue;
      if (/\.(safetensors|json|model|txt)$/.test(base) || base.startsWith('tokenizer') || base.startsWith('tiktoken') || base.startsWith('vocab')) {
        const dir = f.path.includes('/') ? f.path.split('/').slice(0, -1).join('/') : '(根目录)';
        if (!groupsByDir.has(dir)) groupsByDir.set(dir, []);
        groupsByDir.get(dir).push(f);
      }
    }
    for (const [dir, list] of groupsByDir) {
      const stCount = list.filter(f => f.path.endsWith('.safetensors')).length;
      if (!stCount) continue;
      const label = dir === '(根目录)' ? `完整模型权重 (Safetensors/NVFP4, ${stCount} 个权重文件)` : `${dir} (${stCount} 个权重文件)`;
      result.push({
        key: 'st:' + dir,
        groupKey: 'st:' + dir,
        dir,
        label,
        size: list.reduce((s, f) => s + (f.size || 0), 0),
        files: list.map(f => f.path),
        subdirLabel: dir === '(根目录)' ? '' : dir.replace(/[\\/]/g, '_'),
        kind: 'safetensors'
      });
    }
  }
  return result;
}

function findEntryModelFile(rootDir) {
  const files = walkFiles(rootDir, 4);
  const basalt = files.find(f => f.toLowerCase().endsWith('.basalt'));
  if (basalt) return basalt;
  const strata = files.find(f => f.toLowerCase().endsWith('.strata') && !isSidecarName(path.basename(f)));
  if (strata) return strata;
  const ggufs = files.filter(f => f.toLowerCase().endsWith('.gguf') && !isSidecarName(path.basename(f)));
  for (const f of ggufs) {
    const m = path.basename(f).match(/-(\d{5})-of-\d{5}\.gguf$/i) || f.match(/-(\d{5})-of-\d{5}\.gguf$/i);
    if (!m || parseInt(m[1], 10) === 1) return f;
  }
  const cfg = files.find(f => path.basename(f) === 'config.json');
  if (cfg) return path.dirname(cfg);
  return '';
}

module.exports = {
  ModelManager, analyzeModelPath, kvOptionsForFamily, CATALOG, CATALOG_BY_ENGINE, isSidecarName,
  detectFamily, summarizeQuantDirs, safeRelPath, normalizeRepoInput
};
