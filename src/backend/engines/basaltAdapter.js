'use strict';

const fs = require('fs');
const path = require('path');
const { findBinaryInDir } = require('./common');
const { tokenizeExtraArgs, quoteArg, parseGpuIds } = require('../launchBuilder');

const VARIANT_REPOS = {
  'win-x64': 'jesdga95/basalt',
  'win-x64-ada': 'KurrynDev13/Basalt-Ada',
  'win-x64-ampere': 'dunkman/Basalt-Ampere',
  'win-x64-3060': 'xiaohei939/Basalt-3060'
};

function gpuComputeCap(g) {
  if (!g || typeof g !== 'object') return 0;
  const raw = g.computeCap !== undefined && g.computeCap !== null && g.computeCap !== ''
    ? g.computeCap
    : g.computeCapability;
  if (raw !== undefined && raw !== null && raw !== '') {
    const n = parseFloat(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const m = String(g.smCode || '').match(/sm_(\d+)/i);
  if (m) {
    const v = Number(m[1]);
    return Math.floor(v / 10) + (v % 10) / 10;
  }
  const name = String(g.name || '');
  if (/RTX\s*50\d{2}/i.test(name)) return 12.0;
  if (/RTX\s*40\d{2}/i.test(name)) return 8.9;
  if (/RTX\s*30\d{2}/i.test(name)) return 8.6;
  return 0;
}

function recommendedVariantForHw(hw) {
  const gpus = (hw && hw.gpus) || [];
  const ccs = gpus.map(gpuComputeCap).filter(n => n > 0);
  if (!ccs.length) return 'win-x64';
  if (ccs.some(cc => cc >= 12)) return 'win-x64';
  if (ccs.some(cc => cc >= 8.9 && cc < 9)) return 'win-x64-ada';
  if (ccs.some(cc => cc >= 8 && cc < 8.9)) return 'win-x64-ampere';
  if (ccs.every(cc => cc >= 7.5 && cc < 8.0)) return 'local-sm75';
  return 'win-x64-ampere';
}

function findBundleRoot(exePath) {
  let dir = path.dirname(exePath);
  for (let i = 0; i < 4; i++) {
    if (
      fs.existsSync(path.join(dir, 'pyproject.toml')) ||
      fs.existsSync(path.join(dir, 'requirements.txt')) ||
      fs.existsSync(path.join(dir, 'serve'))
    ) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.dirname(path.dirname(exePath));
}

module.exports = {
  id: 'basalt',
  name: 'Basalt',
  shortName: 'Basalt',
  vendor: 'jesdga95',
  color: '#fb923c',
  tagline: 'NVFP4 / INT8 推理引擎（支持 RTX 20 本地版 / 30 / 40 / 50 系）',
  description: '支持 .basalt 模型包。RTX 50 系用官方 Blackwell 版；RTX 40 系可选 Basalt-Ada；RTX 30 系选 Ampere 变体；RTX 20 系 (sm_75) 选 Turing 本地编译版（导入本地编译的 bin/basalt），实测 2080S INT8 + spec=4 可达 78~81 t/s 并支持图像多模态。',
  website: 'https://github.com/jesdga95/basalt',
  repo: 'jesdga95/basalt',
  variantRepos: VARIANT_REPOS,
  defaultPort: 8080,
  defaultVariant: 'auto',
  variants: [
    { id: 'auto', label: '自动匹配显卡 (推荐)', hint: '按本机显卡架构自动选择官方 Blackwell / Ada sm_89 / Ampere 分支' },
    { id: 'local-sm75', label: 'Turing 本地版 (20系 sm_75)', hint: '本地源码编译的 sm_75 引擎（RTX 20 系 / Tesla T4）：请在「引擎管理」用「导入本地引擎」选择编译产出的 bin/basalt，无需也不能在线下载预编译包' },
    { id: 'win-x64-ampere', label: 'Ampere 通用 (30/40系)', hint: 'dunkman/Basalt-Ampere（v0.11 新版）：支持 sm_86 RTX 30 系并兼容 RTX 40 系，需 cuBLAS 13 DLL' },
    { id: 'win-x64-3060', label: '3060 整合包 (自带cuBLAS)', hint: 'xiaohei939/Basalt-3060（社区整合包）：sm_86 预编译整合包，内置 cuBLAS 13 DLL 与别名补丁，适合 RTX 30 系' },
    { id: 'win-x64-ada', label: 'Ada 原生 sm_89 (40系)', hint: 'KurrynDev13/Basalt-Ada：RTX 40 系专用 sm_89 原生内核（W4A4 INT8 prefill 等），需 cuBLAS 13 DLL' },
    { id: 'win-x64', label: '官方 Blackwell (50系)', hint: 'jesdga95/basalt 官方原版：仅支持 sm_120（RTX 50 系）显卡' }
  ],
  modelFormats: ['basalt'],
  binaryNames: ['basalt.exe', 'basalt'],
  versionArgs: ['--version'],
  healthPaths: ['/health'],
  healthCheck: (code, json) => code === 200 && (!json || json.loaded !== false),
  statsPath: null,
  supportsUbuntu: true,

  resolveVariant(variant, hw) {
    if (variant && variant !== 'auto') return variant;
    return recommendedVariantForHw(hw);
  },

  repoForVariant(variant, hw) {
    const eff = this.resolveVariant(variant, hw);
    if (eff === 'local-sm75') return null; // 本地源码编译变体：不提供 GitHub release 在线下载
    return VARIANT_REPOS[eff] || VARIANT_REPOS['win-x64'];
  },

  recommendedVariantForHw,

  compatibility(hw, variant) {
    const eff = this.resolveVariant(variant || 'auto', hw);
    const gpus = (hw && hw.gpus) || [];
    const ccs = gpus.map(g => ({ g, cc: gpuComputeCap(g) })).filter(x => x.cc > 0);
    const suggested = recommendedVariantForHw(hw);
    const labels = {
      'win-x64': '官方 Blackwell (sm_120)',
      'win-x64-ada': 'Ada 原生 (sm_89 / RTX 40 系)',
      'win-x64-ampere': 'Ampere 通用 (sm_86 / RTX 30 系)',
      'win-x64-3060': '3060 整合包 (sm_86 / RTX 30 系)',
      'local-sm75': 'Turing 本地编译版 (sm_75 / RTX 20 系 / T4)'
    };

    if (!ccs.length) {
      return {
        level: 'warn', ok: true, label: '未检测到 NVIDIA 显卡信息',
        reason: `当前 Basalt 变体为 ${labels[eff] || eff}。请确认目标显卡架构匹配后再启动推理。`,
        suggestedVariant: suggested
      };
    }

    let ok = false;
    if (eff === 'local-sm75') ok = ccs.some(x => x.cc >= 7.5 && x.cc < 8.0);
    else if (eff === 'win-x64') ok = ccs.some(x => x.cc >= 12);
    else if (eff === 'win-x64-ada') ok = ccs.some(x => x.cc >= 8.9 && x.cc < 9.0);
    else ok = ccs.some(x => x.cc >= 8.0 && x.cc < 9.0);

    const gpuNames = ccs.map(x => `${x.g.name} (sm_${Math.round(x.cc * 10)})`).join('、');
    if (!ok) {
      return {
        level: 'bad', ok: false,
        label: `当前 Basalt 变体与显卡不匹配`,
        reason: `所选变体「${labels[eff]}」与检测到的显卡（${gpuNames}）架构不符。RTX 20 系请切换为「Turing 本地版 (20系 sm_75)」并使用本地编译的 bin/basalt；30/40/50 系可点击右侧按钮切换推荐变体。`,
        suggestedVariant: suggested
      };
    }

    const extra = eff === 'local-sm75'
      ? '本地编译版请确认已导入编译出的 bin/basalt（源码目录内需有 .venv 与 serve/，bin 旁建议放置 libcublas.so.13 / libcublasLt.so.13）。20 系实测推荐参数：kv=int8、spec=4、显存预留留空（引擎默认 0），128K~256K 长上下文可加 kv-resident。'
      : eff === 'win-x64-3060'
      ? '该整合包已内置 cuBLAS 13 DLL，首次使用前请在引擎管理页点击「初始化 Python 环境」。'
      : '首次使用前请在引擎管理页点击「初始化 Python 环境」，并确认已放置 cuBLAS 13 DLL（可一键下载）。';
    return {
      level: 'ok', ok: true,
      label: `显卡架构匹配 · ${labels[eff]}`,
      reason: `检测到兼容显卡：${gpuNames}。${extra}`,
      suggestedVariant: suggested
    };
  },

  selectAssets(assets, { tag, variant } = {}) {
    const checksumAsset = assets.find(a => /SHA256SUMS/i.test(a.name)) || null;
    if (process.platform !== 'win32') {
      const linuxPkg = assets.find(a => /linux-x64\.tar\.gz$/i.test(a.name) && !/sm80/i.test(a.name)) ||
        assets.find(a => /linux.*x86_64.*\.(tar\.gz|zip)$/i.test(a.name) && !/arm64|sm80/i.test(a.name)) ||
        assets.find(a => /linux-x64.*\.tar\.gz$/i.test(a.name) && !/arm64/i.test(a.name));
      if (!linuxPkg) return { ok: false, error: `版本 ${tag} 中未找到 Linux x64 tar.gz 安装包` };
      return { ok: true, files: [linuxPkg], variantUsed: variant || 'auto', ...(checksumAsset ? { checksumAsset } : {}) };
    }
    const zip = assets.find(a => /windows-x64.*\.zip$/i.test(a.name)) ||
      assets.find(a => a.name.includes('windows') && a.name.endsWith('.zip'));
    if (!zip) return { ok: false, error: `版本 ${tag} 中未找到 Windows x64 zip 安装包` };
    return { ok: true, files: [zip], variantUsed: variant || 'win-x64', ...(checksumAsset ? { checksumAsset } : {}) };
  },

  findExe(rootDir) {
    return findBinaryInDir(rootDir, this.binaryNames);
  },

  buildCommand({ exePath, model, launch = {}, allowMissing = false, runtimeDir }) {
    const warnings = [];
    const isWinPlat = process.platform === 'win32';
    if (!exePath || !fs.existsSync(exePath)) {
      if (!allowMissing) throw new Error(isWinPlat
        ? '未找到 basalt.exe，请先在「引擎管理」部署或导入 Basalt。'
        : '未找到 Basalt 可执行文件（bin/basalt）。local-sm75 变体请在「引擎管理 → 导入本地引擎 → 导入可执行文件」选择本地编译好的 bin/basalt。');
      exePath = exePath || (isWinPlat ? 'C:\\path\\to\\basalt.exe' : '/path/to/basalt-turing/bin/basalt');
      warnings.push('尚未安装 Basalt 引擎，以下为预估命令。');
    }
    if (!model || !model.path) {
      if (!allowMissing) throw new Error('请选择 .basalt 模型文件。');
      model = { path: 'D:\\models\\model.basalt', name: 'model', format: 'basalt' };
      warnings.push('尚未选择模型文件，以下为预估命令。');
    } else if (model.format && model.format !== 'basalt') {
      throw new Error(`Basalt 引擎仅支持 .basalt 格式模型包，当前模型为 ${model.format}。请切换引擎或选择 .basalt 模型。`);
    }

    const host = launch.host || '127.0.0.1';
    const port = Number(launch.port) || 8080;
    const modelEntry = {
      model: model.path,
      alias: model.name || path.basename(model.path).replace(/\.basalt$/i, '')
    };
    if (launch.kv) modelEntry.kv = String(launch.kv);
    if (Number(launch.maxContext) > 0) modelEntry['max-context'] = Number(launch.maxContext);
    if (Number(launch.maxRunning) > 0) modelEntry['max-running'] = Number(launch.maxRunning);
    const selGpuIds = parseGpuIds(launch.gpuIds);
    if (selGpuIds.length === 1) modelEntry.gpu = selGpuIds[0];
    else if (selGpuIds.length > 1) modelEntry.gpu = selGpuIds.join(',');
    else if (launch.gpu !== undefined && launch.gpu !== null && String(launch.gpu).trim() !== '') {
      const g = String(launch.gpu).trim();
      modelEntry.gpu = /^\d+$/.test(g) ? Number(g) : g;
    }
    const effectiveGpuCount = (selGpuIds.length ? selGpuIds : String(modelEntry.gpu || '0').split(',')).length;
    if (launch.gpuMode) modelEntry['gpu-mode'] = String(launch.gpuMode);
    else if (effectiveGpuCount > 1) {
      modelEntry['gpu-mode'] = 'split';
      warnings.push('已选择多张显卡且未指定 gpu-mode，自动采用 split（层切分）多卡模式。');
    }
    if (launch.vramReserveMib !== '' && launch.vramReserveMib != null && Number(launch.vramReserveMib) > 0) {
      modelEntry['vram-reserve-mib'] = Number(launch.vramReserveMib);
    }
    if (launch.spec !== undefined && launch.spec !== null && String(launch.spec) !== '') modelEntry.spec = String(launch.spec);
    if (launch.kvResident !== undefined && launch.kvResident !== null && String(launch.kvResident).trim() !== '' && Number(launch.kvResident) > 0) {
      modelEntry['kv-resident'] = Number(launch.kvResident);
    }
    if (launch.residentExperts === false) modelEntry['resident-experts'] = false;
    if (launch.pleIo) modelEntry['ple-io'] = String(launch.pleIo);

    const serverSection = { host, port };
    const cfgJson = { version: 2, models: [modelEntry], server: serverSection };

    const outDir = runtimeDir || path.join(path.dirname(exePath), '..', '..', 'run-configs');
    fs.mkdirSync(outDir, { recursive: true });
    const configFile = path.join(outDir, `basalt-${port}.json`);
    fs.writeFileSync(configFile, JSON.stringify(cfgJson, null, 2), 'utf8');

    const args = ['serve', '--config', configFile];
    if (launch.vision && launch.vision !== 'auto') args.push('--vision', String(launch.vision));
    if (launch.apiKey) args.push('--api-key', String(launch.apiKey));
    if (launch.temperature !== '' && launch.temperature != null) args.push('--temperature', String(launch.temperature));
    if (launch.topP !== '' && launch.topP != null) args.push('--top-p', String(launch.topP));
    if (launch.extraArgs) args.push(...tokenizeExtraArgs(launch.extraArgs));

    const cwd = findBundleRoot(exePath);
    const isWin = process.platform === 'win32';
    const venvPy = isWin
      ? path.join(cwd, '.venv', 'Scripts', 'python.exe')
      : path.join(cwd, '.venv', 'bin', 'python');
    if (!fs.existsSync(venvPy)) {
      warnings.push(`未检测到 Basalt 的 .venv Python 环境（${venvPy}）。部署时会自动初始化，也可在引擎管理中点击「初始化 Python 环境」。`);
    }
    const binDir = path.dirname(exePath);
    const env = {};
    if (isWin) {
      if (!fs.existsSync(path.join(binDir, 'cublas64_13.dll'))) {
        warnings.push('未在 basalt.exe 旁找到 cublas64_13.dll，可在「引擎管理」点击「一键下载 cuBLAS 13」（3060 整合包已自带该 DLL）。');
      }
    } else {
      const hasLocalCublas = fs.existsSync(path.join(binDir, 'libcublas.so.13')) || fs.existsSync(path.join(binDir, 'libcublas.so'));
      const cudaLibDirs = [
        path.join(cwd, '.toolkit', 'cuda', 'lib64'),
        path.join(cwd, '.toolkit', 'rootfs', 'usr', 'local', 'cuda-13.0', 'lib64'),
        '/usr/local/cuda/lib64',
        '/opt/cuda/lib64',
        '/usr/lib/x86_64-linux-gnu'
      ].filter(d => fs.existsSync(path.join(d, 'libcublas.so.13')));
      env.LD_LIBRARY_PATH = [binDir, ...cudaLibDirs, process.env.LD_LIBRARY_PATH || ''].filter(Boolean).join(':');
      if (!hasLocalCublas && !cudaLibDirs.length) {
        warnings.push('未在 bin 目录或系统 CUDA 目录找到 libcublas.so.13，可在「引擎管理」点击「一键下载 cuBLAS 13」自动放置。');
      }
    }
    if (host !== '127.0.0.1' && host !== 'localhost' && !launch.apiKey) {
      warnings.push('监听非本机地址且未设置 API Key，存在安全风险。');
    }

    const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const commandPreview = `${quoteArg(exePath)} ${args.map(quoteArg).join(' ')}`;
    return {
      exe: exePath, args, commandPreview, cwd, env, warnings, configFile,
      baseUrl: `http://${urlHost}:${port}`
    };
  },

  doctorArgs({ exePath }) {
    return { args: ['--gpu-plan'], timeout: 30000, cwd: findBundleRoot(exePath), okWithNonZero: false };
  },
  stopArgs: null
};
