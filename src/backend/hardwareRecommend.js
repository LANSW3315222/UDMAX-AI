'use strict';

const fs = require('fs');
const { parseGpuIds } = require('./launchBuilder');
const { matchStrataFamily } = require('./strataEngines');
const { parseContextTokens, enrichLaunchWithSidecars, findModelVisionPath } = require('./modelIntegrity');

function gpuCc(g) {
  if (!g) return 0;
  const n = Number(g.computeCap);
  if (Number.isFinite(n) && n > 0) return n;
  const m = String(g.smCode || '').match(/sm_(\d+)/);
  if (m) return Math.floor(Number(m[1]) / 10) + (Number(m[1]) % 10) / 10;
  return 0;
}

function gpuCompatForEngine(engineId, gpu, variant) {
  const cc = gpuCc(gpu);
  if (!gpu || !cc) return { level: 'warn', ok: false, label: '未知架构', reason: '无法识别显卡计算能力' };
  if (engineId === 'seppia') {
    if (cc === 8.6 || cc === 8.9 || (cc >= 12 && cc < 13)) return { level: 'ok', ok: true, label: '支持' };
    return { level: 'bad', ok: false, label: `不支持 ${gpu.smCode || cc}`, reason: 'Seppia 预编译版仅支持 sm_86 / sm_89 / sm_120 显卡' };
  }
  if (engineId === 'basalt') {
    const v = variant || 'auto';
    if (v === 'win-x64') {
      return cc >= 12
        ? { level: 'ok', ok: true, label: 'Blackwell 匹配' }
        : { level: 'bad', ok: false, label: `变体不符 (${gpu.smCode || cc})`, reason: '当前 Basalt 官方 Blackwell 变体仅支持 RTX 50 系 (sm_120)' };
    }
    if (v === 'win-x64-ada') {
      return cc >= 8.9 && cc < 9
        ? { level: 'ok', ok: true, label: 'Ada 匹配' }
        : { level: 'bad', ok: false, label: `变体不符 (${gpu.smCode || cc})`, reason: '当前 Basalt Ada 变体仅支持 RTX 40 系 (sm_89)' };
    }
    if (v === 'local-sm75') {
      return cc >= 7.5 && cc < 8.0
        ? { level: 'ok', ok: true, label: 'Turing sm_75 匹配' }
        : { level: 'bad', ok: false, label: `变体不符 (${gpu.smCode || cc})`, reason: '当前 Basalt 变体为 Turing 本地编译版 (sm_75)，仅适配 RTX 20 系 / Tesla T4 (sm_75)' };
    }
    if (v === 'win-x64-ampere' || v === 'win-x64-3060') {
      return cc >= 8.0 && cc < 9
        ? { level: 'ok', ok: true, label: 'Ampere/Ada 匹配' }
        : { level: 'bad', ok: false, label: `变体不符 (${gpu.smCode || cc})`, reason: '当前 Basalt Ampere 变体支持 sm_80-sm_89（30/40 系），不支持 Turing/Pascal' };
    }
    if (cc >= 12) return { level: 'ok', ok: true, label: '可用 (建议自动匹配)' };
    if (cc >= 8.0) return { level: 'ok', ok: true, label: '可用 (建议自动匹配)' };
    if (cc >= 7.5 && cc < 8.0) return { level: 'ok', ok: true, label: '本地 sm_75 版可用', reason: 'RTX 20 系需使用本地源码编译的 sm_75 引擎（建议 Basalt 变体选 local-sm75 并导入编译的 bin/basalt），官方预编译包不支持' };
    return { level: 'bad', ok: false, label: `不支持 ${gpu.smCode || cc}`, reason: 'Basalt 当前仅支持 sm_75 (本地编译版) 及 sm_80 以上显卡' };
  }
  if (engineId === 'strata') {
    if (cc >= 7.5) return { level: 'ok', ok: true, label: '支持' };
    return { level: 'warn', ok: true, label: '老旧架构', reason: 'Strata 主要支持 RTX 20 系及以上' };
  }
  return { level: 'ok', ok: true, label: '支持', reason: 'llama.cpp 支持 CUDA / Vulkan GPU 加速' };
}

function recommendedBasaltVariantForGpu(gpu) {
  const cc = gpuCc(gpu);
  if (cc >= 12) return 'win-x64';
  if (cc >= 8.9 && cc < 9) return 'win-x64-ada';
  if (cc >= 8.0 && cc < 9) return 'win-x64-ampere';
  if (cc >= 7.5 && cc < 8.0) return 'local-sm75';
  return 'win-x64-ampere';
}

function selectTargetGpus(engineId, hw, launch, ecfg) {
  const gpus = (hw && hw.gpus) || [];
  const explicit = parseGpuIds(launch.gpuIds);
  const variant = (ecfg && (ecfg.variant || ecfg.cudaVariant)) || 'auto';
  if (explicit.length) {
    const found = explicit.map(i => gpus.find(g => g.index === i)).filter(Boolean);
    if (found.length) return { gpus: found, explicit: true, variant };
  }
  // Auto: prefer GPUs that are compatible with current engine/variant, highest free VRAM then total VRAM
  const scored = gpus.map(g => {
    const c = gpuCompatForEngine(engineId, g, engineId === 'basalt' && variant !== 'auto' ? variant : undefined);
    const okScore = c.level === 'ok' ? 2 : (c.level === 'warn' ? 1 : 0);
    return { g, okScore };
  });
  scored.sort((a, b) => {
    if (b.okScore !== a.okScore) return b.okScore - a.okScore;
    const fa = a.g.vramFreeMiB || a.g.vramTotalMiB || 0;
    const fb = b.g.vramFreeMiB || b.g.vramTotalMiB || 0;
    if (fb !== fa) return fb - fa;
    return (b.g.vramTotalMiB || 0) - (a.g.vramTotalMiB || 0);
  });
  const bestOk = scored.filter(x => x.okScore > 0);
  return { gpus: bestOk.length ? [bestOk[0].g] : (scored[0] ? [scored[0].g] : []), explicit: false, variant };
}

function halveCtxNum(raw, minVal) {
  const n = parseContextTokens(raw);
  if (!Number.isFinite(n) || n <= 0) return Math.max(minVal, 8192);
  return Math.max(minVal, Math.floor((n / 2) / 512) * 512);
}

function isMoeModel(model) {
  if (!model) return false;
  const text = `${model.family || ''} ${model.name || ''} ${model.path || ''}`;
  if (/muse|glimmer/i.test(text)) return false;
  return /moe|a3b|35b-a3b|qwen4/i.test(text) || model.isMoE === true || Boolean(model.moe);
}

function setNumericFlagInExtra(extraArgs, flag, value) {
  return setStringFlagInExtra(extraArgs, flag, value);
}

function setStringFlagInExtra(extraArgs, flag, value) {
  const aliases = flag === '--n-cpu-moe' ? ['--n-cpu-moe', '-ncmoe'] : [flag];
  const tokens = String(extraArgs || '').match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const matched = aliases.some(a => t === a || t.startsWith(a + '='));
    if (matched) {
      if (t === flag || aliases.includes(t)) {
        const next = tokens[i + 1];
        if (next && (!next.startsWith('-') || /^-\d+(?:\.\d+)?$/.test(next))) i++;
      }
      continue;
    }
    out.push(t);
  }
  if (value !== '' && value !== null && value !== undefined) out.push(flag, String(value));
  return out.join(' ');
}

function computeMemoryReliefPatch(engineId, launch, hw, gpuIds, model) {
  const gpus = (hw && hw.gpus) || [];
  const ids = gpuIds || parseGpuIds(launch.gpuIds);
  const g = (ids.length && gpus.find(x => x.index === ids[0])) || gpus[0] || {};
  const freeGiB = (g.vramFreeMiB || g.vramTotalMiB || 8192) / 1024;
  if (engineId === 'llamacpp') {
    const curCtx = parseContextTokens(launch.ctx) || 8192;
    const extraStr = String(launch.extraArgs || '');
    const m = extraStr.match(/(?:--n-cpu-moe|-ncmoe)[=\s]+(\d+)/);
    if (m || isMoeModel(model || {})) {
      const curNcm = m ? (Number(m[1]) || 10) : 10;
      const totalGpuGiB = (g.vramTotalMiB || 8192) / 1024;
      const step = totalGpuGiB < 13 || freeGiB < 10 ? 6 : (freeGiB < 12 ? 12 : 8);
      const nextNcm = Math.min(40, Math.max(totalGpuGiB < 13 ? 24 : 18, curNcm + step));
      let nextExtra = setNumericFlagInExtra(extraStr, '--n-cpu-moe', nextNcm);
      // When an mmproj is loaded and relief keeps failing at small contexts, offload the vision tower to CPU.
      // On 8GB cards keep mmproj on GPU until ncm/context relief is exhausted: CPU mmproj costs ~15.5s TTFT vs ~3.2s on GPU.
      const allowMmprojCpu = totalGpuGiB >= 13 || (curNcm >= 36 && curCtx <= 4096);
      if (allowMmprojCpu && launch.mmprojPath && launch.vision !== 'off' && curCtx <= 8192 && !/--no-mmproj-offload/.test(nextExtra)) {
        nextExtra = (nextExtra ? nextExtra + ' ' : '') + '--no-mmproj-offload';
      }
      return {
        ctx: String(Math.max(2048, Math.floor(curCtx / 2 / 512) * 512)),
        gpuLayers: '99',
        kvK: 'q4_0',
        kvV: 'q4_0',
        flashAttn: 'on',
        parallel: 1,
        extraArgs: nextExtra
      };
    }
    const gl = Number(launch.gpuLayers);
    const patch = {
      ctx: String(Math.max(2048, Math.floor(curCtx / 2 / 512) * 512)),
      kvK: 'q4_0',
      kvV: 'q4_0',
      flashAttn: 'on',
      parallel: 1
    };
    // Keep reducing offload layers across rounds instead of stopping at a floor of 24 that still OOMs.
    // '-ngl 99' is an "all layers" sentinel, so map it straight to a VRAM-scaled layer budget on round 1.
    if (Number.isFinite(gl) && gl > 0) {
      const nextGl = gl >= 80 ? Math.max(8, Math.min(32, Math.floor(freeGiB * 1.5))) : Math.max(0, Math.floor(gl * 0.5));
      patch.gpuLayers = String(nextGl);
    } else if (launch.gpuLayers === undefined || launch.gpuLayers === '') {
      patch.gpuLayers = '24';
    }
    return patch;
  }
  if (engineId === 'basalt') {
    const curCtx = parseContextTokens(launch.maxContext) || 262144;
    const nextCtx = Math.max(4096, Math.floor(curCtx / 2 / 1024) * 1024);
    const isMuse = model && (model.family === 'muse' || /glimmer/i.test(String(model.name || '') + String(model.path || '')));
    let nextKv = launch.kv === 'zha' ? 'zha' : (launch.kv === 'fp16' || launch.kv === 'fp8' || nextCtx >= 131072 ? 'nvfp4' : (launch.kv || 'nvfp4'));
    // k8v4/k8v5/k8v8 are Qwen/Flash-Next KV layouts and are rejected by Muse-Glimmer.
    if (isMuse && ['k8v4', 'k8v5', 'k8v8', 'q4_0', 'q8_0'].includes(nextKv)) nextKv = 'nvfp4';
    const patch = {
      maxContext: nextCtx,
      kv: nextKv,
      maxRunning: 1,
      spec: '0',
      vramReserveMib: Math.min(Number(launch.vramReserveMib) || 300, 600)
    };
    const gCc = gpuCc(g);
    if (gCc >= 7.5 && gCc < 8.0) {
      // sm_75 (Turing 20 系): int8 KV is faster and stable (nvfp4 KV is an sm_80+ feature);
      // vram-reserve-mib default works best on 8GB cards.
      patch.kv = launch.kv === 'zha' ? 'zha' : 'int8';
      patch.vramReserveMib = '';
      patch.kvResident = '';
      patch.spec = launch.kv === 'zha' ? '0' : '4';
    }
    if (launch.kv === 'zha') { patch.spec = '0'; patch.maxRunning = 1; }
    return patch;
  }
  if (engineId === 'strata') {
    const raw = String(launch.context || '256k').toLowerCase().trim();
    const kMap = { '1m': '512k', '512k': '256k', '256k': '128k', '128k': '64k', '64k': '32k', '32k': '16k', '16k': '8k' };
    let nextCtx = kMap[raw];
    if (!nextCtx) {
      const m = raw.match(/^(\d+(?:\.\d+)?)([km])$/);
      const tokens = m ? Number(m[1]) * (m[2] === 'm' ? 1048576 : 1024) : Number(raw);
      nextCtx = Number.isFinite(tokens) && tokens > 8192 ? String(Math.floor(tokens / 2 / 1024) * 1024) : '8k';
    }
    return {
      context: nextCtx,
      kv: 'q4_0',
      vramReserveMib: Math.max(Number(launch.vramReserveMib) || 0, 1280),
      vision: 'off',
      mtp: 'off',
      drafting: 'off',
      parallel: 1
    };
  }
  const curCtx = parseContextTokens(launch.ctx);
  return {
    ctx: curCtx > 4096 ? String(halveCtxNum(curCtx, 4096)) : '4096',
    kvQuant: 'int8',
    // Keep explicit vramBudget (e.g. 10gb): switching to 'auto' makes Seppia cache only 1/40 expert layers
    // instead of 16/40, dropping measured throughput from ~62 t/s to ~25 t/s on Qwen4-35B-A3B.
    vramBudget: launch.vramBudget || 'auto',
    embedHost: 'on',
    drafter: 'none',
    vision: 'off',
    spillMode: 'auto'
  };
}

function buildLlamaBranchPatch(o) {
  const { base, launch, model, modelGiB, totalGiB, freeGiB, effGiB, cc, backendVariant, reasons, gpuIds, primary, variantPatch } = o;
  const moe = isMoeModel(model);
  // Measured on RTX 3080 Ti Laptop (16 GiB, CUDA b13741):
  //  - Dense 52-layer Muse-Glimmer: partial offload (-ngl 36/40) collapses decode to ~4.6-5.5 t/s vs full offload 26.7-27.7 t/s.
  //  - MoE Qwen4-35B-A3B (~28-31 GiB GGUF): --n-cpu-moe CPU expert offload outperforms naive -ngl slicing.
  if (moe && modelGiB > effGiB * 0.85 && totalGiB < 13) {
    // Measured on RTX 2080 Super 8 GiB (sm_75) with llama.cpp b13574 Vulkan:
    //  - MoE <29.2 GiB (UD-IQ3_XXS ~26.8G): 16k ncm32 moe-cache 1024 load-mode none -t 20 -> text 30.65 t/s, peak 6.60 GiB (~1 GiB free).
    //    (ncm30 mc1024 gave 31.45 t/s at peak 7.42 GiB, too tight; mc256 only 23.7 t/s; ncm26 without cache OOM'd.)
    //  - MoE >=29.2 GiB (UD-IQ4_XS ~29.8G): moe-cache thrashes (mc256 19.9 t/s); ncm29 without moe-cache gave 28.48 t/s at peak 7.13 GiB.
    //  - Vision with mmproj on GPU: skip moe-cache to avoid VRAM spikes; ncm32 + ctx 8192 + t20 gave img TTFT ~3.2s, text ~24 t/s
    //    (CPU mmproj offload costs 15.5s TTFT — never offload mmproj to CPU on this class of card).
    const hasMmproj = Boolean(launch.mmprojPath);
    const cpuT = Number(o.cpuThreads) || 24;
    const threads = Math.max(4, Math.min(20, cpuT - 4));
    let ncm = 32, useMoeCache = false, mcMib = 0, ctx = hasMmproj ? 8192 : 16384;
    if (hasMmproj) {
      ncm = Math.min(36, Math.max(32, 32 + Math.round((modelGiB - 28) * 1.5)));
    } else if (modelGiB < 29.2) {
      ncm = Math.min(35, Math.max(32, 32 + Math.round((modelGiB - 27.8) * 1.5)));
      useMoeCache = true; mcMib = 1024;
    } else {
      ncm = Math.min(36, Math.max(28, 29 + Math.round((modelGiB - 29.8) * 1.5)));
    }
    if (freeGiB < totalGiB * 0.8) {
      ncm = Math.min(40, ncm + Math.max(2, Math.ceil((totalGiB * 0.85 - freeGiB) * 2)));
      ctx = 8192;
    }
    let extraArgs = setNumericFlagInExtra(launch.extraArgs, '--n-cpu-moe', ncm);
    extraArgs = setStringFlagInExtra(extraArgs, '--load-mode', 'none');
    extraArgs = useMoeCache ? setNumericFlagInExtra(extraArgs, '--moe-cache-mib', mcMib) : setStringFlagInExtra(extraArgs, '--moe-cache-mib', '');
    if (hasMmproj) extraArgs = setStringFlagInExtra(extraArgs, '--no-mmproj-offload', '');
    const patch = Object.assign(base, {
      ctx: String(ctx),
      gpuLayers: '99',
      threads,
      kvK: 'q4_0',
      kvV: 'q4_0',
      flashAttn: 'on',
      parallel: 1,
      vision: hasMmproj ? 'auto' : 'off',
      mmprojPath: launch.mmprojPath || '',
      mmprojOffload: true,
      jinja: true,
      metrics: true,
      variant: backendVariant || 'auto',
      extraArgs
    });
    if (hasMmproj) {
      reasons.push(`llama.cpp 8GB MoE 视觉实测方案（Vulkan）：-ngl 99 + --n-cpu-moe ${ncm} --load-mode none -t ${threads}（不带 moe-cache 以预留峰值余量），上下文 ${ctx}；mmproj 放 GPU 编码，实测读图首字约 3.2s、文本 24+ t/s、读图解码约 24 t/s`);
      reasons.push('切勿在 8GB 卡上用 CPU 视觉编码（--no-mmproj-offload）：实测图片首字延迟高达 15.5s（GPU 编码仅 ~3.2s）');
    } else if (useMoeCache) {
      reasons.push(`llama.cpp MoE 8GB 实测最优（Vulkan）：-ngl 99 + --n-cpu-moe ${ncm} --moe-cache-mib ${mcMib} --load-mode none -t ${threads}，实测 UD-IQ3_XXS 文本 30.65 t/s、峰值仅 6.60 GiB（留出约 1 GiB 余量；无缓存方案仅 20 t/s）`);
      reasons.push(`上下文 ${ctx}、KV q4_0、Flash Attention 开启、单并发；目录无 mmproj 默认纯文本运行，若后续遇到显存占用可用一键检查自动减压`);
    } else {
      reasons.push(`llama.cpp MoE 8GB 大体积量化实测方案（Vulkan）：-ngl 99 + --n-cpu-moe ${ncm} --load-mode none -t ${threads}（关闭 moe-cache 防抖动），实测 UD-IQ4_XS 文本 28.48 t/s、峰值 7.13 GiB（带 moe-cache 256 反而降至 19.9 t/s）`);
      reasons.push(`上下文 ${ctx}、KV q4_0、Flash Attention 开启、单并发；未发现 mmproj 默认纯文本运行`);
    }
    return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons };
  }

  if (moe && modelGiB > effGiB * 0.85) {
    // Measured on RTX 3080 Ti Laptop 16 GiB (CUDA b13741) after reboot with clean desktop (~0.4 GiB):
    //  --n-cpu-moe N --moe-cache-mib 1024 --load-mode none caches CPU expert slices in 1 GiB VRAM:
    //   IQ3_S (27.8 GiB) + ncm 14 + GPU mmproj: text 74.1 t/s, vision 79.7 t/s, image TTFT 1.29s, peak 15.08 GiB.
    //   IQ4_XS (29.8 GiB) + ncm 16 + GPU mmproj: text 59.9 t/s, vision 68.3 t/s, image TTFT 1.60s, peak 15.07 GiB.
    //  Keep ncm >= 10 whenever moe-cache is used: ncm 8 + moe-cache 1024 failed model loading (VRAM overcommit).
    let ncm = Math.round(14 + (modelGiB - 28) * 1.2);
    if (ncm < 10) ncm = 10;
    if (ncm > 32) ncm = 32;
    if (totalGiB >= 30) ncm = Math.max(0, ncm - 14);
    else if (totalGiB >= 22) ncm = Math.max(4, ncm - 6);
    else if (totalGiB < 13) ncm = Math.min(40, ncm + 10);
    // Scale by actual free VRAM when another program occupies memory.
    if (freeGiB < totalGiB * 0.8) ncm = Math.min(44, ncm + Math.max(4, Math.ceil((totalGiB * 0.8 - freeGiB) * 2)));
    const useMoeCache = ncm >= 10 && totalGiB >= 15 && freeGiB >= totalGiB * 0.78;
    const ctx = totalGiB < 13 ? 8192 : 16384;
    let extraArgs = setNumericFlagInExtra(launch.extraArgs, '--n-cpu-moe', ncm);
    extraArgs = ncm > 0 ? setStringFlagInExtra(extraArgs, '--load-mode', 'none') : setStringFlagInExtra(extraArgs, '--load-mode', '');
    extraArgs = useMoeCache ? setStringFlagInExtra(extraArgs, '--moe-cache-mib', 1024) : setStringFlagInExtra(extraArgs, '--moe-cache-mib', '');
    // When GPU vision tower is recommended, drop any stale CPU-offload flag in extraArgs so mmprojOffload applies cleanly.
    const mmprojPath = launch.mmprojPath || '';
    if (mmprojPath) extraArgs = setStringFlagInExtra(extraArgs, '--no-mmproj-offload', '');
    // Pure-text 16GB MoE prefill weight-reuse boost (measured on 3080Ti: ubatch 2048 raises 16K prefill 1388->2357 t/s).
    // Keep default ubatch when mmproj is on GPU because ubatch1024 + vision measured 15.40 GiB peak (too close to ceiling).
    const useWidePrefill = !mmprojPath && totalGiB >= 15 && freeGiB >= totalGiB * 0.78;
    for (const f of ['-ub', '--ubatch-size', '-b', '--batch-size']) extraArgs = setStringFlagInExtra(extraArgs, f, '');
    const patch = Object.assign(base, {
      ctx: String(ctx),
      gpuLayers: '99',
      kvK: 'q4_0',
      kvV: 'q4_0',
      flashAttn: 'on',
      parallel: 1,
      ubatchSize: useWidePrefill ? '2048' : '',
      batchSize: useWidePrefill ? '4096' : '',
      vision: mmprojPath ? 'auto' : 'off',
      mmprojPath,
      mmprojOffload: true,
      jinja: true,
      metrics: true,
      variant: backendVariant || 'auto',
      extraArgs
    });
    reasons.push(`llama.cpp MoE 实测最优（显存专家缓存版）：-ngl 99 + --n-cpu-moe ${ncm}${ncm > 0 ? ' --load-mode none' : ''}${useMoeCache ? ' --moe-cache-mib 1024' : ''}，将 CPU 高频专家缓存进 1 GiB 显存并关闭 mmap 加速（16GB 实测 IQ3_S 文本 74.1 t/s、带图 79.7 t/s；原 ncm10 无缓存方案为 49.5 t/s）`);
    reasons.push(`上下文 ${ctx}、KV q4_0、Flash Attention 开启、单并发；${mmprojPath ? '已自动关联模型同目录 mmproj 并放 GPU 编码（首图约 1.3s，避免 CPU 编码 11s 延迟）' : '未发现 mmproj 投影文件，默认纯文本运行'}，保留其余自定义参数`);
    if (useWidePrefill) {
      reasons.push('纯文本 MoE 预填块已放大为 -ub 2048 -b 4096（专家权重驻留复用优化）：本机 3080Ti 实测 16K 预填提升约 68~70%（IQ4_XS 1388→2357 t/s），解码速度不变，峰值显存仅增加约 0.2 GiB');
    }
    return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons };
  }

  let ctx = 4096;
  let kvType = 'q4_0';
  let gl = '99';
  // Calibrated against measured peak VRAM (extra over file size: ~0.9 GiB at 32k q8_0, ~0.57 GiB at 16k q4_0).
  if (modelGiB + 1.35 <= effGiB) {
    ctx = 32768;
    kvType = 'q8_0';
  } else if (modelGiB + 0.95 <= effGiB) {
    ctx = 16384;
    kvType = 'q4_0';
  } else if (modelGiB + 0.7 <= effGiB) {
    ctx = 8192;
    kvType = 'q4_0';
  } else {
    const ratio = Math.max(0.2, Math.min(0.9, (effGiB - 1.4) / Math.max(1, modelGiB)));
    gl = String(Math.max(8, Math.round(ratio * 52 / 2) * 2));
    reasons.push(`模型 (${modelGiB.toFixed(1)} GiB) 超出显卡可用显存 (${effGiB.toFixed(1)} GiB)，-ngl 降为 ${gl}；注意实测稠密模型部分卸载解码会从 ~27 t/s 降到 ~5 t/s，建议换更低量化档位`);
  }
  // Large unquantized mmproj (e.g. Muse-Glimmer 3.85 GiB BF16): offloading to GPU squeezes KV budget and CPU encoding takes ~75s/image.
  let mmSizeGiB = 0;
  try { if (launch.mmprojPath && fs.existsSync(launch.mmprojPath)) mmSizeGiB = fs.statSync(launch.mmprojPath).size / (1024 ** 3); } catch (_) {}
  const denseVisionOff = !launch.mmprojPath || mmSizeGiB > 2 || modelGiB >= 12 && /muse|glimmer/i.test(String(model && (model.family || '') + ' ' + (model.name || '')));
  const patch = Object.assign(base, {
    ctx: String(ctx),
    gpuLayers: gl,
    kvK: kvType,
    kvV: kvType,
    flashAttn: 'on',
    parallel: 1,
    vision: denseVisionOff ? 'off' : 'auto',
    mmprojPath: launch.mmprojPath || '',
    mmprojOffload: true,
    jinja: true,
    metrics: true,
    variant: backendVariant || 'auto'
  });
  if (launch.mmprojPath && denseVisionOff) {
    reasons.push(`检测到模型视觉投影较大或显存较紧（mmproj 约 ${mmSizeGiB.toFixed(1)} GiB），一键启动默认关闭视觉以保证纯文本全层卸载与 KV 空间；如需读图可手动开启并选择 CPU 编码`);
  }
  if (/(?:--n-cpu-moe|-ncmoe)/.test(String(launch.extraArgs || ''))) {
    let cleaned = setNumericFlagInExtra(launch.extraArgs, '--n-cpu-moe', '');
    // Also drop the paired --load-mode none left over from MoE offload tuning.
    cleaned = setStringFlagInExtra(cleaned, '--load-mode', '');
    patch.extraArgs = cleaned;
    reasons.push('当前为稠密模型，已清理不适用于稠密模型的 --n-cpu-moe 与配套 --load-mode 参数');
  }
  reasons.push(`llama.cpp 推荐（实测最优档）：全层卸载 -ngl ${gl}、上下文 ${ctx}、KV ${kvType}、Flash Attention 开启、单并发（实测全卸载 26.7~27.7 t/s，部分卸载暴跌至 4.6~5.5 t/s）`);
  return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons };

}

function computeHardwareRecommendation({ engineId, hw, model, launch = {}, ecfg = {}, adapter = {} }) {
  launch = enrichLaunchWithSidecars(engineId, launch, model);
  const gpus = (hw && hw.gpus) || [];
  const reasons = [];
  const targetInfo = selectTargetGpus(engineId, hw, launch, ecfg);
  let targets = targetInfo.gpus.slice();
  let variantPatch = null;

  if (!targets.length || !(hw && hw.ram)) {
    return { ok: false, error: '未检测到可用的硬件信息，请先刷新硬件检测。' };
  }

  if (engineId === 'seppia') {
    const compat = targets.filter(g => gpuCompatForEngine('seppia', g).level === 'ok');
    if (compat.length) targets = [compat[0]];
    else {
      const anyOk = gpus.filter(g => gpuCompatForEngine('seppia', g).level === 'ok');
      if (anyOk.length) { targets = [anyOk[0]]; reasons.push(`自动改选 Seppia 支持的显卡 ${anyOk[0].name}（GPU ${anyOk[0].index}）`); }
    }
  } else if (engineId === 'basalt') {
    const curVar = ecfg.variant || 'auto';
    const ccIsSm75 = (g) => { const c = gpuCc(g); return c >= 7.5 && c < 8.0; };
    const sm75Mode = curVar === 'local-sm75';
    if (curVar === 'local-sm75') {
      if (!targets.length || !targets.every(ccIsSm75)) {
        const sm75s = gpus.filter(ccIsSm75).sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0));
        if (sm75s.length) {
          if (targetInfo.explicit) reasons.push(`当前 Basalt 变体为 local-sm75 (sm_75 本地版)，目标显卡已调整为 ${sm75s[0].name}（GPU ${sm75s[0].index}）`);
          targets = [sm75s[0]];
        }
      }
    } else if (curVar === 'auto') {
      if (targetInfo.explicit && targets.length) {
        // 用户显式勾选了 2080S 等 sm_75 显卡：必须尊重选卡，不能静默改选到 3080Ti 等其他卡
        const unsupported = targets.filter(g => gpuCc(g) < 7.5);
        if (unsupported.length) {
          const fallback = gpus.filter(g => gpuCc(g) >= 8.0 && gpuCompatForEngine('basalt', g).level !== 'bad')
            .sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0))[0] || gpus.find(ccIsSm75);
          if (fallback) {
            reasons.push(`所选显卡 ${unsupported.map(g => g.name).join('、')} 低于 Basalt 支持的最低 sm_75 要求，已改选 ${fallback.name}（GPU ${fallback.index}）`);
            targets = [fallback];
          }
        }
      } else if (!targetInfo.explicit) {
        // 未指定显卡（自动分配）：优先选 Ampere+ 预编译卡，纯 Turing 机器则自动用 sm_75 本地版
        const supported = gpus.filter(g => gpuCc(g) >= 8.0 && gpuCompatForEngine('basalt', g).level !== 'bad');
        if (supported.length) {
          supported.sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0));
          targets = [supported[0]];
        } else {
          const sm75s = gpus.filter(ccIsSm75).sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0));
          targets = sm75s.length ? [sm75s[0]] : [gpus[0]];
        }
      }
    } else {
      // 用户显式指定了某个预编译变体 (win-x64 / win-x64-ada / win-x64-ampere / win-x64-3060)：保持变体约束切到兼容卡
      const supported = gpus.filter(g => gpuCc(g) >= 8.0 && gpuCompatForEngine('basalt', g).level !== 'bad');
      const curTargetsSupported = targets.length && targets.every(g => gpuCc(g) >= 8.0 && gpuCompatForEngine('basalt', g).level !== 'bad');
      if (supported.length && !curTargetsSupported) {
        supported.sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0));
        const fallbackTarget = supported[0];
        if (targetInfo.explicit) reasons.push(`所选显卡 ${targets.map(g => g.name).join('、')} 不满足 Basalt 预编译变体 ${curVar} 的架构要求，已自动改选兼容显卡 ${fallbackTarget.name}（GPU ${fallbackTarget.index}）`);
        targets = [fallbackTarget];
      } else if (!targetInfo.explicit) {
        if (supported.length) {
          supported.sort((a, b) => (b.vramTotalMiB || 0) - (a.vramTotalMiB || 0));
          targets = [supported[0]];
        } else {
          targets = [gpus[0]];
        }
      }
    }
    const g = targets[0];
    if (gpuCc(g) >= 8.0) {
      const wantVar = recommendedBasaltVariantForGpu(g);
      const curCompat = gpuCompatForEngine('basalt', g, curVar === 'auto' ? wantVar : curVar);
      if (curVar === 'auto' || curCompat.level === 'bad') {
        variantPatch = wantVar;
        reasons.push(`显卡 ${g.name} (${g.smCode}) 匹配 Basalt 分支 ${wantVar}，已同步切换引擎变体`);
      }
    } else if (ccIsSm75(g)) {
      if (variantPatch !== 'local-sm75' || curVar === 'auto') {
        variantPatch = 'local-sm75';
        reasons.push(`显卡 ${g.name} (${g.smCode}) 使用 Basalt Turing 本地编译版 (local-sm75)，请确认已导入本地编译的 bin/basalt`);
      }
    } else {
      reasons.push(`注意：${g.name} 为 ${g.smCode}（低于 Basalt 支持的最低 sm_75 要求），不建议使用 Basalt`);
    }
  }

  const primary = targets[0];
  const ids = targets.map(g => g.index);
  const gpuIds = ids.join(',');
  const totalGiB = (primary.vramTotalMiB || 8192) / 1024;
  const freeGiB = (primary.vramFreeMiB !== undefined ? primary.vramFreeMiB : primary.vramTotalMiB || 8192) / 1024;
  const effGiB = Math.max(2, Math.min(totalGiB, Math.max(freeGiB, totalGiB * 0.35)));
  const modelGiB = Number(model && (model.sizeGiB || (model.sizeBytes ? model.sizeBytes / (1024 ** 3) : 0))) || 0;
  const cc = gpuCc(primary);

  if (freeGiB < totalGiB * 0.7) {
    reasons.push(`${primary.name} 当前空闲显存 ${freeGiB.toFixed(1)} / ${totalGiB.toFixed(1)} GiB（有其他程序占用），显存预算按可用空间保守预留`);
  } else {
    reasons.push(`目标显卡：${primary.name}（GPU ${primary.index}，${primary.smCode || ('cc ' + cc)}，显存 ${totalGiB.toFixed(1)} GiB）`);
  }
  if (modelGiB > 0) {
    reasons.push(`模型体积约 ${modelGiB.toFixed(1)} GiB，${modelGiB < effGiB * 0.65 ? '可主要由显存承载' : '显存承载较紧，已加强量化与显存预算/卸载保护'}`);
  }

  const base = { gpuIds, device: String(primary.index), gpu: gpuIds };
  if (engineId === 'seppia') {
    const isDenseGlimmer0 = (model && model.family === 'muse') || /glimmer/i.test(String((model && (model.name || model.path)) || ''));
    // Measured on RTX 3080 Ti Laptop 16 GiB (Seppia v0.8.6, Qwen4-35B-A3B IQ3_S):
    //  vramBudget 12gb + ctx 16k + drafter mtp + vision dynamic:
    //  text decode 97.1 t/s, vision decode 118.3 t/s, image TTFT 0.88s, peak VRAM only 12.32 GiB.
    //  (vramBudget auto peaks at 15.41 GiB and caches fewer expert layers than explicit 12gb.)
    const vramBudget = totalGiB >= 15 && totalGiB < 20 ? '12gb' : (totalGiB >= 24 ? `${Math.min(24, Math.floor(totalGiB * 0.75))}gb` : 'auto');
    const patch = Object.assign(base, {
      device: String(primary.index),
      ctx: totalGiB >= 15 ? '16384' : '8192',
      kvQuant: (cc >= 8.9 ? 'fp8' : 'int8'),
      vramBudget,
      profile: 'auto',
      drafter: vramBudget !== 'auto' ? 'mtp' : 'none',
      vision: isDenseGlimmer0 ? 'off' : 'dynamic',
      visionPathOverride: launch.visionPathOverride || '',
      embedHost: vramBudget !== 'auto' ? 'auto' : (modelGiB > effGiB * 0.8 ? 'on' : 'auto')
    });
    if (patch.embedHost === 'on') reasons.push('模型体积接近显存上限，嵌入表放主机内存 (--embed-host on) 降低显存峰值');
    reasons.push(`Seppia 实测最优方案：显式显存预算 ${vramBudget}（避免 auto 只缓存少量专家层）、上下文 ${patch.ctx}、KV ${patch.kvQuant}、MTP 投机草稿 ${patch.drafter}、视觉 ${patch.vision}（实测文本 ~97 t/s、读图 0.88s 且解码 118 t/s，峰值显存仅 12.3 GiB）`);
    const isDenseGlimmer = (model && model.family === 'muse') || /glimmer/i.test(String((model && (model.name || model.path)) || ''));
    const extra = isDenseGlimmer ? { recommendedEngine: 'llamacpp' } : {};
    if (isDenseGlimmer) reasons.push('注意：当前模型为 Muse-Glimmer 稠密 30B 架构，Seppia 对稠密大模型显存放置受限，若 Seppia 启动失败可一键切换 llama.cpp');
    return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons, ...extra };
  }

  if (engineId === 'llamacpp') {
    // Bind mmproj to the target model itself: persisted engineLaunch.mmprojPath may belong to a previously selected model.
    launch = Object.assign({}, launch, { mmprojPath: findModelVisionPath(model) || '' });
    // Backend variant must match target GPU generation: CUDA 13.5 builds crash with PTX toolchain error on sm_75.
    const installedVar = (name) => (Array.isArray(ecfg.versions) ? ecfg.versions : []).some(v => {
      if (!v || !v.binaryPath || !fs.existsSync(v.binaryPath)) return false;
      if (v.variant === name) return true;
      if (v.variant && v.variant !== 'auto') return false;
      const p = `${v.versionDir || ''} ${v.binaryPath}`;
      return name === 'vulkan' ? /vulkan/i.test(p) : new RegExp(`cuda[-_.]?${name.slice(4)}`, 'i').test(p);
    });
    if (cc > 0 && cc < 8.0) {
      const wantBackend = installedVar('cuda12') ? 'cuda12' : 'vulkan';
      variantPatch = wantBackend;
      reasons.push(`${primary.name} 为 ${primary.smCode || ('cc ' + cc)} 架构：实测 CUDA 13.5 构建在 sm_75 上触发 PTX 工具链不兼容（驱动 CUDA 版本低于构建版本时直接 SIGABRT），已自动切换推荐后端为 ${wantBackend === 'cuda12' ? 'CUDA 12' : 'Vulkan'} 构建`);
    } else {
      if (installedVar('cuda13')) variantPatch = 'cuda13';
      else if (installedVar('cuda12')) variantPatch = 'cuda12';
      else variantPatch = launch.variant === 'vulkan' ? 'auto' : (ecfg.variant || 'auto');
    }
    const backendForPatch = variantPatch && variantPatch !== 'auto' ? variantPatch : 'auto';
    return buildLlamaBranchPatch({ base, launch, model, modelGiB, totalGiB, freeGiB, effGiB, cc, backendVariant: backendForPatch, reasons, gpuIds, primary, variantPatch, cpuThreads: (hw && hw.cpu && (hw.cpu.threads || hw.cpu.cores)) || 24 });
  }

  if (engineId === 'strata') {
    const tight = totalGiB < 14 || freeGiB < totalGiB * 0.6;
    const m = matchStrataFamily(model || {});
    // Measured on RTX 3080 Ti Laptop 16 GiB with Qwen4-35B-A3B:
    //  32k + KV int8 + reserve 1536: decode 104.33 t/s, prefill 1653 t/s (beats 16k 99.73 t/s and q4_0 101.56 t/s).
    const isQwen4 = /qwen4/.test(String(m.family || ''));
    const isNativePack = model && (model.format === 'strata' || String(model.path || '').endsWith('.strata'));
    const enableMtp = isQwen4 && !tight && totalGiB >= 15;
    const enableVision = isQwen4 && !tight;
    const smallVram = totalGiB < 13;
    const patch = Object.assign(base, {
      context: smallVram ? '32k' : (tight ? '16k' : '32k'),
      kv: smallVram ? 'int8' : (tight ? 'q4_0' : 'int8'),
      vramReserveMib: smallVram ? 768 : (tight ? 1024 : 1536),
      vision: enableVision ? (isNativePack ? 'gpu' : 'on') : 'off',
      tune: 'skip',
      mtp: enableMtp ? 'on' : 'off',
      parallel: 1,
      // 保持 auto，避免把当前模型的 family/modelSize 固化到持久配置后，换模型时仍按旧 family 路由。
      strataFamily: 'auto',
      modelSize: 'auto'
    });
    if (smallVram) {
      reasons.push(`Strata 8GB 显卡实测最优方案（RTX 2080 Super sm_75）：上下文 32k、KV int8、显存预留 ${patch.vramReserveMib} MiB、保持 drafting auto（保留后缀草稿加速，实测比强制 drafting off 快约 3%）。实测 IQ4_XS 文本 67.6~71.0 t/s（峰值仅 6.82 GiB）、IQ3_XXS 60.1 t/s、IQ3_S 60.1 t/s（预留 768 比 1024 专家缓存更充足，又比 640 多留 0.13 GiB 安全余量）`);
      reasons.push('8GB 实测 MTP on 未提升解码（59~60 t/s）且首次加载多花约 140s，默认关闭 MTP；GGUF 默认识别同目录 mmproj 情况默认关闭视觉，若模型目录自带 mmproj（如 IQ3_S）手动开启 vision on 实测文本仍有 60 t/s、读图首字 1.74s、读图解码 81.4 t/s（原生 .strata 包常驻视觉则会把文本从 ~45 拖到 ~30 t/s）');
    } else if (enableMtp) {
      reasons.push(`Strata 推荐（重启后实测双料最优：MTP+视觉同开文本解码 132.5 t/s、读图解码 155.1 t/s、首图 1.50s、峰值显存仅 14.14 GiB）：上下文 32k、KV int8、预留 1536 MiB、开启 MTP 草稿与视觉`);
      reasons.push('提示：首次开启 MTP 会准备草稿文件使首次加载耗时约 4 分钟，此后热启动加载恢复至约 92 秒；保持 family/modelSize 为 auto 跟随所选模型自动路由');
    } else {
      reasons.push(`Strata 推荐：当前模型匹配路由 ${m.family}（保持 auto），上下文 ${patch.context}、KV ${patch.kv}、预留显存 ${patch.vramReserveMib} MiB（显存偏紧或非 Qwen4 模型，保守关闭 MTP 与视觉以保证稳定加载）`);
    }
    return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons };
  }

  // basalt
  // Measured with Muse-Glimmer-1.5-30B STQ .basalt on 16 GiB (after reboot):
  //  16k nvfp4 r1200 spec 4 gives 54.46 t/s pure-text; with vision dynamic enabled: text 64.85 t/s, vision 49.09 t/s, peak 13.84 GiB.
  //  STQ .basalt packs encode images inside the engine and ONLY accept --vision dynamic (reject cpu / GPU index).
  //  spec 4/8 at 32k context previously OOM'd, so spec 4 is only enabled when maxContext <= 16384.
  const isDenseBasalt = model && (model.family === 'muse' || /glimmer/i.test(String(model.name || '') + String(model.path || '')));
  const isStqBasalt = isDenseBasalt || /stq|muse|glimmer/i.test(String(model && (model.name || '') + ' ' + (model.path || '')));
  if (cc >= 7.5 && cc < 8.0) {
    // RTX 20 系 (sm_75) 2080S 8GB 实测最优：kv=int8 + spec=4 + 默认显存预留(0)，32K 内稳定 76~81 t/s，视觉 dynamic 可用
    const sm75Ctx = totalGiB >= 12 ? 32768 : 16384;
    const sm75Patch = Object.assign({}, base, {
      gpu: gpuIds,
      kv: 'int8',
      maxContext: sm75Ctx,
      maxRunning: 1,
      vramReserveMib: '',
      kvResident: '',
      residentExperts: false,
      spec: '4',
      vision: isStqBasalt ? 'dynamic' : 'off',
      gpuMode: ids.length > 1 ? (launch.gpuMode || 'split') : ''
    });
    reasons.push(`Basalt 20 系 sm_75 实测推荐：KV int8（比 nvfp4 快约 10%，fp16 在 64KiB 共享内存下不可用）、上下文 ${sm75Ctx}、spec=4 投机解码（8K/16K/32K 实测 76~81 t/s，较 spec=0 提速约 30%）、显存预留留空走引擎默认（实测优于预留 768/1200 MiB）、关闭常驻专家`);
    reasons.push(`超长上下文建议：128K/256K 同样保持 int8 + spec=4（实测 57~65 t/s 三暗号全中）；256K 建议加 kv-resident=32768 让部分 KV 放内存以提升专家缓存命中率（解码 +12~18%）；kv=fp16 在 sm_75 不可用。若模型包含视觉投影可将视觉设为 dynamic（已实测支持图像/双图多模态）`);
    if (variantPatch === 'auto') variantPatch = 'local-sm75';
    return { ok: true, patch: sm75Patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch || 'local-sm75', reasons };
  }
  const maxContext = totalGiB >= 24 ? 32768 : (totalGiB >= 14 ? 16384 : 8192);
  const useSpec = maxContext <= 16384 && totalGiB >= 14 ? '4' : '';
  const patch = Object.assign(base, {
    gpu: gpuIds,
    kv: 'nvfp4',
    maxContext,
    maxRunning: 1,
    vramReserveMib: 1200,
    residentExperts: false,
    spec: useSpec,
    vision: isStqBasalt ? 'dynamic' : 'off',
    gpuMode: ids.length > 1 ? (launch.gpuMode || 'split') : ''
  });
  reasons.push(`Basalt 推荐（实测 ${maxContext <= 16384 ? '54.5~64.9 t/s' : '32.4 t/s'} 方案）：KV nvfp4、上下文 ${maxContext}、预留显存 1200 MiB、单并发、${useSpec ? '开启 spec=4 投机解码（16k 下实测比关闭提速约 67%，峰值显存 13.84 GiB）' : '32k 长上下文下关闭 spec 防 OOM'}、关闭常驻专家`);
  if (isStqBasalt) reasons.push('视觉设为 dynamic（STQ 模型包图像编码内建于引擎，实测仅支持 dynamic，传 cpu 或显卡编号会被拒绝；开启视觉后纯文本速度不受影响）');
  if (ids.length > 1) reasons.push(`多卡 (${ids.join(',')}) 默认使用 split 层切分模式`);
  return { ok: true, patch, gpuIds, targetGpuIndex: primary.index, targetGpuName: primary.name, variant: variantPatch, reasons };
}

module.exports = {
  gpuCc,
  gpuCompatForEngine,
  selectTargetGpus,
  computeHardwareRecommendation,
  computeMemoryReliefPatch,
  recommendedBasaltVariantForGpu
};
