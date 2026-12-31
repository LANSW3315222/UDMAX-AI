'use strict';

const fs = require('fs');
const path = require('path');
const { findBinaryInDir } = require('./common');
const { tokenizeExtraArgs, quoteArg, parseGpuIds } = require('../launchBuilder');

module.exports = {
  id: 'llamacpp',
  name: 'llama.cpp',
  shortName: 'llama.cpp',
  vendor: 'ggml-org',
  color: '#a78bfa',
  tagline: '通用 GGUF 推理引擎 · 支持 CUDA / Vulkan / CPU',
  description: 'ggml-org 官方 llama-server，模型生态最广，支持 GGUF 全量化格式、多 GPU、视觉 mmproj 与 CPU 回退。',
  website: 'https://github.com/ggml-org/llama.cpp',
  repo: 'ggml-org/llama.cpp',
  defaultPort: 8080,
  defaultVariant: 'auto',
  variants: [
    { id: 'auto', label: '自动选择后端', hint: '有 NVIDIA 显卡按驱动选 CUDA 13/12，否则 Vulkan/CPU；RTX 20 系(sm_75)配 CUDA 13.5 会触发 PTX 报错，建议 Vulkan 或 CUDA 12' },
    { id: 'cuda13', label: process.platform === 'win32' ? 'CUDA 13.5 (Win x64)' : 'CUDA 13.x (Linux x64)', hint: '含 cudart 运行时；适用于 sm_80+ 显卡，sm_75 在驱动 CUDA 版本低于构建版本时 PTX 编译失败' },
    { id: 'cuda12', label: process.platform === 'win32' ? 'CUDA 12.4 (Win x64)' : 'CUDA 12.8 (Linux x64)', hint: '含 cudart 运行时，兼容 CUDA 12 驱动，支持 Turing sm_75 (RTX 20 系)' },
    { id: 'vulkan', label: process.platform === 'win32' ? 'Vulkan (Win x64)' : 'Vulkan (Linux x64)', hint: '跨厂商/跨代际 GPU 通用（含 RTX 20 系），体积小巧' },
    { id: 'cpu', label: process.platform === 'win32' ? '纯 CPU (Win x64)' : '纯 CPU (Linux x64)', hint: '无需显卡，适合轻量模型与通用部署' }
  ],
  modelFormats: ['gguf'],
  binaryNames: ['llama-server.exe', 'llama-server'],
  versionArgs: ['--version'],
  healthPaths: ['/health'],
  healthCheck: (code) => code === 200,
  statsPath: '/props',
  supportsUbuntu: true,

  resolveVariant(variant, hw) {
    if (variant && variant !== 'auto') return variant;
    const hasNvidia = Boolean(hw && hw.gpus && hw.gpus.some(g => /NVIDIA/i.test(g.name || '')));
    if (hasNvidia) {
      const cudaStr = String((hw && (hw.driverCudaVersion || hw.cudaVersion)) || '');
      const major = parseInt(cudaStr.split('.')[0], 10);
      if (major >= 13) return 'cuda13';
      return 'cuda12';
    }
    return 'vulkan';
  },

  compatibility(hw, variant) {
    const v = this.resolveVariant(variant, hw);
    if (v === 'cpu') return { level: 'ok', ok: true, label: '纯 CPU 可用', reason: '不占用显卡显存，所有 x64 Windows 均可运行' };
    if (v === 'vulkan') return { level: 'ok', ok: true, label: 'Vulkan 通用', reason: '支持 NVIDIA / AMD / Intel 显卡' };
    const hasNvidia = Boolean(hw && hw.gpus && hw.gpus.some(g => /NVIDIA/i.test(g.name || '')));
    if (!hasNvidia) return { level: 'warn', ok: true, label: '未检测到 NVIDIA 显卡', reason: 'CUDA 变体需要 NVIDIA 显卡，建议选 Vulkan 或 CPU' };
    return { level: 'ok', ok: true, label: v === 'cuda13' ? 'CUDA 13 加速' : 'CUDA 12 加速', reason: '支持 GGUF 格式模型（不支持 .basalt / .strata）' };
  },

  selectAssets(assets, { variant, hw, tag }) {
    const v = this.resolveVariant(variant, hw);
    const t = tag || 'latest';
    const bin = (pat) => assets.find(a => pat.test(a.name));
    let mainAsset = null;
    const files = [];
    if (process.platform !== 'win32') {
      const pack = '(?:tar\\.gz|zip)';
      if (v === 'cuda12' || v === 'cuda13') {
        const major = v === 'cuda13' ? '13' : '12';
        const mainRe = new RegExp(`llama-.+-bin-ubuntu-cuda-${major}(?:\\.\\d+)?-x64\\.${pack}$`, 'i');
        const rtRe = new RegExp(`cudart-llama-.+-bin-ubuntu-cuda-${major}(?:\\.\\d+)?-x64\\.${pack}$`, 'i');
        mainAsset = bin(mainRe);
        const rt = bin(rtRe);
        if (!mainAsset) {
          return { ok: false, error: `版本 ${t} 中未找到官方 Ubuntu CUDA ${major} 预编译包；可改用 cpu/vulkan 变体、源码编译（cmake -DGGML_CUDA=ON）或在「导入本地目录」指定编译产物` };
        }
        files.push(mainAsset);
        if (rt) files.push(rt);
        return { ok: true, files, variantUsed: v };
      }
      if (v === 'vulkan') {
        mainAsset = bin(new RegExp(`llama-.+-bin-ubuntu-vulkan-x64\\.${pack}$`, 'i'));
      } else {
        mainAsset = bin(new RegExp(`llama-.+-bin-ubuntu-x64\\.${pack}$`, 'i'))
          || bin(/llama-.+-bin-(?:ubuntu|linux)-x64\.zip$/i)
          || bin(/ubuntu.*x64.*\.(?:tar\.gz|zip)$/i);
      }
      if (!mainAsset) return { ok: false, error: `版本 ${t} 中未找到 ${v} 对应的 Ubuntu x64 安装包` };
      files.push(mainAsset);
      return { ok: true, files, variantUsed: v };
    }
    if (v === 'cuda13') {
      mainAsset = bin(/llama-.+-bin-win-cuda-13(\.\d+)?-x64\.zip$/);
      const rt = bin(/cudart-llama-bin-win-cuda-13(\.\d+)?-x64\.zip$/);
      if (!mainAsset || !rt) return { ok: false, error: '该版本缺少 Windows CUDA 13 x64 或 cudart 包，可改用 CUDA 12 / Vulkan' };
      files.push(mainAsset, rt);
    } else if (v === 'cuda12') {
      mainAsset = bin(/llama-.+-bin-win-cuda-12(\.\d+)?-x64\.zip$/);
      const rt = bin(/cudart-llama-bin-win-cuda-12(\.\d+)?-x64\.zip$/);
      if (!mainAsset || !rt) return { ok: false, error: '该版本缺少 Windows CUDA 12 x64 或 cudart 包' };
      files.push(mainAsset, rt);
    } else if (v === 'vulkan') {
      mainAsset = bin(/llama-.+-bin-win-vulkan-x64\.zip$/);
      if (mainAsset) files.push(mainAsset);
    } else {
      mainAsset = bin(/llama-.+-bin-win-cpu-x64\.zip$/);
      if (mainAsset) files.push(mainAsset);
    }
    if (!mainAsset) return { ok: false, error: `版本 ${t} 中未找到 ${v} 对应的 Windows 安装包` };
    return { ok: true, files, variantUsed: v };
  },

  findExe(rootDir) {
    return findBinaryInDir(rootDir, this.binaryNames);
  },

  buildCommand({ exePath, model, launch = {}, hw, ecfg = null, allowMissing = false }) {
    const warnings = [];
    if (!exePath || !fs.existsSync(exePath)) {
      if (!allowMissing) throw new Error('未找到 llama-server.exe，请先在「引擎管理」部署或导入 llama.cpp。');
      exePath = exePath || (process.platform === 'win32' ? 'C:\\path\\to\\llama-server.exe' : '/path/to/llama-server');
      warnings.push('尚未安装 llama.cpp 引擎，以下为预估命令。');
    }
    if (!model || !model.path) {
      if (!allowMissing) throw new Error('请先选择 GGUF 模型文件。');
      model = { path: process.platform === 'win32' ? 'D:\\models\\model.gguf' : '/path/to/models/model.gguf', name: 'model', format: 'gguf' };
      warnings.push('尚未选择模型文件，以下为预估命令。');
    } else if (model.format && model.format !== 'gguf') {
      throw new Error(`llama.cpp 仅支持 GGUF 格式模型，当前模型为 ${model.format} 格式。`);
    }

    const host = launch.host || '127.0.0.1';
    const port = Number(launch.port) || 8080;
    const args = ['-m', model.path, '--host', host, '--port', String(port)];

    const gl = launch.gpuLayers === undefined || launch.gpuLayers === '' ? '99' : String(launch.gpuLayers);
    args.push('-ngl', gl);
    const ctx = String(launch.ctx || '').trim().toLowerCase().replace(/\s+/g, '');
    if (ctx && ctx !== 'auto' && ctx !== '0') {
      const m = ctx.match(/^(\d+(?:\.\d+)?)([km])$/);
      const tokens = m ? Math.round(Number(m[1]) * (m[2] === 'k' ? 1024 : 1048576)) : Number(ctx);
      if (Number.isFinite(tokens) && tokens >= 512 && tokens <= 10485760) args.push('-c', String(tokens));
      else warnings.push(`上下文 ${ctx} 无效，已忽略 -c 参数（支持如 131072、128k、256k、1m）。`);
    }

    const fa = String(launch.flashAttn || 'auto');
    if (['on', 'off', 'auto'].includes(fa)) args.push('-fa', fa);
    if (launch.kvK) args.push('-ctk', String(launch.kvK));
    if (launch.kvV) args.push('-ctv', String(launch.kvV));

    const env = {};
    const gpuIds = parseGpuIds(launch.gpuIds);
    const effVar = this.resolveVariant((launch.variant && launch.variant !== 'auto' ? launch.variant : (ecfg && ecfg.variant)) || 'auto', hw);
    if (gpuIds.length) {
      // CUDA reads CUDA_VISIBLE_DEVICES while Vulkan ignores it and reads GGML_VK_VISIBLE_DEVICES.
      // Setting both is safe and keeps selection correct even before hw info is available for preview.
      env.CUDA_VISIBLE_DEVICES = gpuIds.join(',');
      env.GGML_VK_VISIBLE_DEVICES = gpuIds.join(',');
      if (String(gl) !== '0') args.push('-mg', '0');
    } else if (effVar === 'vulkan') {
      const vkIds = parseGpuIds(launch.device !== undefined && launch.device !== null ? String(launch.device) : '');
      if (vkIds.length) env.GGML_VK_VISIBLE_DEVICES = vkIds.join(',');
      if (vkIds.length && String(gl) !== '0') args.push('-mg', '0');
    } else {
      const allGpus = (hw && hw.gpus) || [];
      if (effVar.startsWith('cuda') && String(gl) !== '0' && allGpus.some(g => parseFloat(g.computeCap || (g.smCode || '').replace('sm_', '') / 10 || 0) < 8)) {
        const ccOf = (g) => { const v = parseFloat(g.computeCap); return Number.isFinite(v) ? v : (parseFloat(String(g.smCode || '').replace('sm_', '')) / 10 || 0); };
        const compatible = allGpus.filter(g => ccOf(g) >= 8.0);
        if (compatible.length && compatible.length < allGpus.length) {
          const byFree = (a, b) => (Number(b.vramFreeMiB) || 0) - (Number(a.vramFreeMiB) || 0);
          const pool = effVar === 'cuda13' ? compatible.filter(g => ccOf(g) >= 8.0) : compatible;
          const target = (pool.length ? pool : compatible).slice().sort(byFree)[0];
          env.CUDA_VISIBLE_DEVICES = String(target.index);
          args.push('-mg', '0');
          warnings.push(`检测到混合架构显卡（含 ${allGpus.filter(g => ccOf(g) < 8).map(g => g.smCode || g.name).join('/')}），${effVar} 构建自动隔离到兼容显卡 GPU ${target.index}（${target.name || 'NVIDIA'}）以避免 PTX 工具链崩溃；如需多卡请在硬件选择中手动指定。`);
        }
      }
      if (!env.CUDA_VISIBLE_DEVICES && launch.device !== undefined && launch.device !== null && String(launch.device).trim() !== '') {
        args.push('-mg', String(launch.device).trim());
      }
    }
    if (Number(launch.threads) > 0) args.push('-t', String(Number(launch.threads)));
    if (launch.ubatchSize !== undefined && launch.ubatchSize !== null && String(launch.ubatchSize).trim() !== '') {
      const ub = Number(launch.ubatchSize);
      if (Number.isInteger(ub) && ub >= 16 && ub <= 65536) args.push('-ub', String(ub));
      else warnings.push(`ubatch-size ${launch.ubatchSize} 无效（需 16~65536 整数），已忽略并使用引擎默认。`);
    }
    if (launch.batchSize !== undefined && launch.batchSize !== null && String(launch.batchSize).trim() !== '') {
      const b = Number(launch.batchSize);
      if (Number.isInteger(b) && b >= 16 && b <= 262144) args.push('-b', String(b));
      else warnings.push(`batch-size ${launch.batchSize} 无效（需 16~262144 整数），已忽略并使用引擎默认。`);
    }
    if (Number(launch.parallel) > 0) args.push('-np', String(Number(launch.parallel)));
    if (launch.vision !== 'off' && launch.mmprojPath) {
      if (fs.existsSync(launch.mmprojPath)) {
        args.push('--mmproj', launch.mmprojPath);
        if (launch.mmprojOffload === false) args.push('--no-mmproj-offload');
      } else {
        warnings.push(`视觉投影 mmproj 文件不存在，已忽略该文件并以纯文本模式启动：${launch.mmprojPath}`);
      }
    }
    const alias = model.name || path.basename(model.path).replace(/\.gguf$/i, '');
    if (alias) args.push('-a', alias);
    if (launch.apiKey) args.push('--api-key', String(launch.apiKey));
    if (launch.temperature !== '' && launch.temperature != null) args.push('--temp', String(launch.temperature));
    if (launch.topP !== '' && launch.topP != null) args.push('--top-p', String(launch.topP));
    if (launch.topK !== '' && launch.topK != null) args.push('--top-k', String(launch.topK));
    if (launch.jinja === 'omit') { /* legacy build without jinja flags */ }
    else if (launch.jinja === false) args.push('--no-jinja');
    else args.push('--jinja');
    if (launch.metrics !== false) args.push('--metrics');
    if (launch.extraArgs) args.push(...tokenizeExtraArgs(launch.extraArgs));

    if (host !== '127.0.0.1' && host !== 'localhost' && !launch.apiKey) {
      warnings.push('监听非本机地址且未设置 API Key，存在未授权访问风险。');
    }

    const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const commandPreview = `${quoteArg(exePath)} ${args.map(quoteArg).join(' ')}`;
    return { exe: exePath, args, commandPreview, cwd: path.dirname(model.path), env, warnings, baseUrl: `http://${urlHost}:${port}` };
  },

  doctorArgs({ exePath }) {
    return { args: ['--version'], timeout: 15000, cwd: path.dirname(exePath) };
  },
  stopArgs: null
};
