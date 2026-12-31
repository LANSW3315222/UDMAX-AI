'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { getEngineConfig, getLaunchForEngine, DEFAULT_CONFIG } = require('./configStore');
const { getAdapter } = require('./engines/registry');
const { tokenizeExtraArgs, quoteArg, parseGpuIds } = require('./launchBuilder');
const { parseContextTokens, inspectShardSet, compatibleWithEngine, findModelVisionPath } = require('./modelIntegrity');
const {
  gpuCompatForEngine, computeHardwareRecommendation, computeMemoryReliefPatch
} = require('./hardwareRecommend');
const {
  matchStrataFamily, extractQuantSize, resolveStrataRoute, getCachedStrataRoute, getComponentsOverview, componentInstalledInOverview, ensureStrataEngine
} = require('./strataEngines');

function llamaBinaryVariantOf(ecfg, exePath, effVar) {
  const versions = Array.isArray(ecfg && ecfg.versions) ? ecfg.versions : [];
  const hit = versions.find(v => v && v.binaryPath && path.resolve(v.binaryPath) === path.resolve(exePath || ''));
  const p = String((hit && (hit.versionDir || hit.binaryPath)) || exePath || '').toLowerCase();
  if (hit && hit.variant && hit.variant !== 'auto') return hit.variant;
  if (/vulkan/.test(p)) return 'vulkan';
  if (/cuda[-_.]?12/.test(p)) return 'cuda12';
  if (/cuda[-_.]?13/.test(p)) return 'cuda13';
  return effVar || '';
}

function llamaInstalledBackendVariant(ecfg, preferred) {
  const versions = Array.isArray(ecfg && ecfg.versions) ? ecfg.versions : [];
  const alive = versions.filter(v => v && v.binaryPath && fs.existsSync(v.binaryPath));
  const matchOf = (want) => alive.find(v => v.variant === want) || alive.find(v => {
    if (v.variant && v.variant !== 'auto') return false;
    const p = `${v.versionDir || ''} ${v.binaryPath || ''}`.toLowerCase();
    return want === 'vulkan' ? /vulkan/.test(p) : new RegExp(`cuda[-_.]?${want.slice(4)}`).test(p);
  });
  if (preferred && matchOf(preferred)) return preferred;
  if (matchOf('cuda12')) return 'cuda12';
  if (matchOf('vulkan')) return 'vulkan';
  return 'vulkan';
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) return resolve(false);
    const srv = net.createServer();
    srv.unref();
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; try { srv.close(); } catch (_) {} resolve(ok); } };
    srv.once('error', () => done(false));
    try {
      const bindHost = (!host || host === 'localhost') ? '127.0.0.1' : host;
      srv.listen(p, bindHost, () => done(true));
    } catch (_) { done(false); }
  });
}

async function findFreePort(startPort, host) {
  const base = Number(startPort) || 8080;
  for (let i = 1; i <= 80; i++) {
    const cand = ((base - 1024 + i) % 64511) + 1024;
    if (await isPortFree(cand, host)) return cand;
  }
  return null;
}

function extractEvidence(logText, regex) {
  const lines = String(logText || '').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (regex.test(lines[i])) {
      regex.lastIndex = 0;
      return lines[i].slice(0, 240);
    }
  }
  return '';
}

function removeFlagsFromExtra(extra, flagsToRemove) {
  const toks = tokenizeExtraArgs(extra || '');
  if (!toks.length) return '';
  const expanded = new Set(flagsToRemove);
  if (flagsToRemove.includes('--n-cpu-moe')) expanded.add('-ncmoe');
  if (flagsToRemove.includes('-ncmoe')) expanded.add('--n-cpu-moe');
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const name = t.split('=')[0];
    if (expanded.has(name)) {
      const next = toks[i + 1];
      if (!t.includes('=') && next && (!next.startsWith('-') || /^-\d+(?:\.\d+)?$/.test(next))) i++;
      continue;
    }
    out.push(t);
  }
  return out.map(quoteArg).join(' ');
}

// Keep only MoE CPU-expert offload flags from user extraArgs when doing a generic reset/cleanup.
function keepMoeExtraFlags(extraArgs) {
  const toks = tokenizeExtraArgs(extraArgs || '');
  const keep = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === '--n-cpu-moe' || t === '-ncmoe') {
      if (toks[i + 1]) keep.push('--n-cpu-moe', toks[++i]);
    } else if (/^(?:--n-cpu-moe|-ncmoe)=/.test(t)) {
      keep.push('--n-cpu-moe', t.split('=').slice(1).join('='));
    } else if (t === '--load-mode' || t === '-lm') {
      if (toks[i + 1]) keep.push('--load-mode', toks[++i]);
    } else if (/^(?:--load-mode|-lm)=/.test(t)) {
      keep.push('--load-mode', t.split('=').slice(1).join('='));
    } else if (t === '--moe-cache-mib') {
      if (toks[i + 1]) keep.push('--moe-cache-mib', toks[++i]);
    } else if (/^--moe-cache-mib=/.test(t)) {
      keep.push('--moe-cache-mib', t.split('=').slice(1).join('='));
    }
  }
  // Only keep --load-mode none alongside ncmoe offload so a lone load-mode flag never alters normal loading.
  const hasNcm = keep.includes('--n-cpu-moe');
  if (!hasNcm) return '';
  return keep.map(quoteArg).join(' ');
}

// Benign fallback messages that mention "out of memory" / "refused" yet the model still loads fine.
const RECOVERABLE_ENGINE_LOG_RE = /cudaHostRegister of the whole arena FAILED|large pages refused|pinned-memory headroom/i;

function detectLogIssues({ engineId, logText, launch, adapter, findAltModel }) {
  const text = String(logText || '').split(/\r?\n/).filter(l => !RECOVERABLE_ENGINE_LOG_RE.test(l)).join('\n');
  const issues = [];
  const oomRe = /out of memory|ErrorOutOfDeviceMemory|Device memory allocation[^\n]*failed|cudaMalloc[^\n]*fail|failed to allocate[^\n]*(buffer|memory|VRAM)|ggml_backend_cuda_buffer_type_alloc_buffer|CUBLAS_STATUS_ALLOC_FAILED|insufficient[^\n]{0,20}VRAM|not enough[^\n]{0,20}(VRAM|memory|free memory)|too full for this start|--max-context[^\n]{0,80}needs[^\n]{0,40}MiB[^\n]{0,40}available|显存不足|显存溢出/i;
  if (oomRe.test(text)) {
    issues.push({
      id: 'oom', severity: 'error', category: '显存/内存',
      title: '显存不足（OOM / 缓冲区分配失败）',
      detail: '引擎在加载权重或 KV Cache 时显存耗尽。将按当前显卡自动下调上下文、KV 精度与并发/卸载占用，并增大运行时显存预留。',
      evidence: extractEvidence(text, oomRe),
      autoFixable: true, fixLabel: '降低显存占用配置（上下文减半 / KV 量化 / 显存保护）',
      fix: { type: 'memory-relief' }
    });
  } else if (engineId === 'strata' && /The engine stopped while it was loading the model/i.test(text)) {
    issues.push({
      id: 'strata-load-exit', severity: 'error', category: '显存/内存',
      title: 'Strata 加载模型阶段引擎异常退出（冷启动/预设首次生成偶发，原参数重试通常即可恢复）',
      detail: 'Strata 包装器报告引擎在读取/上传权重阶段退出（外层 exit code 6、内部 exit code 1），Strata 官方提示 Run it again。实测 8GB 卡首次自定义预设转换完成后原参数直接重试可正常加载（保留高性能专家缓存配置）；若重复出现可再执行显存减压增大预留。',
      evidence: extractEvidence(text, /The engine stopped while it was loading the model[^\n]*/i),
      autoFixable: true, fixLabel: '按 Strata 官方建议原参数直接重试一次',
      fix: { type: 'retry-only' }
    });
  }
  if (engineId === 'basalt' && /--max-context[^\n]{0,80}needs[^\n]{0,40}MiB[^\n]{0,40}available/i.test(text)) {
    issues.push({
      id: 'basalt-keep-ctx-no-spec', severity: 'warn', category: '显存/上下文',
      title: 'Basalt 大上下文与草稿加速（spec）显存冲突',
      detail: '在 16G 等显存下开 128K~1M 时，草稿模型与验证窗口会占用约 1.7 GiB 显存。若希望保留当前上下文长度而不是减半，可关闭草稿加速 (spec=0)；若希望冲击 1M 极限上下文，可将 KV 设为 zha 并把 spec 设为 0。',
      evidence: extractEvidence(text, /--max-context[^\n]{0,80}needs[^\n]{0,40}MiB[^\n]{0,40}available/i),
      autoFixable: true, fixLabel: '保留当前上下文长度（设 spec=0 释放草稿模型显存）',
      fix: { type: 'launch-patch', patch: { spec: '0' } }
    });
  }

  const portRe = /address already in use|EADDRINUSE|Only one usage of each socket address|通常每个套接字地址|is not free|could not bind|failed to bind|bind[^\n]{0,40}(failed|error)|port[^\n]{0,30}(already in use|occupied|in use|not free)/i;
  if (portRe.test(text)) {
    issues.push({
      id: 'port-busy-log', severity: 'error', category: '网络端口',
      title: `端口 ${launch.port || ''} 被占用（日志确认）`,
      detail: '服务监听端口与已有进程冲突。自动更换一个未占用的本地端口并更新服务地址（不会结束其他程序）。',
      evidence: extractEvidence(text, portRe),
      autoFixable: true, fixLabel: '自动寻找空闲端口并替换',
      fix: { type: 'change-port' }
    });
  }

  const archRe = /no Blackwell GPU|no kernel image is available for execution on the device|unsupported gpu architecture|compute capability[^\n]*(not supported|unsupported)|GPU architecture[^\n]*(not supported|unsupported)|incompatible[^\n]{0,40}(sm_|architecture)/i;
  if (archRe.test(text)) {
    issues.push({
      id: 'gpu-arch-log', severity: 'error', category: '显卡架构',
      title: '引擎二进制与所选显卡架构不匹配',
      detail: '当前引擎二进制内核不支持正在运行的显卡计算能力（sm_xx）。若本机有匹配显卡将自动切换；否则按架构重新选择对应 Basalt 变体。',
      evidence: extractEvidence(text, archRe),
      autoFixable: true, fixLabel: '切换到匹配显卡或匹配架构的引擎分支',
      fix: { type: 'auto-arch-remedy' }
    });
  }

  const ptxRe = /the provided PTX was compiled with an unsupported toolchain|provided PTX[^\n]{0,60}unsupported|cudaFuncGetAttributes[^\n]{0,80}PTX|CUDA error[^\n]{0,40}unsupported toolchain/i;
  if (ptxRe.test(text)) {
    const isLlama = !engineId || engineId === 'llamacpp';
    issues.push({
      id: 'cuda-ptx-toolchain', severity: 'error', category: '显卡架构',
      title: 'CUDA PTX 工具链与显卡架构冲突（如 CUDA 13.5 构建在 RTX 20 系 sm_75 上编译失败）',
      detail: isLlama
        ? '实测 CUDA 13.5 构建在 sm_75 (RTX 20 系) 上无原生 SASS，会回退 PTX 即时编译并因驱动 PTX 版本低于构建工具链而 SIGABRT 崩溃。修复将切换 llama.cpp 到已安装的 CUDA 12 / Vulkan 构建（未安装时在线部署轻量 Vulkan 构建）；若仍失败再考虑切换兼容显卡。'
        : '当前构建在该显卡上触发 PTX 编译工具链错误，可切换兼容显卡或对应 CUDA 版本构建。',
      evidence: extractEvidence(text, ptxRe),
      autoFixable: true, fixLabel: isLlama ? '切换 llama.cpp 到兼容后端 (CUDA 12 / Vulkan)' : '切换显卡',
      fix: isLlama ? { type: 'llamacpp-backend-for-gpu' } : { type: 'auto-ptx-gpu' }
    });
  }

  if (engineId === 'strata') {
    const routeRe = /not a model size Strata knows|model type is not supported by the Strata engine|not supported by the Strata engine|cannot be used as they are|unsupported model family|There is no model called|has no size/i;
    if (routeRe.test(text)) {
      issues.push({
        id: 'strata-family-route', severity: 'error', category: '引擎路由',
        title: 'Strata 模型族 (--family) 或规格 (--model) 路由不匹配',
        detail: 'Strata 按模型架构拆分了多个专用引擎版本，错误的 family 或缺失的 --model 规格会导致直接拒绝启动。可重新按当前模型文件自动匹配正确的 family 与量化规格。',
        evidence: extractEvidence(text, routeRe),
        autoFixable: true, fixLabel: '按当前模型重新自动匹配 Strata 路由',
        fix: { type: 'strata-route' }
      });
    }
    const engCompRe = /No engine for this PC was found|run strata update --want-engine|"engine_missing":\s*true|engine_missing=true|The engine could not be installed|The engine for your graphics card|update feed could not be read|needs its own engine|no usable (shape )?engine|This engine is too old for this model/i;
    if (engCompRe.test(text)) {
      issues.push({
        id: 'strata-engine-component', severity: 'error', category: '引擎组件',
        title: '缺少当前模型所需的 Strata 引擎版本组件（通用引擎或形状专用引擎）',
        detail: 'Strata 控制包本身不包含所有模型架构的推理二进制（如 strata-engine 通用引擎、strata-q4-lite、strata-glimmer 等）。修复将使用代理直连下载官方签名引擎包，经哈希与 Ed25519 签名校验后离线安装，绕过 Strata 自带更新器的 404 网络故障。',
        evidence: extractEvidence(text, engCompRe),
        autoFixable: true, fixLabel: '自动下载并离线安装匹配的 Strata 引擎组件',
        fix: { type: 'strata-install-engine' }
      });
    }
    const tuiRe = /--no-tui[^\n]{0,80}refus|already serving|already running[^\n]{0,60}restart|Use --restart/i;
    if (tuiRe.test(text)) {
      issues.push({
        id: 'strata-restart-refused', severity: 'error', category: '托管启动',
        title: 'Strata 后台已有配置/服务，--no-tui 模式拒绝覆盖',
        detail: 'Strata 在非交互 (--no-tui) 模式下默认不会替换已有托管服务或更改端口配置，需要显式传入 --restart。',
        evidence: extractEvidence(text, tuiRe),
        autoFixable: true, fixLabel: '开启 --restart 自动替换托管服务',
        fix: { type: 'launch-patch', patch: { restartExisting: true } }
      });
    }
  }

  const pyRe = /ModuleNotFoundError|No module named ['"][^'"]+['"]|ImportError:|cannot import name|\.venv[\\/](?:bin|Scripts)[\\/]python[^\n]*(not found|missing)/i;
  if (engineId === 'basalt' && pyRe.test(text)) {
    issues.push({
      id: 'python-env-log', severity: 'error', category: 'Python 环境',
      title: 'Basalt Python 环境缺失或依赖导入失败',
      detail: '检测到 Python 模块导入报错或虚拟环境异常。将通过 uv 自动修复 .venv 并安装依赖（pyproject.toml 执行 uv sync，requirements.txt 执行 uv pip install）。',
      evidence: extractEvidence(text, pyRe),
      autoFixable: true, fixLabel: '自动重建/修复 Basalt .venv 依赖',
      fix: { type: 'fix-python-env' }
    });
  }

  const dllRe = /cublas(?:Lt)?64_13\.dll|libcublas(?:Lt)?\.so\.13|由于找不到[^\n]{1,60}cublas|cannot find[^\n]{0,30}cublas/i;
  if (engineId === 'basalt' && dllRe.test(text)) {
    issues.push({
      id: 'cublas-log', severity: 'error', category: '运行库 DLL',
      title: '缺少 cuBLAS 13 动态链接库',
      detail: '引擎启动找不到 cublas64_13.dll / cublasLt64_13.dll。将从 NVIDIA 官方源下载 libcublas 13 压缩包并提取所需 DLL 到 basalt.exe 同级目录。',
      evidence: extractEvidence(text, dllRe),
      autoFixable: true, fixLabel: '一键下载并放置 cuBLAS 13 DLL',
      fix: { type: 'fetch-cublas' }
    });
  }

  const cudartRe = /cudart64_\d+\.dll[^\n]{0,80}(?:not found|missing|找不到|无法找到)|由于找不到\s*cudart64/i;
  if (cudartRe.test(text) || /cudart64_\d+\.dll/.test(text) && /0xC0000135|由于找不到/.test(text)) {
    issues.push({
      id: 'cudart-missing', severity: 'error', category: '运行库 DLL',
      title: '缺少 cudart 运行时 DLL（llama.cpp CUDA 版需附带运行时包）',
      detail: '当前 llama.cpp 目录只有主程序而缺少 cudart DLL（常见于只手动导入单个 exe）。可在线重新部署完整 CUDA 包（自动包含 cudart 包），或改用 CPU/Vulkan 参数降级启动。',
      evidence: extractEvidence(text, /cudart64_\d+\.dll/),
      autoFixable: true, fixLabel: '重新在线部署完整 llama.cpp CUDA 运行时包',
      fix: { type: 'deploy-engine', reason: '修复缺失的 cudart 运行时' }
    });
  }

  const basaltVisRe = /images are encoded in the engine:\s*--vision\s+dynamic,\s*not\s+(\S+)/i;
  if (engineId === 'basalt' && basaltVisRe.test(text)) {
    issues.push({
      id: 'basalt-vision-mode', severity: 'error', category: '多模态视觉',
      title: '该 Basalt 模型包只支持内建视觉模式（--vision dynamic），拒绝 cpu 或指定显卡编号',
      detail: 'STQ .basalt 模型包的图像编码内建于引擎，仅接受 --vision dynamic 或 --vision off。自动改为 dynamic 后重试。',
      evidence: extractEvidence(text, basaltVisRe),
      autoFixable: true, fixLabel: '改用 --vision dynamic 重启',
      fix: { type: 'launch-patch', patch: { vision: 'dynamic' } }
    });
  }

  const faKvRe = /quantized V cache requires flash_attn|flash_attn to be enabled/i;
  if (engineId === 'llamacpp' && faKvRe.test(text)) {
    issues.push({
      id: 'fa-kv-log', severity: 'error', category: '启动参数冲突',
      title: '量化 KV 缓存（如 q8_0 / q4_0 的 V 缓存）要求必须开启 Flash Attention',
      detail: 'llama.cpp 在使用量化 KV 缓存（-ctv q8_0/q4_0 等）时禁止 -fa off，否则模型上下文创建直接失败退出。自动将 Flash Attention 恢复为开启 (on) 并保留其余参数。',
      evidence: extractEvidence(text, faKvRe),
      autoFixable: true, fixLabel: '开启 Flash Attention 并保留量化 KV 重启',
      fix: { type: 'launch-patch', patch: { flashAttn: 'on' } }
    });
  }

  // Seppia CUDA context poisoning floods stderr with destructor "memory teardown failed" lines.
  // Measured on Qwen4-35B-A3B (v0.8.5): clean restart with the original --vram-budget 10gb keeps 16/40 expert layers
  // in VRAM (~62 t/s), whereas switching vramBudget to auto drops residency to 1/40 layers (~25 t/s).
  const teardownRe = /memory teardown failed:[^\n]*(?:cudaErrorIllegalAddress|cudaHostUnregister|cudaFreeHost|cudaFree)/i;
  if (engineId === 'seppia' && teardownRe.test(text)) {
    issues.push({
      id: 'seppia-teardown-crash', severity: 'error', category: '运行时崩溃',
      title: 'Seppia 显存布局/UVA 固定内存阶段异常退出（伴随大量析构清理报错）',
      detail: 'memory teardown failed 是 CUDA 上下文异常后析构阶段的连锁报错。实测清理残留实例并保留原参数（含显式 --vram-budget 与当前上下文）干净重启即可恢复；若直接把 vramBudget 改为 auto，显存专家缓存会从 16/40 层跌到 1/40 层，速度下降约 2.4 倍。首轮先干净重试，若仍失败再降级显存参数。',
      evidence: extractEvidence(text, /memory teardown failed:[^\n]*/i) || 'memory teardown failed',
      autoFixable: true, fixLabel: '保留原参数（vramBudget/上下文）干净重启一次',
      fix: { type: 'retry-only' }
    });
  }

  const strataModelInstallRe = /The model could not be installed|\.gguf is missing\.|drop --gguf-dir/i;
  if (engineId === 'strata' && strataModelInstallRe.test(text)) {
    issues.push({
      id: 'strata-model-route', severity: 'error', category: '模型路由/规格',
      title: 'Strata 模型规格与本地模型文件不匹配（引擎按错配预设查找文件失败）',
      detail: 'Strata 退出码 6 / The model could not be installed 通常由 --model 规格与实际模型文件（如 .strata 包或 GGUF 量化档）不一致引起。一键按模型文件本身重新解析 family 与构建规格（例如 .strata 原生包对齐 Compact）后重启。',
      evidence: extractEvidence(text, strataModelInstallRe),
      autoFixable: true, fixLabel: '按模型文件自动纠正 family 与规格并重试',
      fix: { type: 'strata-route' }
    });
  }

  const unkFlags = new Set();
  let m;
  const unkRe = /(?:(?:unknown|unrecognized|invalid)\s+(?:arguments?|options?|flags?))[:=\s]+['"]?(--?[\w.-]+)['"]?/gi;
  const unkLineRe = /(?:unknown|unrecognized|invalid)\s+(?:arguments?|options?|flags?)[^\n]*/gi;
  while ((m = unkLineRe.exec(text)) !== null && unkFlags.size < 8) {
    const tail = m[0].replace(/^[^\n:：]*[:：]\s*/, '');
    const fTokens = tail.match(/--?[\w.-]+/g) || [];
    for (const f of fTokens) { if (unkFlags.size < 8) unkFlags.add(f); }
  }
  if (unkFlags.size) {
    const flags = Array.from(unkFlags);
    const extra = String(launch.extraArgs || '');
    const extraFlagNames = new Set(tokenizeExtraArgs(extra).map(t => t.split('=')[0]));
    const inExtra = flags.filter(f => extraFlagNames.has(f));
    const knownFlags = flags.filter(f => ['--jinja', '--no-jinja', '--metrics', '-fa', '--flash-attn'].includes(f));
    const mmprojBuiltinFlags = flags.filter(f => ['-mm', '--mmproj'].includes(f));
    if (inExtra.length) {
      issues.push({
        id: 'unknown-flag-extra', severity: 'error', category: '启动参数',
        title: `附加参数包含该引擎不识别的选项：${inExtra.join(' ')}`,
        detail: '自定义附加参数 (Extra Args) 中有当前引擎版本不支持的参数，自动清理这些参数后重试（按精确参数名匹配，不误删相似前缀参数）。',
        evidence: extractEvidence(text, unkRe),
        autoFixable: true, fixLabel: `从附加参数移除 ${inExtra.join(' ')}`,
        fix: { type: 'clean-extra-args', flags: inExtra }
      });
    } else if (mmprojBuiltinFlags.length) {
      issues.push({
        id: 'unknown-flag-mmproj', severity: 'error', category: '启动参数',
        title: '当前引擎构建不支持多模态投影参数（-mm / --mmproj）',
        detail: '仅关闭视觉投影并清空 mmproj 路径以纯文本模式重试，保留 MoE 卸载等其余启动参数。',
        evidence: extractEvidence(text, unkRe),
        autoFixable: true, fixLabel: '关闭视觉投影并保留其余参数重启',
        fix: { type: 'launch-patch', patch: { vision: 'off', mmprojPath: '' } }
      });
    } else if (knownFlags.length) {
      const f0 = knownFlags[0];
      const mapPatch = (f0 === '--jinja' || f0 === '--no-jinja') ? { jinja: 'omit' }
        : (f0 === '--metrics' ? { metrics: false } : { flashAttn: 'omit' });
      issues.push({
        id: 'unknown-flag-builtin', severity: 'error', category: '启动参数',
        title: `当前引擎版本不支持内置参数 ${knownFlags.join(' ')}`,
        detail: '部分参数在新旧引擎版本间有差异，自动调整或省略该内置开关后重试。',
        evidence: extractEvidence(text, unkRe),
        autoFixable: true, fixLabel: `兼容处理参数 ${f0}`,
        fix: { type: 'launch-patch', patch: mapPatch }
      });
    } else {
      issues.push({
        id: 'unknown-flag-generic', severity: 'error', category: '启动参数',
        title: `无法识别的命令行参数：${flags.join(' ')}`,
        detail: '引擎报告了未识别的参数。若无法定位到具体来源，恢复该引擎默认启动参数（保留端口、显卡、MoE 卸载参数与多模态路径）通常可解决。',
        evidence: extractEvidence(text, unkRe),
        autoFixable: true, fixLabel: '恢复引擎默认启动参数（保留端口/显卡/MoE卸载）',
        fix: { type: 'restore-launch' }
      });
    }
  }

  // Targeted per-flag invalid value (Basalt prints: "--kv k8v4: invalid value; accepted: fp16 (default), int8, ...")
  const basaltBadFlagRe = /--([\w-]+)\s+([^\s;]+)\s*:\s*invalid\s+value([^\n]*)/gi;
  const handledKeys = new Set();
  let bm;
  while ((bm = basaltBadFlagRe.exec(text)) !== null) {
    const flag = bm[1].toLowerCase();
    const keyMap = {
      'kv': 'kv', 'max-context': 'maxContext', 'max-running': 'maxRunning',
      'spec': 'spec', 'vram-reserve-mib': 'vramReserveMib', 'kv-resident': 'kvResident', 'temperature': 'temperature', 'top-p': 'topP'
    };
    const key = keyMap[flag];
    if (!key || handledKeys.has(key)) continue;
    const tail = bm[3] || '';
    const accM = tail.match(/accepted:\s*([^\n]+)/i);
    let accepted = [];
    if (accM) {
      accepted = accM[1].split(',').map(s => s.trim().replace(/[`'"]/g, '').replace(/\s*\(default\)\s*$/i, '').trim())
        .filter(v => v && !/\s/.test(v) && /^[\w.+-]+$/.test(v));
    }
    let chosen = null;
    if (key === 'kv') {
      chosen = ['nvfp4', 'int8'].find(v => accepted.includes(v)) || accepted[0] || 'int8';
    } else {
      chosen = accepted.length ? accepted[0] : null;
    }
    if (!chosen) continue;
    handledKeys.add(key);
    issues.push({
      id: `invalid-value-${key}`, severity: 'error', category: '启动参数取值',
      title: `参数 --${flag} 取值无效（当前 ${bm[2]}，引擎不接受）`,
      detail: `引擎明确拒绝了参数 --${flag} 的当前取值${accepted.length ? `，可选值为 ${accepted.join(' / ')}` : ''}。自动替换为该参数支持的合法值 ${chosen} 后重启，不改动无关配置。`,
      evidence: extractEvidence(text, /invalid\s+value/i),
      autoFixable: true, fixLabel: `将 ${flag} 改为合法值 ${chosen}`,
      fix: { type: 'launch-patch', patch: { [key]: chosen } }
    });
  }

  // Strata concurrent slots do not fit (fix parallel rather than slashing context)
  const parFitRe = /requests at once do not fit|slots?[^\n]{0,40}do not fit/i;
  if (engineId === 'strata' && parFitRe.test(text)) {
    issues.push({
      id: 'strata-parallel-fit', severity: 'error', category: '并发槽位',
      title: 'Strata 当前上下文下并发请求数 (--parallel) 超过显存容量',
      detail: 'Strata 报告请求槽位无法同时放入显存。优先将并发数降为 1（保留上下文长度），而不是直接减半上下文。',
      evidence: extractEvidence(text, parFitRe),
      autoFixable: true, fixLabel: '将并发数 parallel 降为 1',
      fix: { type: 'launch-patch', patch: { parallel: 1, restartExisting: true } }
    });
  }

  const badValRe = /(?:invalid (?:value|choice) for|error parsing argument|argument --[\w-]+: invalid|--[\w-]+[^\n]{0,30}: invalid value)/i;
  if (badValRe.test(text) && !unkFlags.size && !handledKeys.size) {
    // If context format itself was rejected (e.g. Seppia got 128k before integer normalization), fix only ctx.
    const ctxTokens = engineId === 'seppia' || engineId === 'llamacpp' ? parseContextTokens(launch && launch.ctx) : NaN;
    const ctxEvidence = extractEvidence(text, badValRe);
    if (Number.isFinite(ctxTokens) && /--ctx|-c\b/i.test(ctxEvidence)) {
      issues.push({
        id: 'invalid-value-ctx', severity: 'error', category: '启动参数取值',
        title: '上下文参数格式不被引擎接受',
        detail: `将上下文参数转换为引擎要求的整数 token 数 ${ctxTokens} 后重试，其余参数保持不变。`,
        evidence: ctxEvidence,
        autoFixable: true, fixLabel: `上下文改为整数 ${ctxTokens}`,
        fix: { type: 'launch-patch', patch: { ctx: String(ctxTokens) } }
      });
    } else {
      issues.push({
        id: 'invalid-value', severity: 'error', category: '启动参数',
        title: '启动参数取值不合法，被引擎拒绝',
        detail: '某个启动参数的值格式不被当前引擎版本接受（如上下文写法、KV 格式或枚举值）。恢复默认启动参数并保留端口/显卡选择可消除该冲突。',
        evidence: ctxEvidence,
        autoFixable: true, fixLabel: '恢复默认启动参数（保留端口与显卡选择）',
        fix: { type: 'restore-launch' }
      });
    }
  }

  const netRe = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|download[^\n]{0,40}failed|failed to fetch[^\n]{0,40}backend|拉取后端[^\n]{0,20}失败/i;
  if (netRe.test(text)) {
    issues.push({
      id: 'backend-download-net', severity: 'warn', category: '网络下载',
      title: '后端组件或依赖下载网络异常',
      detail: '引擎在首次拉取后端/运行时组件时出现网络超时或连接重置。可在设置中开启代理或镜像后直接重试（已下载部分会断点续传）。',
      evidence: extractEvidence(text, netRe),
      autoFixable: true, fixLabel: '直接重试启动（断点续传拉取）',
      fix: { type: 'retry-only' }
    });
  }

  // Shared library / executable missing errors must NEVER be misclassified as missing model files.
  const runtimeLibRe = /error while loading shared libraries:\s*([^\s:]+)|cannot open shared object file|status_dll_not_found|0xC0000135|\bspawn\s+[^\n]*\bENOENT\b/i;
  if (runtimeLibRe.test(text) && !(engineId === 'basalt' && dllRe.test(text))) {
    const libMatch = text.match(runtimeLibRe);
    const libName = (libMatch && libMatch[1]) || '动态库 / 可执行文件';
    const isLlamacppDeployable = engineId === 'llamacpp';
    issues.push({
      id: 'runtime-lib-missing', severity: 'error', category: isLlamacppDeployable ? '运行库 / 程序缺失' : '运行库 .so 缺失',
      title: `运行库或程序文件加载失败：${libName}`,
      detail: engineId === 'llamacpp'
        ? '这是引擎自身的 .so 动态库或可执行文件缺失（与模型文件无关）。可通过重新在线部署完整 llama.cpp 包补齐同级共享库；请勿切换模型。'
        : '引擎缺少系统级 .so 动态库（如 libcublas/libcuda 版本不符）或路径不可执行。此问题与模型文件无关，已禁止自动切换模型；请安装对应 CUDA 运行库或检查 LD_LIBRARY_PATH。',
      evidence: extractEvidence(text, runtimeLibRe),
      autoFixable: Boolean(isLlamacppDeployable),
      fixLabel: isLlamacppDeployable ? '重新在线部署完整引擎包（补齐 .so 动态库）' : '需安装系统动态库（不切换模型）',
      fix: isLlamacppDeployable ? { type: 'deploy-engine', reason: '补齐缺失的 .so 动态库' } : null
    });
  }
  const nonLibText = String(text || '').split('\n').filter(l => !/shared libraries|\.so(?:\.\d+)*\b|spawn\s|libllama|libggml|libcuda|cublas|cudart|\.dll\b/i.test(l)).join('\n');
  const modelErrRe = /No such file or directory|FileNotFoundError|\bENOENT\b|cannot open model|failed to load model|missing[^\n]{0,20}shard|模型路径不存在|模型文件[^\n]{0,20}不存在|模型分片[^\n]{0,10}(?:异常|未下载|缺失)|分片疑似未下载完整|分片文件/i;
  if (modelErrRe.test(nonLibText)) {
    const alt = findAltModel ? findAltModel() : null;
    issues.push({
      id: 'model-file-log', severity: 'error', category: '模型文件',
      title: '模型文件路径无效、缺失或无法加载',
      detail: alt
        ? `引擎找不到或无法打开当前模型文件。检测到本地有可用替代模型「${alt.name}」，可自动切换后重试。`
        : '引擎找不到或无法加载当前模型文件，且未找到其他本地兼容替代模型。请在上方模型选择中重新选择或添加模型，或到模型中心下载。',
      evidence: extractEvidence(text, modelErrRe),
      autoFixable: Boolean(alt), fixLabel: alt ? `切换为兼容模型 ${alt.name}` : '需手动选择模型',
      fix: alt ? { type: 'switch-model', modelId: alt.id } : null
    });
  }

  return issues;
}

class LaunchDoctor {
  constructor({ store, serverManager, engineHub, getHardware, emit, startService }) {
    this.store = store;
    this.serverManager = serverManager;
    this.engineHub = engineHub;
    this.getHardware = getHardware;
    this.emit = emit || (() => {});
    this.startService = typeof startService === 'function' ? startService : null;
    this.activeRepairs = new Map();
  }

  progress(engineId, data) {
    this.emit('repair-progress', { engineId, ts: Date.now(), ...data });
  }

  resolveTargetModel(cfg, adapter, modelId) {
    if (modelId) {
      const explicit = (cfg.models || []).find(m => m.id === modelId);
      if (explicit) return explicit;
    }
    return this.serverManager.resolveModelFor(cfg, adapter.id, modelId);
  }

  findAltModel(cfg, adapter, excludeId, { preferFamily = '', sourceModelId = null } = {}) {
    const excluded = new Set([excludeId, sourceModelId].filter(Boolean));
    const candidates = (cfg.models || []).filter(m => {
      if (excluded.has(m.id)) return false;
      if (!adapter.modelFormats.includes(m.format)) return false;
      if (!compatibleWithEngine(m, adapter.id)) return false;
      if (m.missing || (m.missingShards && m.missingShards.length) || (m.anomalousShards && m.anomalousShards.length)) return false;
      if (!m.path || !fs.existsSync(m.path)) return false;
      const sh = inspectShardSet(m);
      return !sh.missingFiles.length && !sh.anomalousFiles.length;
    });
    // Prefer same model family and smaller footprint to avoid swapping a broken 30B into an unrelated 78B model.
    candidates.sort((a, b) => {
      const af = preferFamily && a.family === preferFamily ? 1 : 0;
      const bf = preferFamily && b.family === preferFamily ? 1 : 0;
      if (af !== bf) return bf - af;
      return (Number(a.sizeGiB) || Number(a.sizeBytes / 1073741824) || 999) - (Number(b.sizeGiB) || Number(b.sizeBytes / 1073741824) || 999);
    });
    return candidates[0] || null;
  }

  async diagnose({ engineId, modelId, launchOverrides } = {}) {
    const cfg = this.store.get();
    const id = engineId || cfg.activeEngineId || 'seppia';
    const adapter = getAdapter(id);
    const ecfg = getEngineConfig(cfg, id);
    const launch = launchOverrides && Object.keys(launchOverrides).length
      ? Object.assign({}, getLaunchForEngine(cfg, id), launchOverrides)
      : getLaunchForEngine(cfg, id);
    const hw = await this.getHardware(false);
    const model = this.resolveTargetModel(cfg, adapter, modelId);
    const exePath = this.engineHub.resolveExe(cfg, id, launch);
    const inst = this.serverManager.instances.get(id);
    const fullLogs = this.serverManager.getFullLogText(id);
    const segs = fullLogs.split('—— 重新启动尝试 ——');
    const recentLogs = segs[segs.length - 1] || fullLogs;
    const lastError = inst ? inst.lastError : '';
    const state = inst ? inst.state : 'stopped';
    const issues = [];
    const byId = new Map();
    const pushIssue = (it) => {
      if (!it || byId.has(it.id)) return;
      byId.set(it.id, it);
      issues.push(it);
    };

    // 1. Engine binary pre-check
    if (!exePath || !fs.existsSync(exePath)) {
      if (id === 'basalt' && String(ecfg.variant || '') === 'local-sm75') {
        pushIssue({
          id: 'engine-missing', severity: 'error', category: '引擎安装',
          title: '尚未导入本地编译的 sm_75 Basalt 引擎（当前变体 local-sm75）',
          detail: 'local-sm75 是本地源码编译变体，不支持在线下载预编译包，也不能用 Ampere/Blackwell 预编译二进制在 RTX 20 系上运行。请到「引擎管理 → Basalt → 导入本地引擎 → 选择可执行文件」，选中本地编译产出的 bin/basalt（确保 bin 旁有 libcublas.so.13，上级源码目录有 .venv 和 serve/）。',
          evidence: `当前变体: local-sm75；配置 binaryPath: ${ecfg.binaryPath || '(未设置)'}（非有效 sm_75 本地版二进制）`,
          autoFixable: false, fixLabel: '', fix: null
        });
      } else {
        pushIssue({
          id: 'engine-missing', severity: 'error', category: '引擎安装',
          title: `未找到 ${adapter.name} 可执行程序`,
          detail: '当前引擎尚未在线部署，或本地导入的可执行路径已失效。可自动在线部署最新推荐版本（包含完整运行时依赖）。',
          evidence: `解析路径: ${exePath || ecfg.binaryPath || '(空)'}`,
          autoFixable: true, fixLabel: `在线一键部署 ${adapter.name} 最新版`,
          fix: { type: 'deploy-engine', variant: ecfg.variant || ecfg.cudaVariant || adapter.defaultVariant }
        });
      }
    }

    // 2. Model pre-checks
    const altModel = this.findAltModel(cfg, adapter, model ? model.id : '', { preferFamily: model && model.family });
    if (!model || !model.path) {
      pushIssue({
        id: 'no-model', severity: 'error', category: '模型文件',
        title: `尚未选择与 ${adapter.name} 兼容的模型`,
        detail: altModel
          ? `自动检测到可用替代模型「${altModel.name}」，可切换后启动。`
          : `本地没有 ${adapter.modelFormats.join('/')} 格式的模型。请先在「模型中心」下载对应格式模型，或在运行页手动添加本地模型。`,
        evidence: `支持格式: ${adapter.modelFormats.join(', ')}`,
        autoFixable: Boolean(altModel), fixLabel: altModel ? `切换为 ${altModel.name}` : '需手动下载/选择模型',
        fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null
      });
    } else {
      if (!adapter.modelFormats.includes(model.format)) {
        const canSwitchLlamacpp = model.format === 'gguf' && id !== 'llamacpp';
        pushIssue({
          id: 'model-format', severity: 'error', category: '模型格式',
          title: `模型格式 ${model.format} 与 ${adapter.name} 不兼容`,
          detail: `${adapter.name} 仅支持 ${adapter.modelFormats.join('/')} 格式，当前选中的「${model.name}」为 ${model.format} 格式。` +
            (altModel ? `可自动切换为本地兼容模型「${altModel.name}」。` : (canSwitchLlamacpp ? 'GGUF 格式模型可直接使用 llama.cpp 引擎启动，点击下方按钮一键切换引擎并启动。' : '请到模型中心筛选下载对应格式的模型。')),
          evidence: model.path,
          autoFixable: Boolean(altModel), fixLabel: altModel ? `切换为兼容模型 ${altModel.name}` : '需手动更换模型或引擎',
          fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null,
          recommendedEngine: (!altModel && canSwitchLlamacpp) ? 'llamacpp' : undefined
        });
      }
      if (model.path && !fs.existsSync(model.path)) {
        pushIssue({
          id: 'model-path-missing', severity: 'error', category: '模型文件',
          title: '所选模型文件已移动或不存在',
          detail: `磁盘上找不到模型路径。${altModel ? `可自动切换到本地现存模型「${altModel.name}」。` : '请重新添加或下载模型。'}`,
          evidence: model.path,
          autoFixable: Boolean(altModel), fixLabel: altModel ? `切换到现存模型 ${altModel.name}` : '需手动处理',
          fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null
        });
      }
      const liveShard = model.path ? inspectShardSet(model) : { missingFiles: [], anomalousFiles: [] };
      const missingList = liveShard.missingFiles.length ? liveShard.missingFiles : (model.missingShards || []);
      if ((model.missing && missingList.length) || missingList.length) {
        pushIssue({
          id: 'model-shards-missing', severity: 'error', category: '模型文件',
          title: `模型缺少 ${missingList.length} 个分片文件`,
          detail: `多分片模型不完整（缺少如 ${missingList[0]}）。请重新下载完整分片${altModel ? `或切换为本地完整模型「${altModel.name}」` : '或换用完整模型'}。`,
          evidence: missingList.slice(0, 3).join(', '),
          autoFixable: Boolean(altModel), fixLabel: altModel ? `切换为完整模型 ${altModel.name}` : '需补齐分片',
          fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null
        });
      } else if (liveShard.anomalousFiles.length || (model.anomalousShards && model.anomalousShards.length)) {
        const anom = liveShard.anomalousFiles.length ? liveShard.anomalousFiles : model.anomalousShards;
        pushIssue({
          id: 'model-shards-corrupt', severity: 'error', category: '模型文件',
          title: '模型分片疑似未下载完整（体积严重异常）',
          detail: `检测到非末尾分片大小远小于正常分片，继续加载会在解析权重时失败。${altModel ? `可切换为本地完整且兼容的模型「${altModel.name}」。` : '请重新下载完整分片或手动更换模型。'}`,
          evidence: anom.slice(0, 3).join('; '),
          autoFixable: Boolean(altModel), fixLabel: altModel ? `切换为完整模型 ${altModel.name}` : '需重新下载完整分片',
          fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null
        });
      }
      if (!compatibleWithEngine(model, id)) {
        pushIssue({
          id: 'model-engine-compat', severity: 'error', category: '模型兼容性',
          title: `当前模型标记不适用于 ${adapter.name} 引擎`,
          detail: `模型「${model.name}」标记兼容引擎为 [${(model.compatibleEngines || []).join(', ')}]。${altModel ? `可切换为兼容模型「${altModel.name}」。` : '请切换引擎或选择其他模型。'}`,
          evidence: `compatibleEngines: ${(model.compatibleEngines || []).join(',')}`,
          autoFixable: Boolean(altModel), fixLabel: altModel ? `切换为兼容模型 ${altModel.name}` : '需手动切换模型',
          fix: altModel ? { type: 'switch-model', modelId: altModel.id } : null
        });
      }
    }

    // Flash Attention disabled together with quantized KV cache is rejected by llama.cpp at context creation.
    if (id === 'llamacpp' && String(launch.flashAttn).toLowerCase() === 'off') {
      const unquantKv = ['', 'f16', 'fp16', 'bf16'];
      const kvV = String(launch.kvV || 'f16').toLowerCase();
      if (!unquantKv.includes(kvV)) {
        pushIssue({
          id: 'fa-kv-quant-conflict', severity: 'error', category: '启动参数冲突',
          title: `已关闭 Flash Attention，但 V 缓存量化为 ${launch.kvV}（llama.cpp 拒绝启动）`,
          detail: 'llama.cpp 规定量化 V 缓存必须配合 Flash Attention 使用。可一键开启 Flash Attention（推荐，速度更快），或手动把 KV 类型改为 f16。',
          evidence: `flashAttn=${launch.flashAttn}, kvV=${launch.kvV}`,
          autoFixable: true, fixLabel: '开启 Flash Attention（保留量化 KV）',
          fix: { type: 'launch-patch', patch: { flashAttn: 'on' } }
        });
      }
    }

    // 2.5 Multimodal mmproj path pre-check (previously missing mmproj was silently ignored)
    if (id === 'llamacpp' && launch.vision !== 'off' && launch.mmprojPath && !fs.existsSync(launch.mmprojPath)) {
      const fallbackMm = findModelVisionPath(model);
      const useFallback = Boolean(fallbackMm && fallbackMm !== launch.mmprojPath);
      pushIssue({
        id: 'mmproj-missing', severity: 'error', category: '多模态视觉',
        title: '视觉投影 mmproj 文件路径无效或已被移动',
        detail: '原路径下找不到 mmproj 文件。若不修复，引擎将静默忽略视觉投影并以纯文本模式启动。' + (useFallback ? `检测到当前模型同目录存在可用投影文件，可一键改用它。` : '可清空无效路径改为纯文本运行，或手动选择正确的 mmproj 文件。'),
        evidence: launch.mmprojPath,
        autoFixable: true, fixLabel: useFallback ? '自动关联同目录可用 mmproj 投影' : '清空无效 mmproj 并以纯文本启动',
        fix: { type: 'launch-patch', patch: useFallback ? { mmprojPath: fallbackMm, vision: 'auto' } : { mmprojPath: '', vision: 'off' } }
      });
    }

    // 3. GPU / hardware pre-checks
    const gpus = (hw && hw.gpus) || [];
    const curVar = ecfg.variant || ecfg.cudaVariant || adapter.defaultVariant;
    const effVar = adapter.resolveVariant ? adapter.resolveVariant(curVar, hw) : curVar;
    const rawGpuIds = String(launch.gpuIds || '').trim();
    const parsedGpuIds = parseGpuIds(rawGpuIds);
    const invalidGpuIndices = parsedGpuIds.filter(i => gpus.length && !gpus.some(g => g.index === i));
    if (rawGpuIds && (parsedGpuIds.length === 0 || invalidGpuIndices.length)) {
      const bestG = gpus.slice().sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0))[0];
      const bestIdx = bestG ? bestG.index : 0;
      pushIssue({
        id: 'gpu-index-invalid', severity: 'error', category: '显卡选择',
        title: `指定的 GPU 编号无效或本机不存在（${rawGpuIds}）`,
        detail: `本机可用 GPU 编号为 [${gpus.map(g => g.index).join(', ')}]。自动绑定到主显卡 GPU ${bestIdx} 后重试。`,
        evidence: `gpuIds=${rawGpuIds}`,
        autoFixable: Boolean(gpus.length), fixLabel: `绑定到可用显卡 GPU ${bestIdx}`,
        fix: { type: 'launch-patch', patch: { gpuIds: String(bestIdx), gpu: String(bestIdx), device: String(bestIdx) } }
      });
    }
    const selectedIds = parsedGpuIds.length
      ? parsedGpuIds
      : (id === 'seppia' || id === 'llamacpp' ? parseGpuIds(launch.device) : parseGpuIds(launch.gpu || launch.device));
    const fallbackIdx = id === 'seppia'
      ? (Number.isInteger(Number(launch.device)) && launch.device !== '' && launch.device !== null ? Number(launch.device) : (hw.bestGpuIndex || 0))
      : (gpus[0] ? gpus[0].index : 0);
    const targetGpus = selectedIds.length
      ? gpus.filter(g => selectedIds.includes(g.index))
      : gpus.filter(g => g.index === fallbackIdx);

    let sm75Cuda13Block = false;
    if (id === 'llamacpp') {
      const ccOfG = (g) => parseFloat(g.computeCap) || (parseFloat(String(g.smCode || '').replace('sm_', '')) / 10 || 0);
      const binVar = llamaBinaryVariantOf(ecfg, exePath, effVar);
      const sm75Targets = targetGpus.filter(g => { const cc = ccOfG(g); return cc >= 7 && cc < 8.0; });
      if (sm75Targets.length && binVar === 'cuda13') {
        sm75Cuda13Block = true;
        const targetBackend = llamaInstalledBackendVariant(ecfg);
        const hasInstalledBackend = targetBackend === 'cuda12' || (Array.isArray(ecfg.versions) && ecfg.versions.some(v => v && v.binaryPath && fs.existsSync(v.binaryPath) && (v.variant === 'vulkan' || (!v.variant || v.variant === 'auto') && /vulkan/i.test(`${v.versionDir || ''} ${v.binaryPath}`))));
        pushIssue({
          id: 'llamacpp-cuda13-sm75', severity: 'error', category: '显卡架构',
          title: `当前 CUDA 13 构建无法在 ${sm75Targets.map(g => g.name).join('、')} (sm_75) 上运行（会触发 PTX 崩溃）`,
          detail: `实测 CUDA 13.5 构建在 sm_75 显卡上因 PTX 工具链版本高于驱动支持（如驱动 CUDA 13.4 vs 构建 13.5）而报 "the provided PTX was compiled with an unsupported toolchain" 并以 SIGABRT 退出。${hasInstalledBackend ? `本机已安装 ${targetBackend.toUpperCase()} 构建，可一键切换。` : `可一键在线部署轻量 Vulkan 构建（约 28MB）或手动指定兼容显卡 GPU 0。`}`,
          evidence: `exe=${exePath || ''}; target=${sm75Targets.map(g => 'GPU' + g.index + ' ' + (g.smCode || '')).join(',')}`,
          autoFixable: true, fixLabel: `切换 llama.cpp 到 ${targetBackend === 'cuda12' ? 'CUDA 12' : 'Vulkan'} 构建`,
          fix: { type: 'llamacpp-backend-for-gpu', variant: targetBackend }
        });
      }
    }

    const badGpus = targetGpus.filter(g => gpuCompatForEngine(id, g, id === 'basalt' && effVar !== 'auto' ? effVar : undefined).level === 'bad');
    if (badGpus.length) {
      const altGpu = gpus.filter(g => !badGpus.includes(g) && gpuCompatForEngine(id, g, id === 'basalt' && effVar !== 'auto' ? effVar : undefined).level === 'ok')
        .sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0))[0];
      if (altGpu) {
        pushIssue({
          id: 'gpu-arch-mismatch', severity: 'error', category: '显卡架构',
          title: `所选显卡 ${badGpus.map(g => g.name).join('、')} (${badGpus.map(g => g.smCode).join('/')}) 不被当前引擎/变体支持`,
          detail: `检测到同机另一张显卡 ${altGpu.name}（${altGpu.smCode}）与该引擎匹配，可一键切换目标显卡到 GPU ${altGpu.index}（无需重新下载引擎）。`,
          evidence: badGpus.map(g => `GPU ${g.index} ${g.name} ${g.smCode}`).join('; '),
          autoFixable: true, fixLabel: `切换到 ${altGpu.name} (GPU ${altGpu.index})`,
          fix: { type: 'switch-gpu', gpuIds: String(altGpu.index) }
        });
      } else if (id === 'basalt' && adapter.recommendedVariantForHw && gpus.some(g => gpuCompatForEngine('basalt', g, 'win-x64-ampere').level === 'ok' || gpuCompatForEngine('basalt', g, 'win-x64').level === 'ok' || gpuCompatForEngine('basalt', g, 'win-x64-ada').level === 'ok')) {
        const rec = adapter.recommendedVariantForHw(hw);
        pushIssue({
          id: 'basalt-variant-mismatch', severity: 'error', category: '显卡架构',
          title: `当前 Basalt 变体（${effVar}）与显卡架构不匹配`,
          detail: `按本机显卡自动匹配推荐变体为 ${rec}。修复将切换 Basalt 变体并在线部署对应安装包后重试。`,
          evidence: `当前变体: ${curVar} (${effVar})`,
          autoFixable: true, fixLabel: `切换并部署推荐变体 ${rec}`,
          fix: { type: 'switch-basalt-variant', variant: rec }
        });
      } else if (id === 'llamacpp') {
        pushIssue({
          id: 'llama-cpu-fallback', severity: 'warn', category: '显卡加速',
          title: '所选 GPU 无法用于当前 llama.cpp 后端，可回退纯 CPU 运行',
          detail: '将 GPU 卸载层数 (-ngl) 设为 0 并清除显卡绑定，使用纯 CPU 方式启动模型（速度较慢但最通用）。',
          evidence: badGpus.map(g => g.name).join(', '),
          autoFixable: true, fixLabel: '回退为纯 CPU 推理参数',
          fix: { type: 'cpu-fallback' }
        });
      }
    }

    // Basalt Python venv / cuBLAS pre-check (only when engine installed and not already flagged as fatal)
    if (id === 'basalt' && exePath && fs.existsSync(exePath)) {
      const isWin = process.platform === 'win32';
      const root = this.engineHub.findBasaltRoot(exePath);
      const venvPy = isWin
        ? path.join(root, '.venv', 'Scripts', 'python.exe')
        : path.join(root, '.venv', 'bin', 'python');
      if (!fs.existsSync(venvPy)) {
        pushIssue({
          id: 'python-venv-pre', severity: 'warn', category: 'Python 环境',
          title: '未检测到 Basalt 的 .venv Python 虚拟环境',
          detail: 'Basalt serve 模式依赖源码树下的 Python 环境运行服务与专家调度。部署时已尝试自动初始化，也可在此一键补齐。',
          evidence: venvPy,
          autoFixable: true, fixLabel: '使用 uv 初始化 Basalt Python 环境',
          fix: { type: 'fix-python-env' }
        });
      }
      const binDir = path.dirname(exePath);
      const ldDirs = String(process.env.LD_LIBRARY_PATH || '').split(':').filter(Boolean);
      const hasCublas = isWin
        ? fs.existsSync(path.join(binDir, 'cublas64_13.dll'))
        : (fs.existsSync(path.join(binDir, 'libcublas.so.13')) || fs.existsSync(path.join(binDir, 'libcublas.so')) || fs.existsSync('/usr/local/cuda/lib64/libcublas.so.13') || fs.existsSync('/usr/lib/x86_64-linux-gnu/libcublas.so.13') || ldDirs.some(d => fs.existsSync(path.join(d, 'libcublas.so.13'))));
      if (!hasCublas) {
        pushIssue({
          id: 'cublas-pre', severity: 'error', category: isWin ? '运行库 DLL' : '运行库 .so',
          title: isWin ? 'basalt.exe 同级目录未找到 cublas64_13.dll' : '未找到 Basalt 所需的 libcublas.so.13',
          detail: isWin
            ? '若系统 PATH 中也无 cuBLAS 13，启动将报 DLL 缺失。可预下载 cuBLAS 13 DLL 到引擎目录；3060 整合包默认已内置此项。'
            : '启动会因 dlopen libcublas.so.13 失败而退出。可点击右侧按钮下载 cuBLAS 13 到 bin 目录（启动器已自动配置 LD_LIBRARY_PATH）。',
          evidence: path.join(binDir, isWin ? 'cublas64_13.dll' : 'libcublas.so.13'),
          autoFixable: true, fixLabel: '下载并放置 cuBLAS 13',
          fix: { type: 'fetch-cublas' }
        });
      }
    }

    if (id === 'llamacpp' && !sm75Cuda13Block && !selectedIds.length && effVar.startsWith('cuda') && String(launch.gpuLayers || '99') !== '0') {
      const ccOf = (g) => parseFloat(g.computeCap) || (parseFloat(String(g.smCode || '').replace('sm_', '')) / 10 || 0);
      if (gpus.some(g => ccOf(g) < 8.0) && gpus.some(g => ccOf(g) >= 8.0)) {
        const target = gpus.filter(g => ccOf(g) >= 8.0).sort((a, b) => (b.vramFreeMiB || 0) - (a.vramFreeMiB || 0))[0];
        pushIssue({
          id: 'cuda-ptx-risk', severity: 'warn', category: '显卡架构',
          title: '混插不同代际 NVIDIA 显卡（含 sm_75 与 sm_80+），CUDA 构建需注意隔离',
          detail: `新版 llama.cpp 启动命令已自动通过 CUDA_VISIBLE_DEVICES 隔离到 GPU ${target ? target.index : 0} 防止 PTX 工具链崩溃；也可点此把显卡绑定持久写入启动参数。`,
          evidence: gpus.map(g => `GPU ${g.index} ${g.smCode || ''}`).join('; '),
          autoFixable: Boolean(target), fixLabel: target ? `固定绑定到兼容显卡 GPU ${target.index}` : '自动绑定兼容显卡',
          fix: { type: 'auto-ptx-gpu' }
        });
      }
    }

    // Basalt model-specific KV whitelist pre-check (e.g. k8v4 offered in dropdown but rejected by Muse-Glimmer)
    if (id === 'basalt' && model && launch.kv) {
      const isMuse = model.family === 'muse' || /glimmer/i.test(String(model.name || '') + String(model.path || ''));
      if (isMuse && ['k8v4', 'k8v5', 'k8v8', 'q4_0', 'q8_0'].includes(String(launch.kv))) {
        pushIssue({
          id: 'basalt-kv-model-mismatch', severity: 'error', category: 'KV 格式兼容性',
          title: `当前模型不支持 KV 格式 ${launch.kv}（Muse-Glimmer 支持 fp16/fp8/int8/nvfp4/zha）`,
          detail: `模型「${model.name}」会拒绝 KV=${launch.kv}。可改为该模型支持的 nvfp4（显存占用低）或 int8 后重试。`,
          evidence: `kv=${launch.kv}`,
          autoFixable: true, fixLabel: '将 KV 改为 nvfp4',
          fix: { type: 'launch-patch', patch: { kv: 'nvfp4' } }
        });
      }
    }

    if (id === 'strata' && exePath && fs.existsSync(exePath) && model && adapter.modelFormats.includes(model.format)) {
      try {
        const m = matchStrataFamily(model);
        const route = await resolveStrataRoute({ exePath, model, launch, hw });
        if (launch.strataFamily && launch.strataFamily !== 'auto' && launch.strataFamily !== m.family) {
          pushIssue({
            id: 'strata-family-mismatch', severity: 'warn', category: '引擎路由',
            title: `手动指定的 Strata family (${launch.strataFamily}) 与当前模型匹配结果 (${m.family}) 不一致`,
            detail: `模型「${model.name}」推荐路由为 ${m.label}。若手动指定是有意为之可忽略；否则可一键恢复自动匹配。`,
            evidence: `手动: ${launch.strataFamily} / 自动: ${m.family} (${m.modelSize || '-'})`,
            autoFixable: true, fixLabel: `恢复按模型自动匹配 (${m.shortLabel})`,
            fix: { type: 'strata-route', family: m.family, modelSize: m.modelSize || '' }
          });
        }
        const ov = await getComponentsOverview(exePath);
        if (!componentInstalledInOverview(ov, route)) {
          pushIssue({
            id: 'strata-engine-missing-pre', severity: 'error', category: '引擎组件',
            title: `当前模型「${model.name}」需要的 Strata 引擎组件 ${route.component} 尚未安装`,
            detail: `已匹配路由 ${route.label}（--family ${route.family}${route.modelSize ? ' --model ' + route.modelSize : ''}）。该专用引擎未安装时直接启动必然失败；可在此一键下载安装（UDMAX 下载器走系统代理并校验 SHA-256 与官方签名）。`,
            evidence: `components_dir: ${ov.componentsDir || '-'} / component: ${route.component}`,
            autoFixable: true, fixLabel: `自动安装 ${route.component} 引擎组件`,
            fix: { type: 'strata-install-engine' }
          });
        }
      } catch (_) { /* component overview unavailable offline: skip pre-check */ }
    }

    // Strata native .strata pack tier pre-check: modelSize must match the pack tier (Compact/Balanced/Ultra).
    if (id === 'strata' && model && (model.format === 'strata' || String(model.path || '').toLowerCase().endsWith('.strata'))) {
      const packTier = extractQuantSize(model.path || model.name || '');
      const curSize = String(launch.modelSize || 'auto').trim();
      if (packTier && curSize.toLowerCase() !== 'auto' && curSize.toLowerCase() !== packTier.toLowerCase()) {
        pushIssue({
          id: 'strata-pack-tier-mismatch', severity: 'error', category: '模型路由/规格',
          title: `.strata 原生包档位应为 ${packTier}，当前却配置了 ${curSize}`,
          detail: '把 .strata 包按其它预设规格（尤其是 IQ3_S / UD-IQ4_XS 等 GGUF 档位）传给 Strata 会导致引擎去目录里寻找不存在的 GGUF 分片并以退出码 6 失败。将 modelSize 对齐为包自身档位即可。',
          evidence: `modelSize=${curSize} → ${packTier} (${path.basename(String(model.path || ''))})`,
          autoFixable: true, fixLabel: `将规格修正为原生档位 ${packTier}`,
          fix: { type: 'launch-patch', patch: { modelSize: 'auto' } }
        });
      }
    }

    // Strata GGUF vision pre-check: without a nearby mmproj, Strata starts WITHOUT vision encoder (images fail HTTP 400).
    if (id === 'strata' && model && launch.vision && launch.vision !== 'off' && model.format !== 'strata' && !/\.strata$/i.test(String(model.path || ''))) {
      if (!findModelVisionPath(model)) {
        pushIssue({
          id: 'strata-vision-sidecar-missing', severity: 'error', category: '多模态视觉',
          title: '已开启 Strata 视觉，但模型目录缺少 mmproj 视觉投影（带图请求会报 HTTP 400）',
          detail: '实测该情况下 Strata 只启动纯文本模型而不加载视觉编码器，发送图片返回 "this server was started without the vision encoder"。可一键关闭视觉保证文本对话可用，或改用同目录自带 mmproj 的 GGUF 模型。',
          evidence: `vision=${launch.vision}; dir=${path.dirname(String(model.path || ''))}`,
          autoFixable: true, fixLabel: '关闭视觉（vision=off）以恢复文本对话',
          fix: { type: 'launch-patch', patch: { vision: 'off' } }
        });
      }
    }

    // GGUF model must never be assigned a native .strata pack tier (Compact/Balanced/Ultra), else Strata ignores --model-path.
    if (id === 'strata' && model && model.format !== 'strata' && !String(model.path || '').toLowerCase().endsWith('.strata')) {
      const curSize = String(launch.modelSize || 'auto').trim();
      if (/^(Compact|Balanced|Ultra)$/i.test(curSize)) {
        pushIssue({
          id: 'strata-pack-tier-on-gguf', severity: 'error', category: '模型路由/规格',
          title: `GGUF 模型被指定了原生 .strata 包档位 ${curSize}（会导致退出码 6 找不到文件）`,
          detail: `Strata 收到 --model ${curSize} 时会去模型目录寻找 ${curSize}.strata 原生包而忽略 GGUF 文件。恢复为 auto 即可按 GGUF 量化自动匹配合法构建。`,
          evidence: `modelSize=${curSize}; file=${path.basename(String(model.path || ''))}`,
          autoFixable: true, fixLabel: '将模型构建规格恢复为 auto',
          fix: { type: 'launch-patch', patch: { modelSize: 'auto' } }
        });
      }
    }

    // 4. Port pre-check (skip if our own instance currently serving on it)
    const port = Number(launch.port) || adapter.defaultPort || 8080;
    if (!(inst && (inst.state === 'running' || inst.state === 'starting'))) {
      const free = await isPortFree(port, launch.host);
      if (!free) {
        const nextPort = await findFreePort(port, launch.host);
        pushIssue({
          id: 'port-busy-pre', severity: 'error', category: '网络端口',
          title: `端口 ${port} 当前已被其他进程占用`,
          detail: `启动前检测到本机端口 ${port} 无法绑定。为保护其他程序，UDMAX 不会结束占用进程，而是为本次服务更换空闲端口${nextPort ? ' ' + nextPort : ''}。`,
          evidence: `端口 ${port} bind 失败`,
          autoFixable: Boolean(nextPort), fixLabel: nextPort ? `改用空闲端口 ${nextPort}` : '端口自动重分配',
          fix: nextPort ? { type: 'change-port', port: nextPort } : { type: 'change-port' }
        });
      }
    }

    // 5. Log pattern checks (skip for a healthy ready instance: logs from transient warmup/fallback are not failures)
    const healthyRunning = state === 'running' && inst && inst.ready;
    const logIssues = healthyRunning ? [] : detectLogIssues({
      engineId: id, logText: recentLogs + '\n' + lastError, launch, adapter,
      findAltModel: () => altModel
    });
    for (const li of logIssues) {
      const dupKey = li.id === 'port-busy-log' && byId.has('port-busy-pre') ? 'port-busy-pre'
        : (li.id.startsWith('model-') && (byId.has('model-path-missing') || byId.has('no-model')) ? Array.from(byId.keys()).find(k => k === 'model-path-missing' || k === 'no-model')
        : (li.id === 'python-env-log' && byId.has('python-venv-pre') ? 'python-venv-pre'
        : (li.id === 'cublas-log' && byId.has('cublas-pre') ? 'cublas-pre'
        : (li.id === 'gpu-arch-log' && byId.has('gpu-arch-mismatch') ? 'gpu-arch-mismatch' : null))));
      if (dupKey) {
        const existing = byId.get(dupKey);
        existing.evidence = existing.evidence ? `${existing.evidence}\n${li.evidence}` : li.evidence;
        existing.severity = 'error';
        if (!existing.autoFixable && li.autoFixable) {
          existing.autoFixable = true; existing.fix = li.fix; existing.fixLabel = li.fixLabel;
        }
      } else {
        pushIssue(li);
      }
    }

    // 6. Generic fallback when failed and no auto-fixable error issue found
    if (state === 'error' && !issues.some(i => i.severity === 'error')) {
      pushIssue({
        id: 'generic-crash', severity: 'warn', category: '综合自检',
        title: lastError ? `引擎报告失败：${lastError}` : '引擎启动失败（未命中特定错误特征）',
        detail: '自检未发现明确的端口、架构或缺失文件错误。推荐执行保守内存参数降级（降低上下文/KV 精度/预留保护）后重试一次。',
        evidence: (inst && inst.modelName) ? `上次模型: ${inst.modelName}` : '',
        autoFixable: true, fixLabel: '应用保守显存配置并清理附加参数重试',
        fix: { type: 'memory-relief-plus-clean' }
      });
    }

    // Extra Args risk note if non-empty and no specific flag matched
    if (launch.extraArgs && !byId.has('unknown-flag-extra') && state === 'error' && byId.has('generic-crash')) {
      byId.get('generic-crash').detail += ' 修复时会同时清空自定义附加参数以排除隐藏的不兼容参数。';
    }

    if (id === 'seppia' && model && ((model.family === 'muse') || /glimmer/i.test(String(model.name || model.path)))) {
      for (const iss of issues) {
        if ((iss.id === 'oom' || iss.id === 'generic-crash' || iss.id === 'memory-relief') && !iss.recommendedEngine) {
          iss.recommendedEngine = 'llamacpp';
          iss.detail += ' 提示：Muse-Glimmer 稠密 30B 在 Seppia 上显存放置受限，若降显存后仍失败，可直接点击下方按钮切换到已验证兼容的 llama.cpp 启动。';
        }
      }
    }

    // Sort: error first then warn, preserve priority
    issues.sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1));
    const autoCount = issues.filter(i => i.autoFixable).length;
    const logTail = recentLogs.split('\n').filter(Boolean).slice(-30).join('\n');
    return {
      ok: true, engineId: id, state, ready: Boolean(inst && inst.ready), lastError,
      issues, autoCount, hasAutoFix: autoCount > 0,
      logTail, checkedAt: Date.now(),
      summary: issues.length
        ? `自检完成：发现 ${issues.filter(i => i.severity === 'error').length} 项关键问题、${issues.filter(i => i.severity !== 'error').length} 项提示，其中 ${autoCount} 项支持一键自动修复。`
        : (state === 'error' ? '自检未发现可自动修复的典型错误，请展开日志尾部查看详情。' : '自检通过：端口、模型文件、显卡架构、Python 环境与运行库均未见异常。')
    };
  }

  async applyFix(issue, ctx) {
    const { store, engineHub } = this;
    const id = ctx.engineId;
    const fix = issue.fix;
    if (!fix || !fix.type) return '已跳过（无自动执行动作）';
    const type = fix.type;
    const mergeLaunch = (patch) => {
      ctx.launchPatch = Object.assign(ctx.launchPatch, patch);
      const cur = getLaunchForEngine(store.get(), id);
      ctx.launch = Object.assign({}, cur, ctx.launchPatch);
    };

    if (type === 'deploy-engine') {
      const r = await engineHub.deployOnline({
        engineId: id, version: 'latest', variant: fix.variant || undefined,
        hw: await this.getHardware(false)
      });
      return `引擎在线部署完成（版本 ${r.version || 'latest'}）`;
    }
    if (type === 'switch-basalt-variant') {
      engineHub.updateConfig('basalt', { variant: fix.variant });
      const r = await engineHub.deployOnline({
        engineId: 'basalt', version: 'latest', variant: fix.variant,
        hw: await this.getHardware(false)
      });
      return `Basalt 已切换并部署变体 ${fix.variant}（版本 ${r.version || ''}）`;
    }
    if (type === 'fix-python-env') {
      await engineHub.ensureBasaltEnv(null, {
        bestEffort: false,
        log: (m) => this.progress(id, { status: 'running', message: m })
      });
      return 'Basalt .venv 与 Python 依赖初始化完成';
    }
    if (type === 'fetch-cublas') {
      const r = await engineHub.fetchCublas('basalt');
      return `cuBLAS DLL 已放置到 ${r.dir}（${(r.files || []).join(', ')}）`;
    }
    if (type === 'llamacpp-backend-for-gpu') {
      const ecNow = getEngineConfig(store.get(), id);
      const targetVar = llamaInstalledBackendVariant(ecNow, fix.variant);
      const vers = Array.isArray(ecNow.versions) ? ecNow.versions : [];
      const installedHit = vers.some(v => v && v.binaryPath && fs.existsSync(v.binaryPath) && (
        v.variant === targetVar || ((!v.variant || v.variant === 'auto') && new RegExp(targetVar === 'vulkan' ? 'vulkan' : `cuda[-_.]?${targetVar.slice(4)}`, 'i').test(`${v.versionDir || ''} ${v.binaryPath}`))
      ));
      if (installedHit && typeof engineHub.applyVariantSelection === 'function') {
        engineHub.applyVariantSelection(id, targetVar);
        engineHub.updateConfig(id, { variant: targetVar });
      } else {
        const r = await engineHub.deployOnline({
          engineId: id, version: 'latest', variant: targetVar,
          hw: await this.getHardware(false)
        });
        if (r && r.binaryPath) engineHub.updateConfig(id, { variant: targetVar, binaryPath: r.binaryPath });
      }
      mergeLaunch({ variant: targetVar });
      return `llama.cpp 已切换到兼容后端 ${targetVar.toUpperCase()} 构建（解决 sm_75 显卡 PTX 工具链崩溃）`;
    }
    if (type === 'switch-gpu') {
      const ids = String(fix.gpuIds);
      const first = ids.split(',')[0];
      mergeLaunch({ gpuIds: ids, gpu: ids, device: first });
      return `已切换目标显卡到 GPU ${ids}`;
    }
    if (type === 'auto-ptx-gpu') {
      const hw = await this.getHardware(false);
      const ccOf = (g) => parseFloat(g.computeCap) || (parseFloat(String(g.smCode || '').replace('sm_', '')) / 10 || 0);
      const okGpus = ((hw && hw.gpus) || []).filter(g => ccOf(g) >= 8.0).sort((a, b) => (b.vramFreeMiB || 0) - (a.vramFreeMiB || 0));
      if (!okGpus.length) throw new Error('未找到 sm_80+ 兼容显卡可绑定');
      const g = okGpus[0];
      mergeLaunch({ gpuIds: String(g.index), gpu: String(g.index), device: String(g.index) });
      return `已绑定并隔离到兼容显卡 GPU ${g.index} (${g.name || ''})`;
    }
    if (type === 'strata-route') {
      const cfgNow = store.get();
      const mdl = (fix.model && typeof fix.model === 'object') ? fix.model
        : ((cfgNow.models || []).find(m => m.id === (ctx.modelId || cfgNow.activeModelId)) || this.serverManager.resolveModelFor(cfgNow, id, ctx.modelId));
      const m = matchStrataFamily(mdl || {});
      const targetFam = fix.family || m.family || 'auto';
      const candSize = fix.modelSize !== undefined && fix.modelSize !== '' ? fix.modelSize : 'auto';
      const exePath = this.engineHub.resolveExe(cfgNow, 'strata');
      const curL = getLaunchForEngine(cfgNow, id);
      const r = await resolveStrataRoute({
        exePath,
        model: mdl || {},
        launch: Object.assign({}, curL, { strataFamily: targetFam, modelSize: candSize }),
        hw: await this.getHardware(false)
      });
      // Persist 'auto' so changing models later never reuses a frozen family/modelSize; the adapter resolves
      // the concrete family/modelSize dynamically from the current model at every launch.
      mergeLaunch({
        strataFamily: 'auto',
        modelSize: 'auto',
        strataEngineBuild: 'auto',
        strataBackendBuild: 'auto',
        restartExisting: true
      });
      return `已恢复按模型自动匹配 Strata 路由（本次匹配 --family ${r.family || 'auto'}${r.modelSize ? ' --model ' + r.modelSize : ''}，持久配置保持 auto）`;
    }
    if (type === 'strata-install-engine') {
      const exePath = engineHub.resolveExe(store.get(), 'strata');
      if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 Strata 启动器，请先部署或导入 Strata');
      const cfgNow = store.get();
      const mdl = (cfgNow.models || []).find(m => m.id === (ctx.modelId || cfgNow.activeModelId)) || this.serverManager.resolveModelFor(cfgNow, 'strata', ctx.modelId);
      const curLaunch = getLaunchForEngine(cfgNow, 'strata');
      const route = await resolveStrataRoute({ exePath, model: mdl, launch: curLaunch });
      const hw = await this.getHardware(false);
      mergeLaunch({ strataFamily: 'auto', modelSize: 'auto', restartExisting: true });
      const res = await ensureStrataEngine({
        exePath, route, store, hw, config: cfgNow,
        emit: (p) => this.emit('strata-engine-progress', Object.assign({ family: route.family, component: route.component }, p))
      });
      return res.alreadyInstalled
        ? `所需 Strata 引擎组件 ${route.component} 已安装就绪`
        : `已下载并安装 ${route.component} ${res.version || ''} 引擎组件`;
    }
    if (type === 'switch-model') {
      ctx.modelId = fix.modelId;
      store.update({ activeModelId: fix.modelId });
      return `已切换目标模型 (ID: ${fix.modelId})`;
    }
    if (type === 'memory-relief' || type === 'memory-relief-plus-clean') {
      const cfgNow = store.get();
      const mdl = (cfgNow.models || []).find(m => m.id === (ctx.modelId || cfgNow.activeModelId))
        || this.serverManager.resolveModelFor(cfgNow, id, ctx.modelId);
      const patch = computeMemoryReliefPatch(id, ctx.launch, await this.getHardware(false), parseGpuIds(ctx.launchPatch.gpuIds || ctx.launch.gpuIds), mdl);
      const nextPatch = type === 'memory-relief-plus-clean'
        ? Object.assign({}, patch, { extraArgs: keepMoeExtraFlags(ctx.launch.extraArgs) })
        : patch;
      mergeLaunch(nextPatch);
      const suffix = type === 'memory-relief-plus-clean' ? '（并清理附加参数）' : '';
      return `已写入保守显存参数${suffix}：` + Object.entries(nextPatch).map(([k, v]) => `${k}=${v}`).join('，');
    }
    if (type === 'cpu-fallback') {
      mergeLaunch({ gpuLayers: '0', gpuIds: '', device: '' });
      return '已切换 llama.cpp 为纯 CPU 模式 (-ngl 0)';
    }
    if (type === 'change-port') {
      let p = fix.port || await findFreePort(Number(ctx.launch.port) || 8080, ctx.launch.host);
      if (p && !(await isPortFree(p, ctx.launch.host))) p = await findFreePort(Number(ctx.launch.port) || 8080, ctx.launch.host);
      if (!p) throw new Error('未找到可用空闲端口');
      mergeLaunch({ port: p });
      return `服务端口已更换为 ${p}`;
    }
    if (type === 'clean-extra-args') {
      const nextExtra = fix.flags && fix.flags.length ? removeFlagsFromExtra(ctx.launch.extraArgs, fix.flags) : '';
      mergeLaunch({ extraArgs: nextExtra });
      return `附加参数已清理为: ${nextExtra || '(空)'}`;
    }
    if (type === 'launch-patch') {
      mergeLaunch(fix.patch || {});
      return '已更新兼容参数：' + Object.entries(fix.patch || {}).map(([k, v]) => `${k}=${v}`).join('，');
    }
    if (type === 'restore-launch') {
      const def = id === 'seppia' ? DEFAULT_CONFIG.launch : (DEFAULT_CONFIG.engineLaunch[id] || {});
      const cur = getLaunchForEngine(store.get(), id);
      const keep = {
        host: cur.host, port: cur.port, apiKey: cur.apiKey || '',
        gpuIds: cur.gpuIds || '', gpu: cur.gpu || '', device: cur.device || ''
      };
      if (id === 'llamacpp') {
        const moeExtra = keepMoeExtraFlags(cur.extraArgs);
        if (moeExtra) keep.extraArgs = moeExtra;
        if (cur.mmprojPath && !(fix && fix.dropVision)) { keep.mmprojPath = cur.mmprojPath; keep.vision = cur.vision; }
      }
      if (id === 'seppia' && cur.vramBudget) keep.vramBudget = cur.vramBudget;
      mergeLaunch(Object.assign({}, def, keep));
      return '已恢复默认启动参数（保留端口、API Key、显卡与 MoE 卸载等关键配置）';
    }
    if (type === 'auto-arch-remedy') {
      const hw = await this.getHardware(false);
      const gpus = (hw && hw.gpus) || [];
      const curVar = getEngineConfig(store.get(), id).variant;
      const effVar = id === 'basalt' && adapterResolveVariant(id, curVar, hw);
      const okGpu = gpus.filter(g => gpuCompatForEngine(id, g, id === 'basalt' && effVar !== 'auto' ? effVar : undefined).level === 'ok')
        .sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0))[0];
      if (okGpu) {
        return this.applyFix({ fix: { type: 'switch-gpu', gpuIds: String(okGpu.index) } }, ctx);
      }
      if (id === 'basalt' && adapterResolveAdapter(id).recommendedVariantForHw) {
        const rec = adapterResolveAdapter(id).recommendedVariantForHw(hw);
        return this.applyFix({ fix: { type: 'switch-basalt-variant', variant: rec } }, ctx);
      }
      if (id === 'llamacpp') return this.applyFix({ fix: { type: 'cpu-fallback' } }, ctx);
      throw new Error('未找到架构兼容的替代显卡');
    }
    if (type === 'retry-only') return '已准备直接重试（复用断点续传与缓存）';
    throw new Error('未知修复动作: ' + type);
  }

  _fixGroup(issue) {
    const fix = issue.fix || {};
    const t = fix.type;
    if (issue.id === 'basalt-keep-ctx-no-spec') return 'ctx-strategy';
    if (t === 'memory-relief' || t === 'memory-relief-plus-clean' || t === 'restore-launch') return 'ctx-strategy';
    if (t === 'clean-extra-args') return 'extra-args';
    if (t === 'launch-patch') {
      const keys = Object.keys(fix.patch || {});
      if (keys.some(k => k === 'ctx' || k === 'maxContext' || k === 'context')) return 'ctx-strategy';
      if (keys.includes('extraArgs')) return 'extra-args';
      return 'patch:' + keys.sort().join(',');
    }
    return 'type:' + t;
  }

  _isNoopFix(issue, launch) {
    if (issue.id === 'strata-restart-refused' || issue.fix?.type === 'llamacpp-backend-for-gpu') return false;
    const fix = issue.fix || {};
    if (fix.type === 'launch-patch') {
      const patch = fix.patch || {};
      const keys = Object.keys(patch);
      return keys.length > 0 && keys.every(k => String(launch[k] === undefined || launch[k] === null ? '' : launch[k]) === String(patch[k]));
    }
    if (fix.type === 'clean-extra-args') {
      const nextExtra = fix.flags && fix.flags.length ? removeFlagsFromExtra(launch.extraArgs, fix.flags) : '';
      return nextExtra === String(launch.extraArgs || '');
    }
    if (fix.type === 'change-port' && fix.port) return Number(launch.port) === Number(fix.port);
    return false;
  }

  async autoRepair({ engineId, modelId, issueIds, autoRetry = true, verifyWindowMs = 180000, launchOverrides } = {}) {
    const cfg0 = this.store.get();
    const id = engineId || cfg0.activeEngineId || 'seppia';
    if (this.activeRepairs.get(id)) throw new Error(`${id} 正在执行自动修复，请勿重复点击`);
    if (Array.isArray(issueIds) && issueIds.length === 0) {
      // Early return before persisting launchOverrides so "取消全部勾选" has zero side effects.
      const emptyDiag = await this.diagnose({ engineId: id, modelId: modelId || '' });
      return {
        ok: true, repaired: false, ready: false, starting: false, applied: false, attempts: 0, steps: [],
        remainingIssues: emptyDiag.issues, lastDiag: emptyDiag,
        message: '未勾选任何修复项（已全部取消勾选），未修改配置也未重启服务。'
      };
    }
    this.activeRepairs.set(id, true);
    const steps = [];
    const appliedIssueCount = {};
    const appliedTypeCount = {};
    let curModelId = modelId || '';
    const explicitSelection = Array.isArray(issueIds);

    if (launchOverrides && typeof launchOverrides === 'object' && Object.keys(launchOverrides).length) {
      this.store.updateEngineLaunch(id, launchOverrides);
    }

    const runStep = (round, title, fn) => {
      this.progress(id, { round, status: 'running', message: title });
      return Promise.resolve().then(fn).then(
        (detail) => {
          steps.push({ round, title, status: 'ok', detail: String(detail || '') });
          this.progress(id, { round, status: 'done', message: `${title}：${detail || '完成'}` });
          return { ok: true, detail };
        },
        (err) => {
          const msg = err && err.message ? err.message : String(err);
          steps.push({ round, title, status: 'error', detail: msg });
          this.progress(id, { round, status: 'error', message: `${title} 失败：${msg}` });
          return { ok: false, error: msg };
        }
      );
    };

    try {
      // For Strata, stop our own previous managed profile before diagnosis so its still-bound port is
      // not misclassified as an external port conflict (which used to cause unnecessary port/profile changes).
      if (id === 'strata' && autoRetry && !(explicitSelection && issueIds.length === 0)) {
        const inst0 = this.serverManager.instances.get(id);
        if (inst0 && inst0.state !== 'stopped') {
          await runStep(1, '停止当前 Strata 托管实例并释放原端口与显存', async () => {
            await this.serverManager.stop(id);
            return '已按 profile 精准停止旧实例，保留原端口配置';
          });
        }
      }
      const firstDiag = await this.diagnose({ engineId: id, modelId: curModelId });
      if (explicitSelection && issueIds.length === 0) {
        return {
          ok: true, repaired: false, ready: false, starting: false, applied: false, attempts: 0, steps: [],
          remainingIssues: firstDiag.issues, lastDiag: firstDiag,
          message: '未勾选任何修复项（已全部取消勾选），未修改配置也未重启服务。'
        };
      }

      const maxRounds = autoRetry ? 4 : 1;
      let lastDiag = firstDiag;
      for (let round = 1; round <= maxRounds; round++) {
        const diag = round === 1 ? firstDiag : await this.diagnose({ engineId: id, modelId: curModelId });
        lastDiag = diag;
        const allAuto = diag.issues.filter(i => i.autoFixable && i.fix);
        let pool = allAuto;

        if (explicitSelection) {
          pool = pool.filter(i => issueIds.includes(i.id));
        } else {
          const errs = pool.filter(i => i.severity === 'error');
          pool = errs.length ? errs : pool;
          // Basalt 大上下文 + 草稿加速冲突：第 1 轮优先保留用户上下文只关 spec，不急着把上下文砍半
          if (id === 'basalt' && allAuto.some(i => i.id === 'oom')) {
            const keep = allAuto.find(i => i.id === 'basalt-keep-ctx-no-spec');
            const curL = getLaunchForEngine(this.store.get(), id);
            if (keep && !(appliedIssueCount[keep.id] > 0) && String(curL.spec || '') !== '0' && curL.kv !== 'zha') {
              pool = [keep, ...pool.filter(i => i.id !== 'oom')];
            }
          }
        }

        const typeLimits = {
          'deploy-engine': 1, 'switch-basalt-variant': 1, 'fix-python-env': 1, 'strata-install-engine': 2,
          'switch-model': 1, 'cpu-fallback': 1, 'restore-launch': 1, 'memory-relief-plus-clean': 1,
          'change-port': 3, 'retry-only': 2, 'clean-extra-args': 2, 'llamacpp-backend-for-gpu': 2
        };
        pool = pool.filter(i => {
          const il = (i.id === 'oom' || i.id === 'strata-load-exit' || i.id === 'change-port' || i.id === 'port-busy-pre') ? 3 : (i.id === 'seppia-teardown-crash' ? 2 : 1);
          return (appliedIssueCount[i.id] || 0) < il && (appliedTypeCount[i.fix.type] || 0) < (typeLimits[i.fix.type] || 99);
        });

        const curLaunchForFilter = getLaunchForEngine(this.store.get(), id);
        pool = pool.filter(i => !this._isNoopFix(i, curLaunchForFilter));

        const order = {
          'deploy-engine': 10, 'llamacpp-backend-for-gpu': 12, 'switch-basalt-variant': 20, 'strata-install-engine': 25, 'fix-python-env': 30, 'fetch-cublas': 35,
          'switch-gpu': 40, 'auto-ptx-gpu': 41, 'auto-arch-remedy': 42, 'switch-model': 45, 'strata-route': 48,
          'clean-extra-args': 50, 'change-port': 52, 'launch-patch': 55, 'basalt-keep-ctx-no-spec': 58,
          'cpu-fallback': 65, 'memory-relief': 70, 'memory-relief-plus-clean': 72, 'restore-launch': 95, 'retry-only': 90
        };
        const rankOf = (i) => (i.id === 'basalt-keep-ctx-no-spec' ? 58 : (order[i.fix.type] || 50));
        pool.sort((a, b) => rankOf(a) - rankOf(b));

        const usedGroups = new Set();
        let candidates = [];
        for (const i of pool) {
          const g = this._fixGroup(i);
          if (usedGroups.has(g)) continue;
          usedGroups.add(g);
          candidates.push(i);
        }
        // restore-launch 会覆盖其它 launch-patch，单独执行避免互相踩踏
        const rl = candidates.find(i => i.fix.type === 'restore-launch');
        if (rl && candidates.length > 1) candidates = [rl];

        if (!candidates.length) {
          if (!autoRetry && !steps.length) {
            return { ok: true, ready: false, starting: false, applied: false, attempts: 0, steps, remainingIssues: diag.issues, lastDiag: diag, message: '未选择可自动执行的修复项' };
          }
          if (round === 1 && autoRetry && !diag.issues.length) {
            // 日志缺失或错误未被识别时，先做一次干净重试捕获本次最新日志，下一轮再精准诊断
            await this.serverManager.stop(id).catch(() => {});
            const cleanStart = await runStep(round, '未捕获到明确历史错误日志，执行一次干净重启以复现并采集最新错误日志', async () => {
              if (this.startService) await this.startService({ engineId: id, modelId: curModelId || undefined });
              else await this.serverManager.start({ engineId: id, modelId: curModelId || undefined });
              return '已拉起，观察运行结果...';
            });
            if (cleanStart.ok) {
              const outcome = await this.waitOutcome(id, verifyWindowMs);
              if (outcome.status === 'ready') {
                return {
                  ok: true, ready: true, starting: false, repaired: true, attempts: 1, steps,
                  remainingIssues: [], lastDiag: await this.diagnose({ engineId: id, modelId: curModelId }),
                  message: '已通过清理异常实例并干净重启恢复服务，模型已就绪！'
                };
              }
              if (outcome.status === 'loading') {
                return {
                  ok: true, ready: false, starting: true, repaired: true, attempts: 1, steps,
                  remainingIssues: [], lastDiag: await this.diagnose({ engineId: id, modelId: curModelId }),
                  message: '干净重启后服务仍在后台加载且未报错，请稍候确认运行状态。'
                };
              }
            }
            continue;
          }
          if (round === 1 || !steps.length) {
            return {
              ok: false, ready: false, starting: false, repaired: false, attempts: 0, steps,
              remainingIssues: diag.issues, lastDiag: diag,
              message: diag.issues.length
                ? '自检发现的问题需要手动处理（如缺少对应格式模型或分片未下载完整），请查看自检面板说明。'
                : '自检未发现明确的可自动修复问题，请结合日志尾部错误信息手动排查。'
            };
          }
          break;
        }

        const snapshotBefore = JSON.stringify(getLaunchForEngine(this.store.get(), id));
        let hadSideEffect = false;
        let switchedModel = false;
        const sideEffectTypes = new Set(['deploy-engine', 'switch-basalt-variant', 'fix-python-env', 'fetch-cublas', 'strata-install-engine', 'llamacpp-backend-for-gpu', 'retry-only']);
        const ctx = { engineId: id, launchPatch: {}, launch: getLaunchForEngine(this.store.get(), id), modelId: curModelId };

        for (const issue of candidates) {
          const effIssue = (issue.id === 'seppia-teardown-crash' && (appliedIssueCount[issue.id] || 0) >= 1)
            ? Object.assign({}, issue, {
                fix: { type: 'memory-relief' },
                fixLabel: '干净重试后仍失败：降级上下文与 KV 显存占用（保留原 vramBudget）'
              })
            : issue;
          const r = await runStep(round, `[${issue.category}] ${effIssue.fixLabel || issue.title}`, async () => {
            const detail = await this.applyFix(effIssue, ctx);
            if (Object.keys(ctx.launchPatch).length) {
              this.store.updateEngineLaunch(id, ctx.launchPatch);
              ctx.launchPatch = {};
            }
            appliedIssueCount[issue.id] = (appliedIssueCount[issue.id] || 0) + 1;
            appliedTypeCount[issue.fix.type] = (appliedTypeCount[issue.fix.type] || 0) + 1;
            return detail;
          });
          if (!r.ok) {
            if (['deploy-engine', 'fix-python-env', 'switch-basalt-variant', 'strata-install-engine'].includes(issue.fix.type)) break;
          }
          if (sideEffectTypes.has(issue.fix.type)) hadSideEffect = true;
          if (effIssue.fix.type !== issue.fix.type && effIssue.fix.type === 'memory-relief') hadSideEffect = true;
          // 切换模型后立即重新诊断，避免把旧模型的专用补丁错误套到新模型上
          if (issue.fix.type === 'switch-model') { switchedModel = true; break; }
        }
        curModelId = ctx.modelId || curModelId;

        const snapshotAfter = JSON.stringify(getLaunchForEngine(this.store.get(), id));
        const configChanged = snapshotBefore !== snapshotAfter;
        const modelChanged = switchedModel;

        if (!autoRetry) {
          return {
            ok: true, repaired: true, ready: false, starting: false, applied: true, attempts: 0, steps,
            remainingIssues: (await this.diagnose({ engineId: id, modelId: curModelId })).issues,
            message: '所选修复项已执行完成（按设置未自动重启服务）。'
          };
        }

        if (!configChanged && !hadSideEffect && !modelChanged) {
          steps.push({ round, title: '跳过重复重启', status: 'ok', detail: '目标修复参数与当前配置一致，未重复重启以避免死循环。' });
          break;
        }

        const inst = this.serverManager.instances.get(id);
        if (inst || id === 'strata') {
          await runStep(round, '停止当前残留/异常服务实例并释放端口与显存', async () => {
            await this.serverManager.stop(id);
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline) {
              const st = this.serverManager.instances.get(id);
              if (!st || st.state === 'stopped' || st.state === 'error') break;
              await sleep(400);
            }
            return '旧实例清理完成';
          });
        }

        const startRes = await runStep(round, `使用修复后参数重新启动服务（第 ${round} 次尝试）`, async () => {
          if (this.startService) {
            await this.startService({ engineId: id, modelId: curModelId || undefined });
          } else {
            await this.serverManager.start({ engineId: id, modelId: curModelId || undefined });
          }
          return '服务进程已拉起，正在监控就绪与健康状态...';
        });

        if (!startRes.ok) {
          await sleep(1200);
          continue;
        }

        const outcome = await this.waitOutcome(id, verifyWindowMs);
        this.progress(id, { round, status: outcome.status === 'failed' ? 'error' : 'done', message: outcome.message });
        if (outcome.status === 'ready') {
          return {
            ok: true, ready: true, starting: false, repaired: true, attempts: round, steps,
            remainingIssues: [], lastDiag: await this.diagnose({ engineId: id, modelId: curModelId }),
            message: `自动修复成功：第 ${round} 次尝试后模型服务已就绪！`
          };
        }
        if (outcome.status === 'loading') {
          return {
            ok: true, ready: false, starting: true, repaired: true, attempts: round, steps,
            remainingIssues: [], lastDiag: await this.diagnose({ engineId: id, modelId: curModelId }),
            message: '自动修复已执行并重新拉起服务，模型仍在后台加载中（观察窗口内未再报错），请稍候查看服务状态变为「运行中」。'
          };
        }
      }

      const finalDiag = await this.diagnose({ engineId: id, modelId: curModelId });
      const st = this.serverManager.getStatus(id);
      return {
        ok: false, ready: false, starting: st.state === 'starting', repaired: false, attempts: steps.filter(s => s.title.startsWith('使用修复后参数')).length, steps,
        remainingIssues: finalDiag.issues, lastDiag: finalDiag,
        message: `已完成自动修复与重试仍未就绪（当前状态：${st.state}，${finalDiag.lastError || '请查看日志'}）。建议根据剩余自检项手动调整或更换兼容模型。`
      };
    } finally {
      this.activeRepairs.delete(id);
    }
  }

  async waitOutcome(engineId, verifyWindowMs) {
    const start = Date.now();
    const fatalRe = engineId === 'strata'
      ? /unknown argument|unrecognized arguments?|invalid argument:|ModuleNotFoundError|ImportError:|address already in use|is not free|could not bind|failed to bind|invalid value|no model passed its checks|引擎异常退出|启动前检查未通过|not a model size Strata knows|unsupported toolchain|This engine is too old|requests at once do not fit|\[strata\] stopped|exited with (?:code|status)|(?:^|\s)ERR\s/im
      : /CUDA error:|unknown argument|unrecognized arguments?|invalid argument:|ModuleNotFoundError|ImportError:|out of memory|address already in use|is not free|could not bind|failed to bind|invalid value|no model passed its checks|引擎异常退出|启动前检查未通过|not a model size Strata knows|unsupported toolchain|This engine is too old|requests at once do not fit/i;
    while (Date.now() - start < verifyWindowMs) {
      await sleep(2000);
      const inst = this.serverManager.instances.get(engineId);
      if (!inst) return { status: 'failed', message: '服务实例丢失' };
      if (inst.ready || inst.state === 'running') return { status: 'ready', message: '模型服务已就绪并通过健康检查' };
      if (inst.state === 'error') return { status: 'failed', message: '服务再次退出：' + (inst.lastError || '') };
      const lines = this.serverManager.getFullLogText(engineId).split('\n');
      let sepIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes('—— 重新启动尝试 ——')) { sepIdx = i; break; }
      }
      const attemptText = lines.slice(sepIdx + 1).filter(l => !RECOVERABLE_ENGINE_LOG_RE.test(l)).join('\n');
      if (inst.state === 'starting' && fatalRe.test(attemptText)) {
        await sleep(2500);
        const st2 = this.serverManager.getStatus(engineId);
        if (st2.state === 'error' || st2.state === 'stopped') return { status: 'failed', message: '启动报错退出' };
        return { status: 'failed', message: '检测到致命启动错误：' + attemptText.split('\n').filter(l => fatalRe.test(l)).slice(-1)[0].slice(0, 220) };
      }
    }
    const st = this.serverManager.getStatus(engineId);
    if (st.state === 'starting' || st.state === 'running') return { status: 'loading', message: '仍在后台加载模型' };
    return { status: 'failed', message: st.lastError || '服务未就绪' };
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const _reg = require('./engines/registry');
function adapterResolveVariant(id, cur, hw) { const a = _reg.getAdapter(id); return a.resolveVariant ? a.resolveVariant(cur, hw) : cur; }
function adapterResolveAdapter(id) { return _reg.getAdapter(id); }

module.exports = { LaunchDoctor, detectLogIssues, isPortFree, findFreePort, removeFlagsFromExtra, keepMoeExtraFlags };
