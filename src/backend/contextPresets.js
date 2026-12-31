'use strict';

/**
 * Context-aware hardware recommendation presets (16K ~ 1M + custom).
 *
 * Built on top of computeHardwareRecommendation (which handles GPU selection, engine
 * backend/variant matching, Basalt/Seppia compatibility fallback and model sidecar binding),
 * then overrides context-specific parameters per engine and model traits.
 *
 * Speed numbers are grounded in local benchmark runs on this machine:
 *  - RTX 3080 Ti Laptop 16 GiB (sm_86, CUDA 13.5 b13741 / Seppia / Strata / Basalt)
 *  - RTX 2080 Super 8 GiB (sm_75, Vulkan b13574 / Strata sm_75 build)
 * When a tier was not directly measured for the exact model size, values are marked
 * `measured: false` and explain the interpolation / extrapolation basis.
 */

const fs = require('fs');
const { gpuCc, gpuCompatForEngine, computeHardwareRecommendation } = require('./hardwareRecommend');
const { findModelVisionPath } = require('./modelIntegrity');
const { tokenizeExtraArgs, quoteArg } = require('./launchBuilder');

const CONTEXT_TIERS = [
  { key: '16k', label: '16K', tokens: 16384 },
  { key: '32k', label: '32K', tokens: 32768 },
  { key: '64k', label: '64K', tokens: 65536 },
  { key: '128k', label: '128K', tokens: 131072 },
  { key: '256k', label: '256K', tokens: 262144 },
  { key: '512k', label: '512K', tokens: 524288 },
  { key: '1m', label: '1M', tokens: 1048576 }
];

const MIN_CUSTOM_TOKENS = 2048;
const MAX_CUSTOM_TOKENS = 4194304;

const SEPPIA_KV_COMMON = ['auto', 'bf16', 'fp8', 'int8', 'seal4', 'seal42', 'seal3', 'seal2'];
const SEPPIA_KV_INKLING = ['auto', 'bf16', 'fp8', 'int8', 'k8v4', 'int4', 'fp4', 'tq4', 'tq3', 'seal4', 'seal42', 'seal3', 'seal2'];

function seppiaKvList(family) {
  return family === 'inkling2' ? SEPPIA_KV_INKLING.slice() : SEPPIA_KV_COMMON.slice();
}

function isExtraFlagMatch(token, flag, aliases = []) {
  const all = [flag, ...aliases];
  return all.some(a => token === a || token.startsWith(a + '='));
}

/**
 * Rebuild extraArgs cleanly: strip managed flags (and their values) then append fresh ones.
 */
function rebuildExtraArgs(extraArgs, pairs, removeFlags = []) {
  const tokens = tokenizeExtraArgs(extraArgs || '');
  const managed = pairs.map(p => p.flag);
  const allFlags = managed.concat(removeFlags);
  const aliasesFor = (f) => (f === '--n-cpu-moe' ? ['-ncmoe'] : f === '--threads' ? ['-t'] : []);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const hit = allFlags.find(f => isExtraFlagMatch(t, f, aliasesFor(f)));
    if (hit) {
      const exactOrShort = t === hit || aliasesFor(hit).includes(t) || t.startsWith(hit + '=') === false && !t.includes('=');
      if (exactOrShort && !t.includes('=')) {
        const next = tokens[i + 1];
        if (next && (!next.startsWith('-') || /^-\d+(?:\.\d+)?$/.test(next))) i++;
      }
      continue;
    }
    out.push(t);
  }
  for (const p of pairs) {
    if (p.value === '' || p.value === null || p.value === undefined) continue;
    out.push(p.flag, String(p.value));
  }
  return out.map(quoteArg).join(' ');
}

function modelTraits(model) {
  const m = model || {};
  const text = `${m.family || ''} ${m.name || ''} ${m.path || ''}`;
  const isMuse = m.family === 'muse' || /glimmer/i.test(text);
  const isInkling = m.family === 'inkling2' || /inkling/i.test(text);
  const isQwen4 = m.family === 'qwen4' || /qwen4/i.test(text);
  const isMoe = !isMuse && (m.isMoE === true || /moe|a3b|qwen4|qwen3[._-]?6/i.test(text));
  const modelGiB = Number(m.sizeGiB || (m.sizeBytes ? m.sizeBytes / 1073741824 : 0)) || 0;
  const mmprojPath = model ? (findModelVisionPath(model) || '') : '';
  let mmprojGiB = mmprojPath ? 1.0 : 0;
  try { if (mmprojPath && fs.existsSync(mmprojPath)) mmprojGiB = fs.statSync(mmprojPath).size / 1073741824; } catch (_) {}
  return {
    modelGiB,
    isMuse,
    isMoe,
    isQwen4,
    isInkling,
    hasMmproj: Boolean(mmprojPath),
    mmprojPath,
    mmprojGiB: +mmprojGiB.toFixed(2),
    isNativeStrata: Boolean(m && (m.format === 'strata' || /\.strata$/i.test(String(m.path || '')))),
    isStqBasalt: /stq|muse|glimmer/i.test(text)
  };
}

function formatTokensLabel(tokens, isCustom) {
  let base;
  if (tokens >= 1048576 && tokens % 1048576 === 0) base = `${tokens / 1048576}M`;
  else if (tokens % 1024 === 0) base = `${tokens / 1024}K`;
  else base = `${tokens}`;
  return isCustom ? `${base}（自定义）` : base;
}

function kvLabelBytesPerToken(traits, kv) {
  const q = String(kv || '').toLowerCase();
  if (traits.isQwen4 || traits.isMoe) {
    // Qwen4-35B-A3B: 40 layers (30 SSM linear + ~10 QSA full attention, 2 KV heads).
    // Measured: 512K q4_0 KV ~ 2.88 GB -> ~5760 B/token.
    if (q === 'q4_0' || q === 'nvfp4' || q === 'k8v4') return 5760;
    if (q === 'int8' || q === 'q8_0' || q === 'fp8') return 11000;
    return 22000;
  }
  // Dense 30B-class (Muse-Glimmer etc.): KV cache much larger per token than Qwen4 hybrid.
  // Calibrated with measured Muse IQ4_XS 16K q4_0 full-offload peak 14.34 GiB on 16GB.
  if (q === 'q4_0') return 24000;
  if (q === 'int8' || q === 'q8_0' || q === 'fp8') return 48000;
  return 92000;
}

function scaleSpeed(baseTps, modelGiB, refGiB = 29.8) {
  if (!modelGiB || !baseTps) return baseTps;
  const factor = Math.min(1.22, Math.max(0.62, Math.pow(refGiB / Math.max(4, modelGiB), 0.45)));
  return +(baseTps * factor).toFixed(1);
}

function buildSpeed(o, baseTps, opts = {}) {
  const { traits, gpu } = o;
  const refGiB = opts.refGiB || 29.8;
  const scaleModel = opts.noModelScale ? false : true;
  const sizeClose = !traits.modelGiB || Math.abs(traits.modelGiB - refGiB) <= 1.6;
  const measured = Boolean(opts.measured) && sizeClose && gpu.kind === opts.gpuKind;
  const decodeTps = scaleModel ? scaleSpeed(baseTps, traits.modelGiB, refGiB) : baseTps;
  const filledBase = opts.filledDecodeTps !== undefined ? opts.filledDecodeTps : baseTps * 0.94;
  const prefillBase = opts.prefillTps || 0;
  const baseBasis = opts.measuredBasis || `本机 ${gpu.name} 实测`;
  let note = opts.note || '';
  if (measured && opts.visionOn) note = (note ? note + '；' : '') + '基准为纯文本实测：当前已开启视觉，显存估算已计入视觉编码器占用，纯文本对话仍接近该速度';
  return {
    decodeTps: decodeTps ? +Number(decodeTps).toFixed(1) : null,
    filledDecodeTps: filledBase ? +Number(scaleModel ? scaleSpeed(filledBase, traits.modelGiB, refGiB) : filledBase).toFixed(1) : null,
    prefillTps: prefillBase ? Math.round(scaleModel ? scaleSpeed(prefillBase, traits.modelGiB, refGiB) : prefillBase) : null,
    measured,
    basis: measured
      ? baseBasis
      : (opts.estimateBasis || (opts.measuredBasis ? `参照实测按当前模型/配置折算估算：${baseBasis}` : '按同显卡同引擎实测档位插值估算')),
    note
  };
}

function finalizePlan(base, params) {
  const o = base._ctx;
  const { gpu, traits } = o;
  const riskOrder = { ok: 0, warn: 1, bad: 2 };
  let riskLevel = params.riskLevel || 'ok';
  const estPeak = params.peakVramGiB !== undefined && params.peakVramGiB !== null
    ? +Number(params.peakVramGiB).toFixed(2) : null;
  if (estPeak !== null && gpu.totalGiB > 0) {
    if (estPeak > gpu.totalGiB - 0.35 && riskOrder[riskLevel] < 2) riskLevel = 'bad';
    else if (estPeak > gpu.totalGiB - 1.0 && riskOrder[riskLevel] < 1) riskLevel = 'warn';
  }
  const riskLabelMap = { ok: '余量充足', warn: '显存偏紧/需留意', bad: '显存不足风险高' };
  const notes = (params.notes || []).slice();
  if (o.formatWarning) notes.unshift(o.formatWarning);
  if (params.modelAdvice) notes.push(params.modelAdvice);

  const details = params.paramDetails.slice();
  details.push({
    label: `峰值显存估算 ≈ ${estPeak !== null ? estPeak.toFixed(2) + ' GiB' : '随负载变化'} / 目标卡 ${gpu.totalGiB.toFixed(1)} GiB`,
    desc: estPeak !== null && estPeak > gpu.totalGiB - 1.2
      ? '预计峰值接近显卡可用显存上限：若后台还有浏览器/桌面大型特效或其他程序占显存，建议用一键自检自动减压或下调一档上下文。'
      : '预留了一定显存安全余量供 KV 波动、CUDA Graph 与运行时缓冲使用。'
  });

  return {
    key: params.key,
    label: params.label,
    tokens: params.tokens,
    badge: params.badge || '',
    riskLevel,
    riskLabel: riskLabelMap[riskLevel] || '',
    feasible: riskLevel !== 'bad',
    contextValue: params.contextValue,
    patch: params.patch,
    variant: params.variant || base.variant || null,
    speed: params.speed,
    peakVramGiB: estPeak,
    paramChips: params.paramChips || [],
    paramDetails: details,
    reasons: (params.reasons || []).slice(),
    notes
  };
}

/* ---------------- Strata ---------------- */

function buildStrataPlan(base, tier, opts = {}) {
  const o = base._ctx;
  const { gpu, traits } = o;
  const tokens = tier.tokens;
  const is8 = gpu.totalGiB < 13;
  const isQwen4 = traits.isQwen4;
  const inkling = traits.isInkling;
  let kv = 'q4_0', mtp = 'off', reserve = 1536, vision = 'off';
  let speed, badge = '', riskLevel = 'ok', reasons = [], extraDetails = [];
  const kvFixed = inkling ? 'fp8' : null;
  const nativeVis = traits.isNativeStrata ? 'gpu' : 'on';

  if (is8) {
    // 8GB (RTX 2080 Super sm_75 measured)
    if (tier.key === '16k') {
      kv = 'q4_0'; reserve = 1024; mtp = 'off';
      vision = traits.hasMmproj && !inkling ? 'on' : 'off';
      badge = '8G 短上下文档';
      riskLevel = 'ok';
      speed = buildSpeed(o, 61.3, { gpuKind: 'sm_75', measured: true, refGiB: 29.8, filledDecodeTps: 57, prefillTps: 950, measuredBasis: '2080S 实测 16k q4_0 r1024（mtp off，suffix 草稿开启）短文本约 61.3 t/s、预填约 950~1000 t/s' });
    } else if (tier.key === '32k') {
      kv = 'int8'; reserve = 768; mtp = 'off'; vision = 'off';
      badge = '2080S 实测最优';
      riskLevel = 'ok';
      speed = buildSpeed(o, 67.6, { gpuKind: 'sm_75', measured: true, refGiB: 29.8, filledDecodeTps: 63, prefillTps: 925, measuredBasis: '2080S 实测 32k int8 r768 drafting=auto：IQ4_XS 67.6~71.04 t/s、预填 870~926 t/s、峰值仅 6.82 GiB' });
      reasons.push('2080S 黄金组合：32k int8 + 预留 768 MiB 让更多专家驻留显存（比预留 1536 明显更快），保留默认草稿策略');
    } else if (tier.key === '64k') {
      kv = 'q4_0'; reserve = 1024; mtp = 'off'; vision = 'off';
      badge = '8G 中长篇档';
      riskLevel = 'ok';
      speed = buildSpeed(o, 53.54, { gpuKind: 'sm_75', measured: true, refGiB: 26.8, filledDecodeTps: 49, prefillTps: 943, measuredBasis: '2080S 实测 64k q4_0 r1024 mtp off 解码 53.54 t/s、预填 943 t/s、峰值 6.58 GiB' });
    } else if (tier.key === '128k') {
      kv = 'q4_0'; reserve = 1280; mtp = 'off'; vision = 'off';
      badge = '8G 显存吃紧';
      riskLevel = 'warn';
      speed = buildSpeed(o, 46, { gpuKind: 'sm_75', measured: false, refGiB: 26.8, filledDecodeTps: 40, prefillTps: 880, estimateBasis: '由 64k 实测 53.5 t/s 与 128k 专家缓存缩减趋势估算' });
    } else {
      const scale = { '256k': [26, 2048], '512k': [18, 2304], '1m': [12, 2560] }[tier.key] || [20, 2304];
      kv = 'q4_0'; reserve = scale[1]; mtp = 'off'; vision = 'off';
      badge = '8G 极限挑战';
      riskLevel = 'bad';
      speed = buildSpeed(o, scale[0], { gpuKind: 'sm_75', measured: false, filledDecodeTps: scale[0] * 0.85, prefillTps: 650, estimateBasis: '按 KV 占比激增导致专家显存缓存锐减推算（未实测，存在 OOM 可能）' });
      reasons.push('8GB 显存开超长上下文会大幅压缩专家缓存，速度骤降且容易 OOM；强烈建议改用 llama.cpp（CPU 专家卸载）处理超长上下文');
    }
  } else {
    // 16GB class (measured on RTX 3080 Ti Laptop 16 GiB)
    if (tier.key === '16k') {
      kv = kvFixed || 'q4_0'; mtp = isQwen4 ? 'on' : 'off'; reserve = 1536;
      vision = traits.hasMmproj || traits.isNativeStrata ? nativeVis : 'off';
      badge = mtp === 'on' ? '实测极速首选' : '16K 均衡实测';
      speed = mtp === 'on'
        ? buildSpeed(o, 146.95, { gpuKind: 'sm_86', measured: true, requireNoMmproj: true, visionOn: false, refGiB: 29.8, filledDecodeTps: 151, prefillTps: 2542, measuredBasis: '3080Ti 实测 16k q4_0 + MTP on：短代码 146.95 t/s、10.3K 后 154.6 t/s、预填 ~2542~2754 t/s、草稿接受率 75.6%、峰值 14.14 GiB' })
        : buildSpeed(o, 106.65, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 104.9, prefillTps: 2554, measuredBasis: '3080Ti 实测 16k q4_0（mtp off，suffix 草稿开启）：短代码 106.65 t/s、10.3K 后 104.9 t/s、预填 ~2554 t/s、峰值 14.13 GiB' });
      if (vision !== 'off') speed.note = '同时开启视觉（实测 Qwen4 MTP+视觉同开文本 ~132.5 t/s、带图解码最高 155.08 t/s）';
      reasons.push('16GB 首选甜点档：q4_0 KV + MTP on，实测短代码 146.95 t/s 且峰值显存仅 14.14 GiB（比 32k int8 MTP 的 15.36 GiB 更从容）');
    } else if (tier.key === '32k') {
      kv = kvFixed || 'int8'; mtp = isQwen4 ? 'on' : 'off'; reserve = 1536;
      vision = traits.hasMmproj || traits.isNativeStrata ? nativeVis : 'off';
      badge = mtp === 'on' ? '短代码峰值最高' : '32K 均衡实测';
      riskLevel = mtp === 'on' ? 'warn' : 'ok';
      speed = mtp === 'on'
        ? buildSpeed(o, 155.85, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 149.3, prefillTps: 2820, measuredBasis: '3080Ti 实测 32k int8 + MTP on：短代码 155.85 t/s、23.3K 填充后仍 149.3 t/s、23K 预填 3336 t/s、接受率 77.9%' })
        : buildSpeed(o, 105.8, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 102.9, prefillTps: 2851, measuredBasis: '3080Ti 实测 32k（mtp off，suffix 草稿开启）：短代码 105.8 t/s、23.3K 后 102.9 t/s、预填 2851~3290 t/s、峰值 14.13 GiB' });
      extraDetails.push({ label: '为什么标注「峰值贴边」', desc: '本机实测 32k int8 MTP on 峰值显存达 15.36 GiB（16GB 卡只剩约 0.5 GiB 余量），而 16k q4_0 MTP on 峰值仅 14.14 GiB。后台程序较多时请优先选 16K。' });
    } else if (tier.key === '64k') {
      kv = kvFixed || 'q4_0'; mtp = 'off'; reserve = 1536;
      vision = traits.hasMmproj || traits.isNativeStrata ? nativeVis : 'off';
      badge = '64K 稳定实测';
      speed = buildSpeed(o, 104.6, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 100.6, prefillTps: 2573, measuredBasis: '3080Ti 实测 64k q4_0 mtp off（保留 suffix 草稿）：解码 104.6 t/s、23K 后 100.6 t/s、预填 2573 t/s、峰值 14.13 GiB' });
    } else if (tier.key === '128k') {
      kv = kvFixed || 'q4_0'; mtp = 'off'; reserve = 1536;
      vision = traits.hasMmproj || traits.isNativeStrata ? nativeVis : 'off';
      badge = '128K 实测推荐';
      speed = buildSpeed(o, 106.7, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 99.8, prefillTps: 2557, measuredBasis: '3080Ti 实测 128k q4_0 mtp off：解码 106.7 t/s、23K 后 99.8 t/s、预填 ~2557 t/s、峰值 14.13 GiB' });
    } else if (tier.key === '256k') {
      kv = kvFixed || 'q4_0'; mtp = 'off'; reserve = 1664;
      vision = traits.hasMmproj || traits.isNativeStrata ? nativeVis : 'off';
      badge = '原生窗口上限';
      riskLevel = 'ok';
      speed = buildSpeed(o, 95, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 89, prefillTps: 2200, estimateBasis: '按 128k 实测 106.7 t/s 与专家缓存随 KV 扩大而缩减推算（未实跑 256K）' });
    } else if (tier.key === '512k') {
      kv = kvFixed || 'q4_0'; mtp = 'off'; reserve = 1792; vision = 'off';
      badge = '超长外推档';
      riskLevel = 'warn';
      speed = buildSpeed(o, 82, { gpuKind: 'sm_86', measured: false, filledDecodeTps: 74, prefillTps: 1800, estimateBasis: '按 128K 实测曲线外推估算（未实测 512K）' });
      reasons.push('Qwen4 原生训练上下文约 256K，512K 由 Strata 自动做 RoPE 外推；为省显存本档默认关闭视觉与 MTP');
    } else {
      kv = kvFixed || 'q4_0'; mtp = 'off'; reserve = 2048; vision = 'off';
      badge = '百万字极限档';
      riskLevel = 'warn';
      speed = buildSpeed(o, 68, { gpuKind: 'sm_86', measured: false, filledDecodeTps: 58, prefillTps: 1500, estimateBasis: '按 128K 实测曲线外推估算（未实测 1M，RoPE 外推损失与速度衰减需实测确认）' });
      reasons.push('1M 超出原生训练长度（Strata 自动加 RoPE 外推，--plan 已验证参数合法），适合冷启动长文检索而非频繁全量重算');
    }
    if (inkling) {
      kv = 'fp8';
      extraDetails.push({ label: 'Inkling 模型 KV 固定 fp8', desc: 'Inkling-2-Mini 仅支持 fp16/fp8/k8v4/k8v8，启动器已锁定为 fp8。' });
    }
  }

  // Explain why mtp off still fast
  if (mtp === 'off') {
    extraDetails.push({
      label: 'mtp off ≠ 完全无投机加速',
      desc: 'Strata 在 mtp off 且 drafting=auto 时仍内置 suffix draft 后缀草稿（实测接受率约 34%~48%），所以 64K/128K 仍能保持 100+ t/s。'
    });
  }
  extraDetails.push({
    label: '为什么不推荐 KV nvfp4',
    desc: '实测本机 Strata v0.2.42 二进制不支持 nvfp4 KV（--plan 会警告并回退为 int8），且 Qwen4 上 NVFP4 与 Q4_0 每 token 字节数相同，因此选 q4_0/int8。'
  });

  const contextVal = tier.key === 'custom' ? String(tokens) : tier.key;
  const patch = Object.assign({}, base.patch, {
    context: contextVal,
    kv,
    mtp,
    drafting: 'auto',
    vision: kvFixed && !isQwen4 && vision !== 'off' ? 'off' : vision,
    tune: 'skip',
    parallel: 1,
    vramReserveMib: reserve,
    strataFamily: 'auto',
    modelSize: 'auto'
  });

  const chipList = [
    `KV ${kv}`, mtp === 'on' ? 'MTP on' : 'suffix 草稿', `预留 ${reserve}M`,
    patch.vision === 'off' ? '视觉 off' : `视觉 ${patch.vision}`, 'drafting auto'
  ];
  const details = [
    { label: `上下文 --context ${contextVal}`, desc: tier.tokens > 262144 ? '超出模型原生约 256K 训练窗口时由 Strata 自动执行 RoPE 外推；超长上下文首次预填需要数分钟，日常对话尽量复用已有会话前缀。' : 'Qwen4 原生窗口内上下文，无需外推；首次长文档预填速度约 2500~3300 t/s。' },
    { label: `KV 精度 --kv ${kv}`, desc: kv === 'q4_0' ? '4-bit KV 量化，把显存留给专家缓存；实测 16K~128K 下峰值显存稳定在 ~14.13 GiB。' : kv === 'int8' ? '8-bit KV 量化，精度最稳；32K 档与 MTP 搭配实测短代码峰值达 155.85 t/s。' : '8-bit 浮点 KV（fp8），Inkling 模型受支持的量化格式。' },
    { label: `MTP 投机 --mtp ${mtp}`, desc: mtp === 'on' ? '开启模型自带 MTP 草稿层，本机实测短代码提速至 147~156 t/s（接受率 75%~78%）。首次开启需本地解包草稿权重数分钟，之后复用缓存。' : '关闭模型自带 MTP 草稿层以节省显存和验证开销；保留内置 suffix 草稿加速。' },
    { label: `草稿策略 --drafting auto（保持默认）`, desc: '实测强制 drafting off 反而略慢（2080S 上 67.6 vs 65.7 t/s），保持 auto 让 Strata 自动启用内置后缀草稿。' },
    { label: `预留显存 --vram-reserve-mib ${reserve}`, desc: is8 ? '8GB 卡实测预留 768 MiB 比 1024/1536 更能让专家驻留显存；过小（如 640）则会贴满显存。' : '预留给 KV/运行时的显存余量；剩余显存由专家缓存（--expert-cache auto）自动填充，因此上下文变长时峰值显存大致稳定，代价是专家缓存比例略降。' },
    { label: `视觉 --vision ${patch.vision}`, desc: patch.vision === 'off' ? '当前模型目录未找到 mmproj、为超长上下文省显存或按小显存默认策略关闭视觉。' : `已检测到视觉投影/原生包，采用 ${patch.vision} 模式（GPU 编码图片，避免 CPU 编码高延迟）。` },
    { label: '预填架构说明：原生层外层（layer-major）预填', desc: 'Strata 原生引擎在预填时内部就采用层外层顺序（每层专家权重加载一次扫过整批提示块，配置中 --prefill 4096），因此本机 MoE 预填可达 2500~3300 t/s，无需额外开启外部 KV 卸载库。' }
  ].concat(extraDetails);

  return finalizePlan(base, {
    key: tier.key, label: tier.label, tokens, contextValue: contextVal,
    badge, riskLevel, patch, variant: base.variant || null, speed,
    peakVramGiB: is8
      ? (tier.key === '16k' ? (vision !== 'off' ? 6.83 : 6.82) : tier.key === '32k' ? 6.82 : tier.key === '64k' ? 6.58 : Math.min(7.75, 6.6 + (reserve - 1024) / 3072))
      : (tier.key === '32k' && mtp === 'on' ? 15.36 : (tier.key === '16k' || tier.key === '32k') && mtp === 'off' ? 14.13 : (tier.key === '512k' ? 14.45 : tier.key === '1m' ? 14.65 : 14.13)),
    paramChips: chipList, paramDetails: details, reasons,
    notes: is8 && reserve >= 1280 ? ['如启动报显存不足，可使用「一键自检修复并重启」自动下调上下文或增大显存预留'] : []
  });
}

/* ---------------- llama.cpp ---------------- */

function buildLlamaPlan(base, tier, opts = {}) {
  const o = base._ctx;
  const { gpu, traits } = o;
  const tokens = tier.tokens;
  const moe = traits.isMoe;
  const isSmall = gpu.totalGiB < 13;
  const cc = gpu.cc;
  // Backend variant already computed in base.variant (cuda13 for sm_86, vulkan for sm_75 etc.)
  let kvType = 'q4_0', ctx = String(tokens), ncm = 0, mc = 0, threads = 8, gl = '99';
  let vision = 'off', mmprojOffload = true;
  let speed, badge = '', riskLevel = 'ok', reasons = [], extraDetails = [], peak = 12;

  // Baseline ncm for 16GB MoE calibrated with latest benchmark on UD-IQ4_XS (29.8 GiB):
  // ncm25 + mc4096 + load-mode none + t8 gave 76.48 t/s vs old ncm14 + mc1024 only 49.22 t/s.
  const ncm16Base = Math.max(18, Math.min(32, Math.round(25 + (traits.modelGiB - 29.8) * 0.8)));
  const ncm8Base = traits.modelGiB >= 29.2
    ? Math.min(36, Math.max(29, Math.round(29 + (traits.modelGiB - 29.8))))
    : Math.min(35, Math.max(32, Math.round(32 + (traits.modelGiB - 27.8) * 1.5)));

  const visionForTier = (maxTok) => (traits.hasMmproj && tokens <= maxTok ? 'auto' : 'off');
  const mmExtra = (v) => (v !== 'off' ? Math.max(0.4, traits.mmprojGiB * 0.9) : 0);

  if (moe) {
    if (!isSmall) {
      // 16GB / 24GB+ MoE path
      const big24 = gpu.totalGiB >= 22;
      const ncmUse = big24 ? Math.max(8, ncm16Base - 12) : ncm16Base;
      vision = visionForTier(65536);
      threads = tokens >= 65536 ? 6 : 8;
      if (tier.key === '16k' || (tier.key === 'custom' && tokens <= 24576)) {
        ncm = ncmUse; mc = 4096;
        badge = '实测均衡首选';
        speed = buildSpeed(o, 76.48, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 73.0, prefillTps: 940, requireNoMmproj: true, visionOn: vision !== 'off', measuredBasis: '3080Ti 16G 实测 IQ4_XS（ncm25 mc4096 load-mode none t8 q4_0）：短代码 76.48 t/s、散文 74.78 t/s、10.3K 后仍 73.0 t/s、预填 940~1005 t/s、峰值 13.18 GiB、加载仅 16s' });
        peak = 13.18 + mmExtra(vision);
      } else if (tier.key === '32k') {
        ncm = ncmUse; mc = 3072;
        badge = '日常长对话';
        speed = buildSpeed(o, 73, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 69, prefillTps: 960, estimateBasis: '按 16K 实测 76.5 t/s 与 128K 实测 60.1 t/s 插值估算' });
        peak = 12.7 + mmExtra(vision);
      } else if (tier.key === '64k') {
        ncm = ncmUse; mc = 2560;
        badge = '中长文兼顾';
        speed = buildSpeed(o, 66, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 60, prefillTps: 860, estimateBasis: '由 16K/128K 实测档位插值估算（mc 2560 平衡专家缓存与 KV）' });
        peak = 12.2 + mmExtra(vision);
      } else if (tier.key === '128k') {
        ncm = ncmUse; mc = 2048; threads = 6;
        badge = '128K 实测推荐';
        speed = buildSpeed(o, 60.11, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 55.5, prefillTps: 850, requireNoMmproj: true, visionOn: vision !== 'off', measuredBasis: '3080Ti 16G 实测 128K（q4_0 KV 全放显存、ncm25 mc2048 t6）：短代码 60.11 t/s、23K 后 54.69 t/s、峰值仅 12.09 GiB' });
        peak = 12.09 + mmExtra(vision);
      } else if (tier.key === '256k') {
        ncm = Math.min(34, ncmUse + 1); mc = 1536; threads = 6;
        badge = '256K 长文档档';
        speed = buildSpeed(o, 59, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 55, prefillTps: 650, estimateBasis: '介于 128K(60.1) 与 512K(57.0) 实测之间的插值估算' });
        peak = 13.35;
      } else if (tier.key === '512k') {
        ncm = ncmUse; mc = 1024; threads = 6; vision = 'off';
        badge = '512K 实测可用';
        speed = buildSpeed(o, 57.01, { gpuKind: 'sm_86', measured: true, refGiB: 29.8, filledDecodeTps: 52.5, prefillTps: 506, measuredBasis: '3080Ti 16G 实测 512K（q4_0 KV 全放显存、mc1024 ncm25 t6）：短代码 57.01 t/s、23.3K 后 52.47 t/s、预填 458~506 t/s、峰值 14.51 GiB、加载 10s' });
        peak = 14.51;
      } else {
        ncm = Math.min(36, ncmUse + 5); mc = 512; threads = 6; vision = 'off';
        badge = '1M 极限尝试';
        riskLevel = 'bad';
        speed = buildSpeed(o, 48, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 42, prefillTps: 400, estimateBasis: '按 512K 实测 57 t/s 并考虑 KV 翻倍后专家/权重驻留减少推算（未实测，OOM 风险高）' });
        peak = 16.3;
        reasons.push('16GB 显存跑 1M：Qwen4 q4_0 KV 约需 5.7 GB，已把 ncm 加到 ' + ncm + '、mc 缩到 512 腾显存，但仍很可能 OOM；若失败可用「一键自检修复并重启」自动降档');
      }
      extraDetails.push({
        label: '为什么推荐 --n-cpu-moe ' + ncm + ' 配 --moe-cache-mib ' + mc,
        desc: '实测本机最新数据：旧默认 ncm14+mc1024 套在 29.8G 的 UD-IQ4_XS 上只有 49.2 t/s；改为 ncm25+mc4096 直接升到 76.5 t/s（+55%）。把更多冷专家放 CPU、高频专家缓存进独立显存区，比单纯压 ncm 更高效。'
      });
      extraDetails.push({
        label: '为什么不默认开启 DFlash2 投机',
        desc: '实测 llama.cpp 使用 DFlash2 参数组合（Sagittarius-A 草稿）短代码只有 52.66 t/s（草稿接受率仅 14.6%），比不开投机（76.48 t/s）还慢 31%，因此默认不开投机。'
      });
      extraDetails.push({
        label: 'Qwen4 混合注意力结构红利',
        desc: '该模型 40 层里约 30 层为线性注意力（SSM 状态固定大小）、仅约 10 层全注意力，因此 512K 的 q4_0 KV 只占 ~2.88 GB，16GB 显卡可以直接把 KV 放显存，无需 BasinKV。'
      });
    } else {
      // 8GB (2080S sm_75) MoE path
      threads = 20;
      ncm = ncm8Base;
      mc = traits.modelGiB >= 29.2 ? 0 : 1024;
      vision = visionForTier(16384);
      if (vision !== 'off') mc = 0; // measured: avoid moe-cache with mmproj on 8GB to prevent spikes
      const tFlag = threads;
      if (tier.key === '16k' || (tier.key === 'custom' && tokens <= 16384)) {
        badge = '8G 实测最优';
        riskLevel = 'ok';
        const useMc = mc > 0 && vision === 'off';
        const baseDec = traits.modelGiB >= 29.2 ? (vision !== 'off' ? 24 : 28.48) : (useMc ? 30.65 : 31.45);
        speed = buildSpeed(o, baseDec, { gpuKind: 'sm_75', measured: true, refGiB: traits.modelGiB >= 29.2 ? 29.8 : 26.8, filledDecodeTps: baseDec * 0.92, prefillTps: 400, estimateBasis: '2080S 8G 实测（Vulkan b13574）' });
        peak = traits.modelGiB >= 29.2 ? (vision !== 'off' ? 6.8 : 7.13) : (useMc ? 6.6 : 7.4);
        if (vision !== 'off') peak = 7.2;
        ncm = vision !== 'off' ? Math.min(36, ncm + 2) : ncm;
      } else if (tier.key === '32k') {
        mc = 0; ncm = Math.min(38, ncm8Base + 2); vision = 'off';
        badge = '8G 长对话档';
        riskLevel = 'warn';
        speed = buildSpeed(o, 26, { gpuKind: 'sm_75', measured: false, filledDecodeTps: 23, prefillTps: 395, estimateBasis: '参考 2080S 实测 32k ncm28 与 16K ncm32 表现估算（关闭 mc 预留峰值）' });
        peak = 7.2;
      } else if (tier.key === '64k') {
        mc = 0; ncm = Math.min(40, ncm8Base + 4); vision = 'off';
        badge = '8G 显存极限';
        riskLevel = 'warn';
        speed = buildSpeed(o, 21, { gpuKind: 'sm_75', measured: false, filledDecodeTps: 18, prefillTps: 360, estimateBasis: '8GB 下 KV 增大挤压 GPU 专家层，按实测趋势估算' });
        peak = 7.35;
      } else {
        mc = 0; ncm = Math.min(40, ncm8Base + 6); vision = 'off';
        badge = '8G 高风险档';
        riskLevel = 'bad';
        speed = buildSpeed(o, tier.key === '128k' ? 16 : 9, { gpuKind: 'sm_75', measured: false, filledDecodeTps: tier.key === '128k' ? 12 : 6, prefillTps: 300, estimateBasis: 'KV 占满显存导致专家大量留在 CPU，推算解码大幅下降（极易 OOM）' });
        peak = 7.7;
        reasons.push('8GB 显卡不建议用 llama.cpp 跑 128K 以上上下文：请选择 16K/32K，或改用 Strata（32K 实测可达 67.6 t/s）');
      }
      extraDetails.push({
        label: `CPU 专家层 --n-cpu-moe ${ncm} 与 moe-cache ${mc}`,
        desc: mc > 0 ? `8GB 实测小体积量化（<29.2G）配 mc${mc} 专家缓存最快（30.65 t/s，峰值 6.60 GiB）；但 ≥29.2G 的 IQ4_XS 开缓存会抖动反降速（19.9 t/s），故 ${traits.modelGiB >= 29.2 ? '已关闭缓存' : '保留缓存'}。` : '8GB 大体积量化或长上下文下关闭 moe-cache 可防止显存抖动与尖峰 OOM（实测 IQ4_XS 带 mc256 反降至 19.9 t/s，无缓存 28.48 t/s）。'
      });
      extraDetails.push({
        label: `线程 -t ${tFlag} 与 --load-mode none`,
        desc: `8GB 卡实测 -t ${tFlag}（物理核-4）配合 --load-mode none（关闭 mmap 减少页表抖动）表现最稳。切勿在 8GB 卡上对 mmproj 用 CPU 编码（首字 15.5s vs GPU 3.2s）。`
      });
    }

    // Expert weight-residency reuse (HKV layer-major prefill insight applied to llama.cpp physical ubatch).
    // Measured on 3080Ti Laptop 16GB (ncm25, mc4096, load-mode none, q4_0 KV, ctx 32768):
    //  - IQ4_XS 29.8G vision off: default ub512 -> 4K 1314.6 / 16K 1388.2 t/s, decode 77.6/76.1 t/s, peak 14.27 GiB;
    //    ub1024/b2048 -> 4K 1752.2 / 16K 1866.2 t/s (+33%/+34%), decode unchanged, peak +0.04 GiB;
    //    ub2048/b4096 -> 4K 2083.3 / 16K 2356.9 t/s (+58%/+70%), decode 77.5/75.3 t/s, peak 14.49 GiB.
    //  - IQ3_S 27.8G vision off: ub2048/b4096 -> 4K 2162.0 / 16K 2396.7 t/s (16K +68% vs base 1428.6), peak 13.92 GiB.
    //  - Vision ON (mmproj) with ub1024 hit 15.40 GiB peak (too tight on shared 16GB) -> keep default ubatch on vision tiers.
    let ubVal = '', bVal = '';
    if (!isSmall && gpu.cc >= 8 && vision === 'off') {
      if (tokens >= 524288) { ubVal = '1024'; bVal = '2048'; }
      else { ubVal = '2048'; bVal = '4096'; }
    }
    if (ubVal === '2048') {
      extraDetails.push({
        label: `预填块 -ub ${ubVal} / -b ${bVal}（专家驻留复用优化，实测预填 +58~70%）`,
        desc: '借鉴层外层（layer-major）预填的核心原理——让每批专家权重在一次加载中处理更多提示 token，减少专家权重跨块反复搬运。本机 3080Ti 16G 实测（ncm25 mc4096）：IQ4_XS 16K 预填从 1388 升到 2357 t/s（+70%）、IQ3_S 从 1429 升到 2397 t/s（+68%）；解码速度不变（~75~78 t/s），峰值显存仅增加约 0.2 GiB（无视觉实测峰值 13.9~14.5 GiB）。'
      });
    } else if (ubVal === '1024') {
      extraDetails.push({
        label: `高显存预填块 -ub ${ubVal} / -b ${bVal}（保守提速 +30%）`,
        desc: '512K/1M 档 KV 占用大、专家缓存槽位压缩，改用较稳妥的 -ub 1024 -b 2048：实测比默认 512 预填快约 30~34%，峰值显存仅增加约 0.04 GiB，降低超长上下文 OOM 风险。'
      });
    } else if (!isSmall && vision !== 'off') {
      extraDetails.push({
        label: '开视觉保持默认预填块（保护显存余量）',
        desc: '实测开启 mmproj 视觉且把 ubatch 提到 1024 时，峰值显存达 15.40 GiB（离本机可用上限 15.66 GiB 仅余约 0.25 GiB），贴顶风险高。因此视觉开启档保持引擎默认 ubatch 512；若纯文本对话，可手动在启动表单把 ubatchSize 设为 2048、batchSize 设为 4096。'
      });
    }

    const pairList = [
      { flag: '--n-cpu-moe', value: ncm },
      { flag: '--load-mode', value: 'none' },
      { flag: '--moe-cache-mib', value: mc > 0 ? mc : '' }
    ];
    const extraArgs = rebuildExtraArgs(o.launch.extraArgs, pairList, ['-ncmoe', '--threads', '-t', '-ub', '--ubatch-size', '-b', '--batch-size']);
    const patch = Object.assign({}, base.patch, {
      ctx, gpuLayers: gl, kvK: kvType, kvV: kvType, flashAttn: 'on', parallel: 1,
      threads, ubatchSize: ubVal, batchSize: bVal, vision, mmprojPath: traits.mmprojPath || '', mmprojOffload,
      jinja: true, metrics: true, extraArgs
    });
    const chipList = [`-c ${tier.label.replace('（自定义）', '')}`, `KV ${kvType}`, `ncm ${ncm}`, mc > 0 ? `mc ${mc}` : '无 mc', `FA on`, `-t ${threads}`, ubVal ? `ub ${ubVal}` : 'ub 默认', vision === 'off' ? '视觉 off' : 'GPU 视觉'];
    const details = [
      { label: `上下文 -c ${ctx}`, desc: `${tier.tokens.toLocaleString()} tokens${tier.tokens > 262144 ? '（超出模型原生约 256K 训练窗口，依赖 RoPE 外推）' : ''}。KV 类型统一为 q4_0 全放显存（开启 Flash Attention）。` },
      { label: `KV 类型 -ctk/-ctv ${kvType}`, desc: 'llama.cpp b13741 不支持 nvfp4（最高 4-bit 稳定选择即 q4_0）；实测 512K q4_0 在 16GB 也能直接跑通。' },
      { label: `GPU 层数 -ngl ${gl}`, desc: 'MoE 模型配合 --n-cpu-moe 将指定数量专家层留 CPU，其余层全部卸载到 GPU。' },
      { label: `Flash Attention -fa on / 并发 -np 1`, desc: 'Flash Attention 显著降低 KV 显存峰值并加速预填；单并发（np 1）避免多槽位平分 KV 缓存。' }
    ].concat(extraDetails);

    return finalizePlan(base, {
      key: tier.key, label: tier.label, tokens, contextValue: ctx,
      badge, riskLevel, patch, variant: base.variant || null, speed,
      peakVramGiB: peak, paramChips: chipList, paramDetails: details, reasons
    });
  }

  // Dense model path (e.g. Muse-Glimmer 30B): full layer offload critical
  kvType = tokens <= 16384 && (traits.modelGiB + 1.6 <= gpu.totalGiB - 1.0) ? 'q8_0' : 'q4_0';
  const kvBpt = kvLabelBytesPerToken(traits, kvType);
  const kvGiB = (kvBpt * tokens) / 1073741824;
  vision = 'off'; // dense Glimmer mmproj 3.85 GB BF16 drags text speed & thinking
  const budgetGiB = gpu.totalGiB - 0.6; // measured Muse IQ4_XS 16K q4_0 full offload peak 14.34 GiB on 16GB
  const fitsFull = traits.modelGiB + kvGiB + 0.8 <= budgetGiB;
  gl = fitsFull ? '99' : String(Math.max(4, Math.min(40, Math.floor(((budgetGiB - kvGiB - 0.5) / Math.max(1, traits.modelGiB)) * 52 / 2) * 2)));
  const extraArgs = rebuildExtraArgs(o.launch.extraArgs, [], ['--n-cpu-moe', '-ncmoe', '--moe-cache-mib', '--load-mode', '-t', '--threads', '-ub', '--ubatch-size', '-b', '--batch-size']);
  const patch = Object.assign({}, base.patch, {
    ctx, gpuLayers: gl, kvK: kvType, kvV: kvType, flashAttn: 'on', parallel: 1,
    threads: 0, ubatchSize: '', batchSize: '', vision: 'off', mmprojPath: traits.mmprojPath || '', mmprojOffload: true,
    jinja: true, metrics: true, extraArgs
  });
  const isExactMuse16 = fitsFull && tier.key === '16k' && traits.modelGiB >= 13.5;
  const fullDec = traits.modelGiB < 12 ? 27.9 : 28.63;
  speed = buildSpeed(o, fitsFull ? fullDec : 7.5, { gpuKind: gpu.cc < 8 ? 'sm_75' : 'sm_86', measured: isExactMuse16, refGiB: 14.2, noModelScale: true, filledDecodeTps: fitsFull ? fullDec * 0.94 : 6, prefillTps: fitsFull ? 850 : 500, measuredBasis: '3080Ti 实测 Muse-Glimmer IQ4_XS 16K q4_0 -ngl 99 全层卸载：28.63 t/s、峰值 14.34 GiB（IQ3_S/IQ3_XXS 全卸载 27.6~27.9 t/s）', estimateBasis: fitsFull ? '参考稠密全层卸载实测按 KV 增大估算' : '部分层卸载实测暴跌至 4.6~5.5 t/s（具体视 CPU 带宽）' });
  peak = fitsFull ? (isExactMuse16 ? 14.34 : Math.min(gpu.totalGiB - 0.4, traits.modelGiB + kvGiB + 0.5)) : (gpu.totalGiB - 0.5);
  riskLevel = fitsFull ? (tokens >= 65536 || peak > gpu.totalGiB - 1.1 ? 'warn' : 'ok') : 'bad';
  badge = fitsFull ? '稠密全卸载' : '稠密部分卸载掉速';
  if (!fitsFull) reasons.push(`模型（${traits.modelGiB.toFixed(1)}G）加当前上下文 KV 超过显卡可承载空间，-ngl 降为 ${gl}：实测稠密模型部分卸载解码会从 ~28 t/s 暴跌到 ~5 t/s，建议换更小量化（如 IQ3_XXS 10.4G）`);
  const details = [
    { label: `上下文 -c ${ctx} / KV ${kvType}`, desc: `当前为稠密模型（非 MoE），KV 需求约 ${kvGiB.toFixed(2)} GiB（远大于 Qwen4 混合注意力模型）。` },
    { label: `GPU 卸载层数 -ngl ${gl}`, desc: fitsFull ? '全层卸载到显卡：实测稠密模型全卸载稳定 ~27.6~28.6 t/s，与 KV 精度关系很小。' : `显存不足以全层卸载，估算放置 ${gl}/52 层；部分卸载会严重掉速。` },
    { label: '为什么稠密模型默认 vision off', desc: 'Muse-Glimmer 自带 mmproj 高达约 3.85 GiB BF16，既挤占 KV 空间又会拉长思考模板；默认关闭视觉保证文本全卸载速度。' },
    { label: '已清理 MoE 参数', desc: '稠密模型不适用 --n-cpu-moe 与 --moe-cache-mib，已从 extraArgs 中自动清理，避免传参报错。' }
  ];
  return finalizePlan(base, {
    key: tier.key, label: tier.label, tokens, contextValue: ctx,
    badge, riskLevel, patch, variant: base.variant || null, speed,
    peakVramGiB: peak, paramChips: [`-c ${tokens}`, `KV ${kvType}`, `-ngl ${gl}`, 'FA on', '视觉 off'],
    paramDetails: details, reasons
  });
}

/* ---------------- Seppia ---------------- */

function buildSeppiaPlan(base, tier, opts = {}) {
  const o = base._ctx;
  const { gpu, traits } = o;
  const tokens = tier.tokens;
  const kvList = seppiaKvList(traits.isInkling ? 'inkling2' : 'generic');
  let vramBudget = gpu.totalGiB >= 24 ? `${Math.min(24, Math.floor(gpu.totalGiB * 0.72))}gb` : (gpu.totalGiB >= 15 ? '12gb' : 'auto');
  let kvQuant = (gpu.cc >= 8.9 ? 'fp8' : 'int8');
  if (!kvList.includes(kvQuant)) kvQuant = 'int8';
  let drafter = 'none', embedHost = 'auto';
  let vision = (traits.hasMmproj && !traits.isMuse && tokens <= 131072) ? 'dynamic' : 'off';
  let speed, badge = '', riskLevel = 'ok', reasons = [], extraDetails = [], peak = 12.32;

  const moeFactor = traits.isMoe ? 1 : 0.78; // Seppia tuned for MoE expert caching
  if (tier.key === '16k' || (tier.key === 'custom' && tokens <= 24576)) {
    vramBudget = gpu.totalGiB >= 15 ? '12gb' : vramBudget;
    drafter = (!traits.isMuse && traits.isMoe && vramBudget !== 'auto') ? 'mtp' : 'none';
    badge = '实测高速甜点';
    speed = buildSpeed(o, 97.1 * moeFactor, { gpuKind: 'sm_86', measured: true && moeFactor === 1, refGiB: 27.8, filledDecodeTps: 93, prefillTps: 1900, measuredBasis: '3080Ti 实测 Seppia 16k + vramBudget 12gb + int8 + drafter mtp：纯文本 97.1 t/s、带图解码 118.3 t/s、首图 0.88s、峰值仅 12.32 GiB' });
    peak = 12.32;
  } else if (tier.key === '32k') {
    vramBudget = gpu.totalGiB >= 15 ? '12gb' : vramBudget;
    drafter = traits.isMoe && !traits.isMuse ? 'mtp' : 'none';
    badge = '日常长对话';
    speed = buildSpeed(o, 102 * moeFactor, { gpuKind: 'sm_86', measured: false, refGiB: 27.8, filledDecodeTps: 96, prefillTps: 1800, estimateBasis: '实测 32K vramBudget 12gb drafter none 为 90.66 t/s，叠加 mtp 草稿实测增益（+8~10 t/s）估算' });
    peak = 12.32;
  } else if (tier.key === '64k') {
    vramBudget = gpu.totalGiB >= 15 ? '11gb' : vramBudget;
    drafter = 'none';
    badge = '中长文稳妥档';
    speed = buildSpeed(o, 86 * moeFactor, { gpuKind: 'sm_86', measured: false, refGiB: 27.8, filledDecodeTps: 80, prefillTps: 1650, estimateBasis: '按 32K 实测 90.66 t/s 与 128K 实测 61 t/s 插值估算' });
    peak = 11.4;
  } else if (tier.key === '128k') {
    vramBudget = gpu.totalGiB >= 15 ? '10gb' : vramBudget;
    drafter = 'none';
    badge = '128K 实测推荐';
    speed = buildSpeed(o, 60.96 * moeFactor, { gpuKind: 'sm_86', measured: traits.isMoe && moeFactor === 1, refGiB: 29.8, filledDecodeTps: 57, prefillTps: 1500, measuredBasis: '实测 Seppia 128K + int8 + vramBudget 10gb（UD-IQ4_XS）：代码 60.96 t/s、中文 62.36 t/s、首次就绪 55s，显存内稳定缓存 16/40 专家层' });
    peak = 11.8;
  } else if (tier.key === '256k') {
    vramBudget = gpu.totalGiB >= 15 ? '10gb' : vramBudget;
    drafter = 'none'; embedHost = 'on';
    badge = '超长上下文档';
    riskLevel = 'warn';
    speed = buildSpeed(o, 52 * moeFactor, { gpuKind: 'sm_86', measured: false, refGiB: 29.8, filledDecodeTps: 46, prefillTps: 1250, estimateBasis: '由 128K 实测 61 t/s 随 KV 翻倍专家缓存缩减趋势估算（未实测 256K）' });
    peak = 11.5;
  } else if (tier.key === '512k') {
    vramBudget = gpu.totalGiB >= 15 ? '9gb' : vramBudget;
    kvQuant = 'seal2'; drafter = 'none'; embedHost = 'on'; vision = 'off';
    badge = '高压缩 KV 极限档';
    riskLevel = 'warn';
    speed = buildSpeed(o, 36, { gpuKind: 'sm_86', measured: false, noModelScale: true, filledDecodeTps: 30, prefillTps: 950, estimateBasis: '估算值（seal2 压缩 KV 未在本机实测速度，专家缓存被 KV 挤压明显）' });
    peak = 10.5;
    reasons.push('512K 改用 seal2 高压缩 KV 并缩小显存预算，牺牲部分精度换容量；首次预填 50 万 token 非常耗时');
  } else {
    vramBudget = gpu.totalGiB >= 15 ? '8gb' : vramBudget;
    kvQuant = 'seal2'; drafter = 'none'; embedHost = 'on'; vision = 'off';
    badge = '1M 高风险挑战';
    riskLevel = 'bad';
    speed = buildSpeed(o, 25, { gpuKind: 'sm_86', measured: false, noModelScale: true, filledDecodeTps: 18, prefillTps: 700, estimateBasis: '估算值（未实测 1M，KV 与专家缓存竞争显存极易触发换页或 OOM）' });
    peak = 10.2;
    reasons.push('Seppia 在 16GB 显存下未验证过 1M 上下文，超长 KV 会严重挤占专家缓存，可能 OOM；如需 1M 更建议 Basalt kv=zha（KV 放内存）');
  }

  const patch = Object.assign({}, base.patch, {
    device: String(gpu.index), ctx: String(tokens), kvQuant, vramBudget,
    drafter, vision, embedHost, profile: 'auto', prefillChunk: ''
  });
  extraDetails.push({
    label: '预填块保持引擎默认（实测默认最快）',
    desc: '借鉴 MoE 专家驻留预填思路核查了 Seppia 的 --prefill-chunk：本机实测（IQ3_S、12gb 预算）引擎默认块在约 8.8K token 提示下预填约 3067 t/s，而手动指定 1024 / 2048 分别只有 1806 / 2480 t/s（慢约 41% / 19%）。说明 Seppia 默认预填块已针对专家复用调优，预设保持留空默认、不强行调小。'
  });
  extraDetails.push({
    label: 'KV 冷驻留（内存 / NVMe）可在高级设置开启',
    desc: '超长会话冷恢复不必引入外部 KV 库：Seppia 原生支持 --kv-host-budget（主机内存 KV 驻留）与 --kv-disk（NVMe 冷驻留及 --kv-disk-budget 配额）。启动参数表单已开放 kvHostBudget / kvDisk / kvDiskBudget 与 spillMode 选项；默认保持 off/auto 以免给 SSD 增加写入，做长文档冷归档时可自行开启。'
  });
  const details = [
    { label: `上下文 --ctx ${tokens}`, desc: 'Seppia 仅接受整数 token 数，启动器已把上下文转换为整数传参（不会传 "16k" 字符串）。' },
    { label: `显存预算 --vram-budget ${vramBudget}`, desc: '实测 Seppia 切忌用 auto（auto 峰值达 15.41 GiB 贴满显存，且显存紧张时专家缓存从 16/40 层跌到 1/40 层导致 62→25 t/s 暴跌）；显式预算让专家缓存层数与速度都可控。' },
    { label: `KV 量化 kv=${kvQuant}`, desc: kvQuant === 'seal2' ? 'Seppia 自研高压缩 KV 格式，用于 512K 以上省显存（未在本机实测速度）。' : '模型族支持的 KV 量化格式（int8 兼容 Qwen4/Muse 等，Ada sm_89 可用 fp8）。' },
    { label: `投机草稿 --drafter ${drafter}`, desc: drafter === 'mtp' ? '开启模型 MTP 草稿加速解码（实测 12gb 预算下比 none 提升约 8~10 t/s）。' : '关闭草稿层以把显存预算留给 KV 缓存和专家缓存层（128K 实测稳定 61 t/s）。' },
    { label: `嵌入表 --embed-host ${embedHost} / 视觉 ${vision}`, desc: embedHost === 'on' ? '超长上下文档把嵌入表放系统内存以降低显存峰值。' : '嵌入表由引擎按预算自动放置；' + (vision === 'dynamic' ? '视觉用 dynamic 按需编码（读图不占常驻显存）。' : '纯文本运行不占视觉显存。') }
  ].concat(extraDetails);

  const notes = [];
  if (traits.isMuse) notes.push('注意：Muse-Glimmer 为稠密 30B 模型，Seppia 主要针对 MoE 专家缓存优化，若启动失败或速度偏低建议切换 llama.cpp（全层卸载 ~28 t/s）');
  return finalizePlan(base, {
    key: tier.key, label: tier.label, tokens, contextValue: String(tokens),
    badge, riskLevel, patch, variant: base.variant || null, speed,
    peakVramGiB: peak,
    paramChips: [`ctx ${tokens}`, `预算 ${vramBudget}`, `KV ${kvQuant}`, `drafter ${drafter}`, vision === 'off' ? '视觉 off' : '视觉 dynamic'],
    paramDetails: details, reasons, notes
  });
}

/* ---------------- Basalt ---------------- */

function buildBasaltSm75Tier(base, tier) {
  const o = base._ctx;
  const tokens = tier.tokens || 16384;
  const vision = o.traits && o.traits.isStqBasalt ? 'dynamic' : 'off';
  const sp = (baseTps, filledDecodeTps, prefillTps, measuredBasis) =>
    buildSpeed(o, baseTps, { gpuKind: 'sm_75', refGiB: 27.93, measured: true, noModelScale: true, filledDecodeTps, prefillTps, measuredBasis });
  let spec = '4', riskLevel = 'ok', kvResident = '', peak = 6.99, badge = '', speed, tierNotes = '';

  if (tokens <= 8192) {
    speed = sp(80.76, 61.3, 805, 'RTX 2080S 8GB 实测 Basalt sm_75：8K int8 spec=4 解码均值 80.76 t/s（单轮最高 87.93），预填 ~805 t/s，峰值 6.99 GiB');
    badge = '8K 实测高速档';
  } else if (tokens <= 16384) {
    speed = sp(76.08, 60.0, 805, 'RTX 2080S 8GB 实测 Basalt sm_75：16K int8 spec=4 256-token 均值 76.08 t/s，预填 ~805 t/s，长文档暗号找回通过，峰值 7.0 GiB');
    badge = '16K 日常推荐档';
  } else if (tokens <= 32768) {
    speed = sp(78.89, 58.0, 1190, 'RTX 2080S 8GB 实测 Basalt sm_75：32K int8 spec=4 解码 78.89 t/s（256-token 确认 78.19 t/s），长文档预填 ~1190 t/s，16K 位置暗号找回通过，峰值 6.98 GiB');
    badge = '32K 长文档甜点档';
  } else if (tokens <= 65536) {
    speed = sp(74.81, 52.0, 1193, 'RTX 2080S 8GB 实测 Basalt sm_75：64K int8 spec=4 解码 74.81 t/s，2 万 token 暗号找回通过，峰值 6.99 GiB');
    badge = '64K 长上下文档';
  } else if (tokens <= 131072) {
    speed = sp(63.72, 57.33, 984, 'RTX 2080S 8GB 实测 Basalt sm_75：128K int8 spec=4 输入 117,843 tokens 预填 983.8 t/s，12/50/85% 三位置暗号全中；同会话追问缓存 117,839 tokens、TTFT 0.58s、解码 57.33 t/s');
    badge = '128K 实测可用档';
    riskLevel = 'warn';
  } else if (tokens <= 262144) {
    kvResident = 32768;
    speed = sp(65.15, 59.26, 820, 'RTX 2080S 8GB 实测 Basalt sm_75（kv-resident=32768）：256K int8 spec=4 输入 234,696 tokens 预填 820 t/s，三暗号全中；同会话追问缓存 23.5 万 tokens、TTFT 0.68s、解码 59.26 t/s');
    badge = '256K KV流式实测档';
    riskLevel = 'warn';
  } else {
    kvResident = 32768;
    riskLevel = 'bad';
    peak = 7.2;
    speed = buildSpeed(o, 50, { gpuKind: 'sm_75', refGiB: 27.93, measured: false, noModelScale: true, estimateBasis: '模型原生支持 1M 上下文，但 2080S 8GB 未实测 512K 以上档位；KV 借槽压缩专家缓存后 PCIe 专家搬运开销预计显著上升' });
    badge = '超出实测范围';
    tierNotes = '512K/1M 在 2080S 8GB 上未做实测验证，建议日常使用 16K~128K、超长文档最高 256K。';
  }

  const patch = Object.assign({}, base.patch, {
    gpu: base.patch.gpu || base.gpuIds, kv: 'int8', maxContext: tokens, maxRunning: 1,
    vramReserveMib: '', kvResident, residentExperts: false, spec, vision,
    gpuMode: patchGpuMode(base)
  });
  const paramChips = [`${tokens / 1024}K`, 'KV int8', `spec ${spec}`, kvResident ? `kv-resident ${kvResident}` : '默认显存预留'];
  const paramDetails = [
    { label: 'KV 量化 kv=int8', desc: '2080S (sm_75) 实测 int8 最快（约 76~81 t/s，nvfp4 约 71 t/s）；fp16 KV 因分块内核超 64 KiB 共享内存无法加载，请勿选 fp16。' },
    { label: `投机解码 spec=${spec}`, desc: 'Turing 实测 spec=4 为最优甜点（spec=2/6/8 均降至 72~77 t/s）；256K 下保持 spec=4 也已验证通过。' },
    { label: `显存策略 ${kvResident ? 'kv-resident=' + kvResident : '弹性 KV 全显存（预留留空）'}`, desc: kvResident ? 'KV 常驻 32K cells 在显存、其余放锁页内存流式读取，省出约 2.3 GiB 给专家缓存（256K 实测首轮专家命中率 56.5%→74.2%，首轮解码 +18%）。' : '引擎按需向专家缓存借槽位存放 KV，峰值显存稳定在 ~7.0 GiB；显存预留留空走引擎默认 0 表现最佳。' }
  ];
  return finalizePlan(base, {
    key: tier.key, label: tier.label, tokens, contextValue: String(tokens),
    patch, variant: 'local-sm75', badge, riskLevel, speed, peakVramGiB: peak,
    paramChips, paramDetails,
    reasons: ['2080S (sm_75) 实测校准参数：kv=int8 + spec=4 + 引擎默认显存预留，16K~256K 全区间实测验证'],
    notes: [
      '目标显卡为 Turing sm_75，请使用本地编译的 sm_75 Basalt 二进制（引擎变体 local-sm75，通过「导入本地引擎」导入 bin/basalt）。' + (tierNotes ? ' ' + tierNotes : ''),
      vision === 'off' ? '本 .basalt 包若含视觉投影，可将「视觉模式」改为 dynamic 开启图像理解（2080S 实测单图编码约 0.6~0.7s，多模态问答正常）。' : '已开启引擎内视觉编码（dynamic），2080S 实测支持图像/双图多模态。'
    ]
  });
}

function buildBasaltPlan(base, tier, opts = {}) {
  if (base._ctx && base._ctx.gpu && base._ctx.gpu.kind === 'sm_75') return buildBasaltSm75Tier(base, tier);
  const o = base._ctx;
  const { gpu, traits } = o;
  const tokens = tier.tokens;
  let kv = 'nvfp4', spec = '4', reserve = 1200, vision = traits.isStqBasalt ? 'dynamic' : 'off';
  let speed, badge = '', riskLevel = 'ok', reasons = [], extraDetails = [], peak = 13.84;
  const maxRunning = 1;

  if (tier.key === '16k' || (tier.key === 'custom' && tokens <= 24576)) {
    kv = 'nvfp4'; spec = '4'; reserve = 1200; vision = traits.isStqBasalt ? 'dynamic' : 'off';
    badge = '实测最快方案';
    speed = buildSpeed(o, traits.isStqBasalt ? 64.85 : 54.46, { gpuKind: 'sm_86', measured: true, noModelScale: true, filledDecodeTps: 50, prefillTps: 485, measuredBasis: '3080Ti 实测 Basalt 16k nvfp4 r1200 spec 4：纯文本 54.46 t/s（开启 vision dynamic 后文本实测达 64.85 t/s）、峰值 13.84 GiB' });
    peak = 13.84;
  } else if (tier.key === '32k') {
    kv = 'nvfp4'; spec = ''; reserve = 1200;
    badge = '默认稳定档';
    speed = buildSpeed(o, 32.4, { gpuKind: 'sm_86', measured: true, noModelScale: true, filledDecodeTps: 29, prefillTps: 480, measuredBasis: '实测 Basalt 16k/64k nvfp4 无 spec 稳定 32.3~32.6 t/s（32K 开 spec 易 OOM 故关闭）' });
    peak = 11.78;
  } else if (tier.key === '64k') {
    kv = 'nvfp4'; spec = ''; reserve = 1200;
    badge = '64K 实测档';
    speed = buildSpeed(o, 32.38, { gpuKind: 'sm_86', measured: true, noModelScale: true, filledDecodeTps: 30, prefillTps: 478, measuredBasis: '3080Ti 实测 Basalt 64k nvfp4 r1200 spec 关闭：解码 32.38 t/s、预填 478 t/s、峰值 11.78 GiB' });
    peak = 11.78;
  } else if (tier.key === '128k') {
    kv = 'nvfp4'; spec = '16'; reserve = 800;
    badge = '128K 加速档';
    riskLevel = 'warn';
    speed = buildSpeed(o, 42, { gpuKind: 'sm_86', measured: false, noModelScale: true, filledDecodeTps: 38, prefillTps: 450, estimateBasis: '参照 16K spec4 实测 54.5 t/s 与长上下文 KV 增长估算（本机 128K+spec16 配置曾验证可用）' });
    peak = 14.3;
    extraDetails.push({ label: '128K 开 spec=16 的显存权衡', desc: '参考实测记录：16G 显存开 128K 用 kv=nvfp4 + spec=16 可保留 DFlash2 加速；若遇到 OOM，改 spec 为 0 可立即释放约 1.7 GiB 草稿与验证窗口显存。' });
  } else if (tier.key === '256k') {
    kv = 'nvfp4'; spec = '0'; reserve = 400; vision = 'off';
    badge = '256K 实测可跑';
    riskLevel = 'warn';
    speed = buildSpeed(o, 12, { gpuKind: 'sm_86', measured: true, noModelScale: true, filledDecodeTps: 11, prefillTps: 320, measuredBasis: '参考实测：256K 下开 spec 差 129 MiB 显存 OOM，关闭 spec 后可正常对话（约 24s 就绪），但失去 DFlash2 后代码约 12 t/s' });
    peak = 13.4;
    reasons.push('256K 关闭 spec（=0）才能装下；若想保留 DFlash2 加速请选 16K/128K 档');
  } else if (tier.key === '512k') {
    kv = 'nvfp4'; spec = '0'; reserve = 400; vision = 'off';
    badge = '512K 极限显存档';
    riskLevel = 'warn';
    speed = buildSpeed(o, 10, { gpuKind: 'sm_86', measured: false, noModelScale: true, filledDecodeTps: 9, prefillTps: 280, estimateBasis: '按 256K 关闭 spec 实测速度随上下文翻倍外推（未实测 512K nvfp4）' });
    peak = 15.3;
    reasons.push('512K 使用 nvfp4 在 16GB 下接近极限（KV 预算大）；若报显存不足（needs A MiB, B MiB available），可改用 1M 同款的 kv=zha 把 KV 叶子放内存');
  } else {
    kv = 'zha'; spec = '0'; reserve = 400; vision = 'off';
    badge = '1M 实测可跑';
    riskLevel = 'ok';
    speed = buildSpeed(o, 10, { gpuKind: 'sm_86', measured: false, noModelScale: true, filledDecodeTps: 9, prefillTps: 220, estimateBasis: '实测 1M zha 已验证可正常加载与对话（未记录精确 t/s，解码估计约 8~14 t/s）' });
    peak = 12.5;
    reasons.push('实测 Basalt 1M 必须用 kv=zha（把 KV 叶子放系统内存，需 ≥64G 内存余量）+ spec=0：1M 的 nvfp4 需 5709 MiB KV 显存预算在 16G 下装不下');
  }

  const patch = Object.assign({}, base.patch, {
    gpu: base.patch.gpu || base.gpuIds, kv, maxContext: tokens, maxRunning,
    vramReserveMib: reserve, residentExperts: false, spec, vision,
    gpuMode: patchGpuMode(base)
  });
  const chipList = [`${tokens >= 1048576 ? '1M' : (tokens / 1024) + 'K'}`, `KV ${kv}`, spec ? `spec ${spec}` : 'spec 默认', `预留 ${reserve}M`, vision === 'off' ? '视觉 off' : '视觉 dynamic'];
  const details = [
    { label: `最大上下文 --max-context ${tokens}`, desc: 'Basalt 原生上下文窗口参数；超出模型原生训练长度的部分需要外推，首次预填极长文档需数分钟。' },
    { label: `KV 量化 kv=${kv}`, desc: kv === 'nvfp4' ? 'NVFP4 4-bit KV，Blackwell/Ampere 高效格式，实测 Basalt 速度最快。' : 'zha 模式把 KV 叶子驻留系统内存，可突破 16GB 显存上限跑 1M（必须搭配 spec=0）。' },
    { label: `投机参数 spec=${spec || '（省略/默认）'}`, desc: spec === '4' ? '16K 下开 spec=4 实测解码从 32.6 提升到 54.5~64.9 t/s（+67%），代价是峰值显存从 11.78 升至 13.84 GiB。' : spec === '0' ? '显式关闭 DFlash2 投机以释放约 1.7 GiB 显存防止长上下文 OOM（zha 模式也强制要求 spec=0）。' : '长上下文省略 spec 或设较小预留，优先保证模型与 KV 装得下。' },
    { label: `预留显存 ${reserve} MiB / 视觉 ${vision}`, desc: vision === 'dynamic' ? 'STQ .basalt 包图像编码内建于引擎，仅支持 dynamic（传 cpu 或 GPU 编号会被拒绝，已实测验证）。' : '视觉关闭以省显存给长上下文 KV。' }
  ];
  details.push(...extraDetails);

  const notes = [];
  if (gpu.cc < 8.0) notes.push(`当前目标显卡 ${gpu.name} 低于 Basalt 最低 sm_80 要求，可能无法启动（Basalt 仅支持 RTX 30/40/50 系）`);
  return finalizePlan(base, {
    key: tier.key, label: tier.label, tokens, contextValue: String(tokens),
    badge, riskLevel, patch, variant: base.variant || null, speed,
    peakVramGiB: peak, paramChips: chipList, paramDetails: details, reasons, notes
  });
}

function patchGpuMode(base) {
  const ids = String(base.gpuIds || '').split(',').map(s => parseInt(s, 10)).filter(n => Number.isInteger(n));
  return ids.length > 1 ? 'split' : '';
}

/* ---------------- Public API ---------------- */

/**
 * Build context tier recommendations without mutating any persisted config.
 */
function buildContextPlans({ engineId, hw, model, launch = {}, ecfg = {}, adapter = {}, gpuIds, customTokens }) {
  if (!hw || !Array.isArray(hw.gpus) || !hw.gpus.length) {
    return { ok: false, error: '未检测到可用的显卡硬件信息，请先刷新硬件检测。' };
  }
  const effectiveLaunch = Object.assign({}, launch);
  if (gpuIds !== undefined && gpuIds !== null) {
    effectiveLaunch.gpuIds = String(gpuIds || '').trim();
  }
  const base = computeHardwareRecommendation({ engineId, hw, model, launch: effectiveLaunch, ecfg, adapter });
  if (!base || !base.ok) return { ok: false, error: (base && base.error) || '基础硬件推荐计算失败' };

  const targetGpu = (hw.gpus || []).find(g => String(g.index) === String(base.targetGpuIndex)) || hw.gpus[0] || {};
  const totalGiB = (targetGpu.vramTotalMiB || 8192) / 1024;
  const freeGiB = (targetGpu.vramFreeMiB !== undefined ? targetGpu.vramFreeMiB : (targetGpu.vramTotalMiB || 8192)) / 1024;
  const traits = modelTraits(model);
  const variantForCompat = base.variant || ecfg.variant || ecfg.cudaVariant || 'auto';
  const compat = gpuCompatForEngine(engineId, targetGpu, engineId === 'basalt' ? variantForCompat : undefined);

  let formatWarning = '';
  const fmts = adapter && Array.isArray(adapter.modelFormats) ? adapter.modelFormats : [];
  if (model && fmts.length && !fmts.includes(model.format)) {
    formatWarning = `格式不匹配警告：当前模型为 ${model.format || '未知'} 格式（${model.name || ''}），而 ${engineId} 需要 ${fmts.join(' / ')} 格式模型。下方参数已按该模型体积估算，但直接启动很可能失败——建议切换兼容模型或换引擎。`;
  } else if (model && Array.isArray(model.compatibleEngines) && model.compatibleEngines.length && !model.compatibleEngines.includes(engineId)) {
    formatWarning = `模型兼容标记提示：该模型标记的适用引擎为 ${model.compatibleEngines.join(' / ')}，当前引擎 ${engineId} 不在列表中。`;
  }

  const _ctx = {
    gpu: { index: targetGpu.index, name: targetGpu.name, smCode: targetGpu.smCode || '', cc: gpuCc(targetGpu), totalGiB, freeGiB, kind: '' },
    traits, launch: effectiveLaunch, formatWarning
  };
  _ctx.gpu.kind = _ctx.gpu.cc >= 8 ? 'sm_86' : (_ctx.gpu.cc >= 7.5 ? 'sm_75' : 'other');
  base._ctx = _ctx;

  let options;
  if (engineId === 'strata') options = CONTEXT_TIERS.map(t => buildStrataPlan(base, t, {}));
  else if (engineId === 'llamacpp') options = CONTEXT_TIERS.map(t => buildLlamaPlan(base, t, {}));
  else if (engineId === 'seppia') options = CONTEXT_TIERS.map(t => buildSeppiaPlan(base, t, {}));
  else options = CONTEXT_TIERS.map(t => buildBasaltPlan(base, t, {}));

  let defaultKey = '16k';
  if (engineId === 'strata') defaultKey = _ctx.gpu.totalGiB < 13 ? '32k' : '16k';
  else if (engineId === 'basalt') defaultKey = '16k';
  else if (engineId === 'seppia') defaultKey = '16k';
  else if (engineId === 'llamacpp') {
    if (traits.isMoe) defaultKey = _ctx.gpu.totalGiB < 13 ? '16k' : '16k';
    else defaultKey = '16k';
  }

  let customOption = null;
  if (customTokens !== undefined && customTokens !== null && customTokens !== '') {
    const n = Math.round(Number(customTokens));
    if (!Number.isFinite(n) || n < MIN_CUSTOM_TOKENS || n > MAX_CUSTOM_TOKENS) {
      return { ok: false, error: `自定义上下文需在 ${MIN_CUSTOM_TOKENS} ~ ${MAX_CUSTOM_TOKENS} tokens 之间` };
    }
    const customTier = { key: 'custom', label: formatTokensLabel(n, true), tokens: n };
    if (engineId === 'strata') customOption = buildStrataPlan(base, customTier, {});
    else if (engineId === 'llamacpp') customOption = buildLlamaPlan(base, customTier, {});
    else if (engineId === 'seppia') customOption = buildSeppiaPlan(base, customTier, {});
    else customOption = buildBasaltPlan(base, customTier, {});
    // If custom tokens exactly match a preset tier, borrow its exact badge/speed anchor when appropriate
    const match = options.find(o => o.tokens === n);
    if (match) {
      customOption.speed = match.speed;
      customOption.peakVramGiB = match.peakVramGiB;
    }
  }

  // Model-switch hint: point to fastest engine for this model class when applicable
  let modelAdvice = '';
  if (model) {
    if (engineId === 'llamacpp' && !traits.isMoe) modelAdvice = `当前模型 ${model.name || ''}（${traits.modelGiB ? traits.modelGiB.toFixed(1) + ' GiB，' : ''}稠密架构）在 llama.cpp 全层卸载下表现稳定。`;
    if (engineId === 'seppia' && _ctx.gpu.cc < 8.6) {
      // handled by compat below
    }
  }

  // Also flag whether user's explicit GPU selection was overridden for engine compatibility
  let gpuSwitchNote = '';
  if (gpuIds !== undefined && gpuIds !== null && String(gpuIds).trim() !== '') {
    const selIds = String(gpuIds).split(',').map(s => s.trim()).filter(Boolean);
    if (selIds.length && !selIds.includes(String(base.targetGpuIndex))) {
      const switchReason = engineId === 'basalt' && variantForCompat !== 'auto'
        ? `不满足当前 Basalt 变体 ${variantForCompat} 的架构要求`
        : `不满足 ${engineId} 的架构要求`;
      gpuSwitchNote = `您当前勾选的显卡（GPU ${selIds.join(',')}）${switchReason}，已自动改选兼容显卡 ${targetGpu.name}（GPU ${base.targetGpuIndex}，${targetGpu.smCode || ''}）。`;
    }
  }

  return {
    ok: true,
    engineId,
    modelId: model ? model.id || '' : '',
    modelName: model ? (model.name || '') : '（未选择模型，按硬件通用估算）',
    modelSizeGiB: traits.modelGiB ? +traits.modelGiB.toFixed(1) : 0,
    modelIsMoe: traits.isMoe,
    modelFamily: model ? (model.family || 'generic') : '',
    hasMmproj: traits.hasMmproj,
    gpuIds: base.gpuIds,
    variant: variantForCompat,
    gpu: { index: targetGpu.index, name: targetGpu.name, smCode: targetGpu.smCode || '', totalGiB: +totalGiB.toFixed(1), freeGiB: +freeGiB.toFixed(1) },
    compat,
    gpuSwitchNote,
    formatWarning,
    defaultKey,
    options,
    customOption
  };
}

module.exports = {
  CONTEXT_TIERS,
  MIN_CUSTOM_TOKENS,
  MAX_CUSTOM_TOKENS,
  buildContextPlans
};
