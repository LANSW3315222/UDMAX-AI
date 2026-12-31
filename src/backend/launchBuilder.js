'use strict';

const fs = require('fs');
const { kvOptionsForFamily } = require('./modelManager');
const { parseContextTokens } = require('./modelIntegrity');

function quoteArg(a) {
  const s = String(a);
  if (/[\s"]/g.test(s) || s.length === 0) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }
  return s;
}

function tokenizeExtraArgs(str) {
  if (!str || !str.trim()) return [];
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (cur || hasToken) tokens.push(cur);
      cur = '';
      hasToken = false;
    } else {
      cur += ch;
    }
  }
  if (cur || hasToken) tokens.push(cur);
  return tokens;
}

function normalizeSize(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'off' || s === 'none' || s === '0') return s || 'auto';
  if (/^\d+(\.\d+)?$/.test(s)) return `${s}gb`; // bare integer convenience -> GB
  return s;
}

function parseGpuIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  for (const v of arr) {
    const n = typeof v === 'number' ? v : parseInt(String(v).trim(), 10);
    if (Number.isInteger(n) && n >= 0 && n <= 63 && !out.includes(n)) out.push(n);
  }
  return out;
}

function buildServeCommand({ exePath, model, launch, hw, serverCfg, allowMissing = false }) {
  const preWarnings = [];
  if (!exePath || !fs.existsSync(exePath)) {
    if (!allowMissing) throw new Error('未找到 seppia.exe，请先在「环境」页完成一键部署或手动导入。');
    exePath = exePath || (process.platform === 'win32' ? 'C:\\path\\to\\seppia.exe' : '/path/to/seppia');
    preWarnings.push('尚未安装 seppia 引擎，请先在「环境」页一键部署（以下为预估命令）。');
  }
  if (!model || !model.path) {
    if (!allowMissing) throw new Error('请先选择模型文件或添加本地模型。');
    model = { path: process.platform === 'win32' ? 'D:\\models\\model.gguf' : '/path/to/models/model.gguf', family: 'generic' };
    preWarnings.push('尚未选择模型文件，请添加本地 GGUF 或 Safetensors 模型。');
  }
  if (model.missingShards && model.missingShards.length) {
    if (!allowMissing) throw new Error(`模型缺少 ${model.missingShards.length} 个分片文件（如 ${model.missingShards[0]}），请补齐后再启动。`);
    preWarnings.push(`模型缺少 ${model.missingShards.length} 个分片文件（如 ${model.missingShards[0]}）。`);
  }
  if (!fs.existsSync(model.path)) {
    if (!allowMissing) throw new Error('模型路径不存在: ' + model.path);
    preWarnings.push('模型文件当前不在该路径下，请确认路径或选择已存在的模型。');
  }

  const args = ['serve', model.path];
  const warnings = preWarnings;
  const l = launch || {};
  const sc = serverCfg || {};

  // Device selection: hardware selector (gpuIds) > legacy device field > best supported GPU index
  const gpuIds = parseGpuIds(l.gpuIds);
  const device = gpuIds.length
    ? gpuIds[0]
    : (l.device !== undefined && l.device !== '' && Number.isInteger(Number(l.device)) ? Number(l.device) : (hw && hw.bestGpuIndex !== undefined ? hw.bestGpuIndex : 0));
  args.push('--device', String(device));

  // host/port
  const port = Number(l.port || 8003);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口必须在 0-65535 之间');
  const host = l.host || '127.0.0.1';
  args.push('--host', host, '--port', String(port));

  // language
  args.push('--lang', l.lang || 'zh-CN');

  if (l.profile && l.profile !== 'auto') args.push('--profile', l.profile);

  // KV quant validation by family
  const kvValid = kvOptionsForFamily(model.family || 'generic');
  let kv = l.kvQuant || '';
  if (kv === 'auto') kv = '';
  if (kv && !kvValid.includes(kv)) {
    const nonAuto = kvValid.filter(k => k && k !== 'auto');
    const fallbackKv = kvValid.includes('int8') ? 'int8' : (nonAuto[0] || '');
    warnings.push(`KV 格式 ${kv} 不适用于模型族 ${model.family}，已自动改用该模型支持的 ${fallbackKv}。`);
    kv = fallbackKv;
  }
  const quantParts = [];
  if (kv) quantParts.push(`kv=${kv}`);
  if (l.denseQuant && l.denseQuant !== 'auto') quantParts.push(`dense=${l.denseQuant}`);
  if (quantParts.length) args.push('--quant', quantParts.join(','));

  const rawCtx = String(l.ctx || '').trim();
  if (!rawCtx || rawCtx === 'auto') {
    args.push('--ctx', '8192');
    if (rawCtx === 'auto') warnings.push('Seppia ctx=auto 会尝试百万级上下文导致显存溢出或启动极慢，已自动改用安全的 8192。');
  } else if (Number.isFinite(parseContextTokens(rawCtx))) {
    // Seppia --ctx only accepts an integer token count (not "128k" strings).
    args.push('--ctx', String(parseContextTokens(rawCtx)));
  } else {
    args.push('--ctx', '8192');
    warnings.push(`Seppia ctx=${rawCtx} 格式无效，已改用安全的 8192。`);
  }

  if (l.vramBudget && l.vramBudget !== 'auto') {
    const vb = String(l.vramBudget).trim();
    if (/^\d+(\.\d+)?\s*(gb|mb|g|m)?$/i.test(vb)) args.push('--vram-budget', normalizeSize(vb));
    else warnings.push(`显存预算 ${vb} 格式无效，已忽略并使用 auto。`);
  }

  if (l.kvGrow === false) args.push('--kv-grow', 'off');
  if (l.kvHostBudget && l.kvHostBudget !== 'auto') args.push('--kv-host-budget', normalizeSize(l.kvHostBudget));

  if (l.kvDisk && l.kvDisk !== 'off') {
    args.push('--kv-disk', l.kvDisk);
    if (l.kvDiskBudget) args.push('--kv-disk-budget', normalizeSize(l.kvDiskBudget));
  }

  if (l.embedHost && l.embedHost !== 'auto') {
    const eh = l.embedHost === 'host' ? 'on' : String(l.embedHost);
    if (eh === 'on' || eh === 'off') args.push('--embed-host', eh);
    else warnings.push(`embed-host 取值 ${l.embedHost} 无效（仅支持 auto/on/off），已忽略。`);
  }
  if (l.spillMode && l.spillMode !== 'auto') args.push('--spill-mode', l.spillMode);

  // Vision
  const seppiaVisionModes = ['auto', 'on', 'off', 'resident', 'dynamic'];
  if (l.vision && l.vision !== 'auto') {
    if (seppiaVisionModes.includes(l.vision)) args.push('--vision', l.vision);
    else { args.push('--vision', String(l.vision)); warnings.push(`视觉模式 ${l.vision} 非标准枚举，已原样传给 --vision（若为路径请确认文件存在）。`); }
  }
  if (l.vision !== 'off' && l.visionPathOverride) args.push('--vision-path', l.visionPathOverride);
  if (l.plePathOverride) args.push('--ple-path', l.plePathOverride);

  // Drafter
  const drafter = l.drafter || 'auto';
  if (drafter !== 'auto') args.push('--drafter', drafter);
  if (drafter === 'none' && l.drafterPath) {
    warnings.push('已选择禁用推测解码 (--drafter none)，已忽略草稿模型路径。');
  } else if (l.drafterPath) {
    args.push('--drafter-path', l.drafterPath);
  }
  if (l.draftTokens && Number(l.draftTokens) > 0) args.push('--draft-tokens', String(Number(l.draftTokens)));
  if (l.minConfidence !== '' && l.minConfidence !== undefined && l.minConfidence !== null) args.push('--min-confidence', String(l.minConfidence));

  if (l.maxBatch && l.maxBatch !== 'auto') args.push('--max-batch', String(l.maxBatch));

  if (l.prefillChunk !== undefined && l.prefillChunk !== null && String(l.prefillChunk).trim() !== '' && String(l.prefillChunk).trim() !== 'auto') {
    const pc = Number(l.prefillChunk);
    if (Number.isInteger(pc) && pc >= 64 && pc <= 65536) args.push('--prefill-chunk', String(pc));
    else warnings.push(`预填块 prefillChunk=${l.prefillChunk} 无效（需 64~65536 整数或留空），已忽略。`);
  }

  if (l.apiKey && l.apiKey.trim()) args.push('--api-key', l.apiKey.trim());
  if (host !== '127.0.0.1' && host !== 'localhost' && !l.apiKey) {
    warnings.push('当前绑定局域网地址 (0.0.0.0) 但未设置 API 密钥，局域网内任何人都能调用模型。建议在「高级设置」中填写 API Key。');
  }
  if (l.zdr) args.push('--zdr');

  // Sampling defaults
  if (l.temperature !== '' && l.temperature !== undefined) args.push('--temperature', String(l.temperature));
  if (l.topP !== '' && l.topP !== undefined) args.push('--top-p', String(l.topP));
  if (l.topK !== '' && l.topK !== undefined) args.push('--top-k', String(l.topK));
  if (l.repeatPenalty !== '' && l.repeatPenalty !== undefined) args.push('--repeat-penalty', String(l.repeatPenalty));
  if (l.defaultEffort) args.push('--default-effort', l.defaultEffort);
  if (l.thinkingMaxTokens && Number(l.thinkingMaxTokens) > 0) args.push('--thinking-max-tokens', String(l.thinkingMaxTokens));

  const extra = tokenizeExtraArgs(l.extraArgs || '');
  args.push(...extra);

  const env = {};
  if (hw && hw.gpus && hw.gpus.length > 1) {
    // Isolate selected device via CUDA_VISIBLE_DEVICES only if user explicitly chooses isolation?
    // seppia --device handles ordinal; leave CUDA_VISIBLE_DEVICES unset by default so telemetry mapping stays physical.
  }

  const commandPreview = `${quoteArg(exePath)} ${args.map(quoteArg).join(' ')}`;
  const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    exe: exePath,
    args,
    commandPreview,
    cwd: require('path').dirname(model.path),
    env,
    warnings,
    baseUrl: `http://${urlHost}:${port}`
  };
}

module.exports = { buildServeCommand, tokenizeExtraArgs, quoteArg, normalizeSize, parseGpuIds };
