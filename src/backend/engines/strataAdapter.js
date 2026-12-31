'use strict';

const fs = require('fs');
const path = require('path');
const { findBinaryInDir } = require('./common');
const { tokenizeExtraArgs, quoteArg, parseGpuIds } = require('../launchBuilder');
const crypto = require('crypto');
const { getCachedStrataRoute, STRATA_KV_MODES, resolveCatalogModelSize, extractQuantSize, strataLaunchDir, strataContextLabel } = require('../strataEngines');

module.exports = {
  id: 'strata',
  name: 'Strata',
  shortName: 'Strata',
  vendor: 'Niko1221',
  color: '#34d399',
  tagline: '多后端本地推理引擎 · RTX / AMD / Intel 全覆盖',
  description: 'Strata 终端控制包（strata.cmd），支持 .strata 包与 GGUF 模型，兼容 NVIDIA RTX 20/30/40/50、AMD RDNA 与 Intel Arc。',
  website: 'https://github.com/Niko1221/Strata',
  repo: 'Niko1221/Strata',
  defaultPort: 8080,
  defaultVariant: 'control',
  variants: [
    { id: 'control', label: 'Terminal 控制包 (推荐)', hint: 'strata.cmd 一键启动器，首次运行按模型自动拉取匹配后端' }
  ],
  modelFormats: ['strata', 'gguf'],
  binaryNames: ['strata.cmd', 'strata.exe', 'strata.ps1', 'strata'],
  versionArgs: ['--version'],
  healthPaths: ['/health'],
  healthCheck: (code, json) => code === 200,
  statsPath: '/v1/telemetry',
  supportsUbuntu: true,
  detachedLaunch: true,

  resolveVariant(variant) { return 'control'; },

  compatibility(hw) {
    return { level: 'ok', ok: true, label: '广泛 GPU 支持', reason: '支持 .strata 与 .gguf 模型；覆盖 NVIDIA / AMD / Intel 显卡' };
  },

  selectAssets(assets, { tag }) {
    // Strata release tag (e.g. v0.2.42) differs from bundle version (0.1.94); never interpolate tag into filename.
    if (process.platform !== 'win32') {
      const linuxPkg = assets.find(a => /^strata-control-[\d.]+-(?:linux|ubuntu)-x86_64\.(zip|tar\.gz)$/.test(a.name));
      if (!linuxPkg) return { ok: false, error: `版本 ${tag} 中未找到 linux-x86_64 控制包，请查看 Release 或手动安装 Strata 后导入` };
      const sums = assets.find(a => a.name === 'SHA256SUMS.txt');
      return { ok: true, files: [linuxPkg], checksumAsset: sums || null, variantUsed: 'control' };
    }
    const winZip = assets.find(a => /^strata-control-[\d.]+-windows-x86_64\.zip$/.test(a.name));
    if (!winZip) return { ok: false, error: `版本 ${tag} 中未找到 strata-control-windows-x86_64.zip 控制包` };
    const sums = assets.find(a => a.name === 'SHA256SUMS.txt');
    return { ok: true, files: [winZip], checksumAsset: sums || null, variantUsed: 'control' };
  },

  findExe(rootDir) {
    const binCmd = path.join(rootDir, 'bin', process.platform === 'win32' ? 'strata.cmd' : 'strata');
    if (fs.existsSync(binCmd)) return binCmd;
    return findBinaryInDir(rootDir, this.binaryNames);
  },

  buildCommand({ exePath, model, launch = {}, serverCfg = {}, hw = null, strataRoute = null, allowMissing = false }) {
    const warnings = [];
    if (!exePath || !fs.existsSync(exePath)) {
      if (!allowMissing) throw new Error('未找到 strata.cmd，请先在「引擎管理」部署或导入 Strata。');
      exePath = exePath || (process.platform === 'win32' ? 'C:\\path\\to\\strata.cmd' : '/path/to/strata');
      warnings.push('尚未安装 Strata 引擎，以下为预估命令。');
    }
    if (!model || !model.path) {
      if (!allowMissing) throw new Error('请先选择模型（.strata 或 .gguf）。');
      model = { path: process.platform === 'win32' ? 'D:\\models\\model.strata' : '/path/to/models/model.strata', name: 'model' };
      warnings.push('尚未选择模型文件，以下为预估命令。');
    } else if (model.format && !['gguf', 'strata'].includes(model.format)) {
      throw new Error(`Strata 支持 .strata 或 .gguf 模型，不支持当前模型格式 ${model.format}。`);
    }

    const route = strataRoute || getCachedStrataRoute(model, launch);
    const sizeCheck = resolveCatalogModelSize(route.family, route.modelSize, route.quantSize);
    let effectiveModelSize = sizeCheck.modelSize || route.modelSize || '';
    let packTierForced = '';
    const isStrataPack = model.format === 'strata' || String(model.path || '').toLowerCase().endsWith('.strata');
    if (isStrataPack) {
      // A native .strata pack is self-contained: passing a mismatched GGUF preset (e.g. UD-IQ4_XS or IQ3_S mapped
      // to UD-IQ4_XS) makes Strata look for GGUF shards on disk instead of reading the .strata pack itself.
      const packTier = extractQuantSize(model.path || model.name || '') || sizeCheck.modelSize;
      if (packTier && packTier !== effectiveModelSize) packTierForced = packTier;
      if (packTier) effectiveModelSize = packTier;
    }
    const host = launch.host || '127.0.0.1';
    const port = Number(launch.port) || 8080;
    const label = String(model.name || 'UDMAX-Model').replace(/[\r\n]/g, ' ').slice(0, 120) || 'UDMAX-Model';
    const args = ['launch', '--model-path', model.path, '--custom-label', label];
    if (route.family) args.push('--family', route.family);
    if (effectiveModelSize) args.push('--model', effectiveModelSize);
    args.push('--yes', '--no-tui', '--port', String(port));
    // Strata 的 --listen 仅用于绑定具体网卡 IP（access=address），传 127.0.0.1 会被 listen_problem 拒绝；
    // 本机回环访问必须用 --access local（服务端绑定 127.0.0.1）。
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
      args.push('--access', 'local');
    } else if (host === '0.0.0.0' || host === '::') {
      args.push('--access', 'lan');
    } else {
      args.push('--access', 'address', '--listen', host);
    }
    if (launch.restartExisting !== false) args.push('--restart');

    const ctx = String(launch.context || '').trim();
    let ctxLabel = '';
    if (ctx && ctx !== 'auto') {
      if (/^\d+(?:\.\d+)?[km]$/i.test(ctx) || /^\d{3,8}$/.test(ctx)) { args.push('--context', ctx); ctxLabel = strataContextLabel(ctx); }
      else { args.push('--context', '32k'); ctxLabel = '32k'; warnings.push(`上下文 ${ctx} 格式无效，已使用安全的 32k。`); }
    }
    // Strata 以 <model>-<ctx> 命名 launch 文件；若该文件已属于其他模型（含官方预设），必须避让，否则 exit 6。
    if (ctxLabel) {
      try {
        const slugClean = s => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
        const baseSlug = slugClean(`${effectiveModelSize || 'model'}-${ctxLabel}`);
        const candFile = path.join(strataLaunchDir(), baseSlug + '.json');
        if (fs.existsSync(candFile)) {
          const prev = JSON.parse(fs.readFileSync(candFile, 'utf8'));
          const sameCustom = Boolean(prev && prev.custom && prev.custom_source) &&
            path.resolve(String(prev.custom_source)) === path.resolve(String(model.path));
          if (!sameCustom) {
            const h = crypto.createHash('sha1').update(String(model.path)).digest('hex').slice(0, 8);
            const presetName = slugClean(`udm-${route.family || 'model'}-${h}-${ctxLabel}`);
            args.push('--save-preset', presetName);
            warnings.push(`Strata 默认配置名 ${baseSlug} 已被其他模型占用，已自动改用独立预设名 ${presetName} 避免冲突。`);
          }
        }
      } catch (_) {}
    }
    const kv = String(launch.kv || '').trim();
    const inklingKv = ['fp16', 'fp8', 'k8v8', 'k8v4'];
    if (route.family === 'inkling-2-mini') {
      if (kv && kv !== 'auto' && inklingKv.includes(kv)) args.push('--kv', kv);
      else if (kv && kv !== 'auto') {
        args.push('--kv', 'fp8');
        warnings.push(`Inkling-2-Mini 不支持 KV=${kv}（仅支持 fp16/fp8/k8v4/k8v8），已自动改用 fp8。`);
      }
    } else if (kv && kv !== 'auto' && STRATA_KV_MODES.includes(kv)) args.push('--kv', kv);

    if (launch.vision && ['on', 'off', 'gpu', 'cpu'].includes(launch.vision)) {
      args.push('--vision', String(launch.vision));
      if (launch.vision !== 'off' && model.format !== 'strata' && !/\.strata$/i.test(String(model.path || ''))) {
        const { findModelVisionPath } = require('../modelIntegrity');
        if (!findModelVisionPath(model)) {
          warnings.push('视觉已开启（--vision ' + launch.vision + '），但当前 GGUF 模型同目录及上级目录未找到 mmproj 投影文件：实测 Strata 会在不加载视觉编码器的情况下启动，导致带图请求报 HTTP 400（可用一键检查自动关闭视觉，或改用同目录带 mmproj 的模型）。');
        }
      }
    }
    if (launch.tune && ['skip', 'quick', 'thorough'].includes(launch.tune)) args.push('--tune', String(launch.tune));
    if (launch.mtp && ['on', 'off'].includes(launch.mtp)) {
      args.push('--mtp', String(launch.mtp));
    } else if (route.family === 'qwen') {
      args.push('--mtp', 'off');
      warnings.push('Qwen 系列默认关闭 MTP 草稿层下载 (--mtp off)，避免额外下载约 5GB 草稿文件；需要时可在参数中改为 on。');
    }
    // Only pass --drafting when the user explicitly selects a mode; keeping auto preserves Strata's
    // suffix-draft acceleration (measured ~3% faster than forcing drafting off on 8GB sm_75).
    if (launch.drafting && ['mtp', 'dflash2', 'dfly', 'off'].includes(launch.drafting)) {
      args.push('--drafting', String(launch.drafting));
    }
    if (launch.splitEngine && ['on', 'off'].includes(launch.splitEngine)) args.push('--split-engine', String(launch.splitEngine));
    if (launch.backend && ['nvidia', 'amd', 'intel'].includes(launch.backend)) args.push('--backend', String(launch.backend));
    if (route.family === 'qwen4-35b-a3b' && launch.ple && ['q4', 'q8', 'default', 'bf16'].includes(launch.ple)) {
      args.push('--ple', String(launch.ple));
    }
    if (['qwen4-35b-a3b', 'glimmer', 'nemochonk'].includes(route.family) && launch.effort && ['off', 'low', 'high', 'xhigh'].includes(launch.effort)) {
      args.push('--effort', String(launch.effort));
    }
    if (launch.enginePath && String(launch.enginePath).trim()) {
      if (route.family === 'hy4-flash') args.push('--engine-path', String(launch.enginePath).trim());
      else warnings.push('--engine-path 仅适用于 hy4-flash 本地编译引擎，当前模型族已忽略该参数。');
    }

    if (launch.parallel !== undefined && launch.parallel !== null && String(launch.parallel).trim() !== '' && Number(launch.parallel) !== 0) {
      const rawP = String(launch.parallel).trim().replace(/^0+(?=\d)/, '');
      const pn = Math.min(16, Math.max(1, parseInt(rawP, 10) || 1));
      args.push('--parallel', String(pn));
      if (String(pn) !== String(launch.parallel)) warnings.push(`并发数已规范为有效整数 ${pn}（范围 1-16）。`);
    }
    const selGpuIds = parseGpuIds(launch.gpuIds);
    let effectiveGpuIds = selGpuIds;
    if (selGpuIds.length) {
      args.push('--gpu', selGpuIds.join(','));
    } else if (launch.gpu !== undefined && launch.gpu !== null && String(launch.gpu).trim() !== '') {
      const legacyGpu = String(launch.gpu).trim();
      const parsedLegacy = parseGpuIds(legacyGpu);
      const gVal = parsedLegacy.length && /^[\d,\s]+$/.test(legacyGpu) ? parsedLegacy.join(',') : legacyGpu;
      args.push('--gpu', gVal);
      if (parsedLegacy.length) effectiveGpuIds = parsedLegacy;
    }
    if (launch.vramReserveMib !== '' && launch.vramReserveMib != null && Number(launch.vramReserveMib) > 0) {
      args.push('--vram-reserve-mib', String(Math.round(Number(launch.vramReserveMib))));
    }
    if (launch.dataDir) args.push('--data-dir', String(launch.dataDir));
    if (launch.apiKey) args.push('--api-key', String(launch.apiKey));
    else args.push('--no-api-key');
    if (launch.extraArgs) args.push(...tokenizeExtraArgs(launch.extraArgs));

    const env = { STRATA_NO_AUTO_UPDATE: '1' };
    const dataDir = launch.dataDir || '';
    if (dataDir) env.STRATA_DATA_DIR = dataDir;

    const allGpus = (hw && hw.gpus) || [];
    const hasSm75Selected = effectiveGpuIds.length
      ? effectiveGpuIds.some(idx => { const g = allGpus.find(x => Number(x.index) === idx); return g && (g.smCode === 'sm_75' || String(g.computeCap) === '7.5'); })
      : allGpus.some(g => g.smCode === 'sm_75' || String(g.computeCap) === '7.5');
    if (hasSm75Selected) {
      env.STRATA_PF_FUSED = '0';
      env.STRATA_PF_FUSED_SM75 = '0';
      env.STRATA_PF_FUSED_SM75_IQ = '0';
      warnings.push('检测到 sm_75 (RTX 20系) 显卡参与运行，已禁用 fused int8 prefill 防止内核崩溃。');
    }

    warnings.push(`Strata 引擎路由: ${route.label || route.family}${effectiveModelSize ? ' · 构建 ' + effectiveModelSize : ''}（${launch.strataFamily && launch.strataFamily !== 'auto' ? '手动指定 family' : '按模型自动匹配 family'}；${launch.modelSize && launch.modelSize !== 'auto' ? '手动指定构建' : '按模型自动识别构建'}）。`);
    const eb = String(launch.strataEngineBuild || 'auto').trim();
    const bb = String(launch.strataBackendBuild || 'auto').trim();
    if ((eb && eb !== 'auto') || (bb && bb !== 'auto')) {
      const targetDesc = (!eb || eb === 'auto') ? '匹配后端的已装构建' : (eb === 'newest' ? '最新正式版 (newest)' : eb);
      warnings.push(`引擎二进制构建将在启动前自动切换为 ${targetDesc}${bb && bb !== 'auto' ? '（后端族 ' + bb + '）' : ''}（作用于 ${route.engineKind === 'shape' ? route.shape + ' 形状组件' : '通用主引擎'}，不通过 --engine-path 传参）。`);
    }
    if (packTierForced) {
      warnings.push(`当前模型是原生 .strata 包（实际档位 ${packTierForced}），--model 已强制对齐为 ${packTierForced}，避免错配为其它 GGUF 预设规格导致查找不存在的分片。`);
    } else if (route.modelSizeAdjusted || sizeCheck.adjusted) {
      const rawQ = route.requestedModelSize || route.quantSize || launch.modelSize || '';
      warnings.push(`本地量化规格 ${rawQ || '未知'} 不是 ${route.family} 的官方预设尺寸，已自动采用同族预设 ${effectiveModelSize} 的运行配置加载本地 --model-path 文件（custom-label 独立配置，不修改官方预设、不下载替换模型）。`);
    }

    if (host !== '127.0.0.1' && host !== 'localhost' && !launch.apiKey) {
      warnings.push('监听非本机地址但未设置 API Key，Strata 首次启动可能会自动生成密钥（可加 --no-api-key 关闭）。');
    }
    warnings.push('Strata 为托管启动器：--no-tui 模式启动后台服务后会立即返回，UDMAX 会自动轮询 /health 直到模型就绪；停止服务时执行 strata launch --stop。');

    const urlHost = (host === '0.0.0.0' || host === 'localhost' || host === '::1' || host === '::') ? '127.0.0.1' : host;
    const commandPreview = `${quoteArg(exePath)} ${args.map(quoteArg).join(' ')}`;
    return {
      exe: exePath, args, commandPreview,
      cwd: path.dirname(exePath),
      env,
      warnings,
      baseUrl: `http://${urlHost}:${port}`,
      detached: true
    };
  },

  doctorArgs() { return { args: ['doctor'], timeout: 60000 }; },
  stopArgs: ['launch', '--stop']
};
