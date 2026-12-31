'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeHardwareRecommendation, computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');

const hw16 = { gpus: [{ index: 0, name: 'RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15600 }], ram: { totalGiB: 110 } };
const hw16SmallFree = { gpus: [{ index: 0, name: 'RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15360 }], ram: { totalGiB: 110 } };

test('llama.cpp recommendation: dense Muse prefers full offload and benchmarked ctx/KV tiers', () => {
  const iq3 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw16, model: { family: 'muse', sizeGiB: 11.7, name: 'Muse-Glimmer-IQ3_S' }, launch: {} });
  assert.equal(iq3.patch.gpuLayers, '99');
  assert.equal(iq3.patch.ctx, '32768');
  assert.equal(iq3.patch.kvK, 'q8_0');
  assert.equal(iq3.patch.parallel, 1);

  const iq4 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw16, model: { family: 'muse', sizeGiB: 14.2, name: 'Muse-Glimmer-IQ4_XS' }, launch: {} });
  assert.equal(iq4.patch.gpuLayers, '99');
  assert.equal(iq4.patch.ctx, '16384');
  assert.equal(iq4.patch.kvK, 'q4_0');
  assert.equal(iq4.patch.parallel, 1);

  // Never blindly use partial -ngl on dense 52-layer model when 8k q4_0 full offload still fits
  const tight = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw16SmallFree, model: { family: 'muse', sizeGiB: 14.2, name: 'Muse-Glimmer-IQ4_XS' }, launch: {} });
  assert.equal(tight.patch.gpuLayers, '99');
  assert.equal(tight.patch.ctx, '8192');
});

test('llama.cpp recommendation: MoE uses --n-cpu-moe and preserves other extraArgs without duplication', () => {
  const r = computeHardwareRecommendation({
    engineId: 'llamacpp', hw: hw16,
    model: { family: 'qwen4', sizeGiB: 27.8, name: 'Qwen4-35B-A3B-UD-IQ3_S' },
    launch: { extraArgs: '--temp 0.6 --n-cpu-moe 8' }
  });
  assert.equal(r.patch.gpuLayers, '99');
  assert.equal(r.patch.parallel, 1);
  assert.ok(r.patch.extraArgs.includes('--temp 0.6'));
  assert.equal((r.patch.extraArgs.match(/--n-cpu-moe/g) || []).length, 1);
  assert.equal(r.patch.kvK, 'q4_0');

  const relief = computeMemoryReliefPatch('llamacpp', { ctx: '16384', gpuLayers: '99', extraArgs: r.patch.extraArgs }, hw16SmallFree, [0], { family: 'qwen4' });
  assert.equal(relief.gpuLayers, '99');
  const m = relief.extraArgs.match(/--n-cpu-moe (\d+)/);
  assert.ok(m && Number(m[1]) >= 18, 'memory relief increases CPU expert layers: ' + relief.extraArgs);
});

test('Strata recommendation matches MTP+vision measured profile and keeps family/modelSize auto', () => {
  const r = computeHardwareRecommendation({ engineId: 'strata', hw: hw16, model: { family: 'qwen4', sizeGiB: 27.8, name: 'Qwen4-35B-A3B-UD-IQ3_S' }, launch: { strataFamily: 'glimmer' } });
  assert.equal(r.patch.context, '32k');
  assert.equal(r.patch.kv, 'int8');
  assert.equal(r.patch.vramReserveMib, 1536);
  assert.equal(r.patch.strataFamily, 'auto');
  assert.equal(r.patch.modelSize, 'auto');
  assert.equal(r.patch.parallel, 1);
  assert.equal(r.patch.mtp, 'on');
  assert.equal(r.patch.vision, 'on');

  const nativePack = computeHardwareRecommendation({ engineId: 'strata', hw: hw16, model: { family: 'qwen4', format: 'strata', path: '/m/Qwen4-35B-A3B.strata', name: 'Qwen4-35B-A3B' }, launch: {} });
  assert.equal(nativePack.patch.vision, 'gpu');
});

test('Basalt recommendation matches spec4+dynamic vision measured profile (nvfp4, 16k, reserve 1200)', () => {
  const r = computeHardwareRecommendation({ engineId: 'basalt', hw: hw16, model: { family: 'muse', sizeGiB: 13.86, format: 'basalt' }, launch: {}, ecfg: { variant: 'auto' } });
  assert.equal(r.patch.kv, 'nvfp4');
  assert.equal(r.patch.maxContext, 16384);
  assert.equal(r.patch.vramReserveMib, 1200);
  assert.equal(r.patch.maxRunning, 1);
  assert.equal(r.patch.spec, '4');
  assert.equal(r.patch.vision, 'dynamic');

  const bigCard = computeHardwareRecommendation({ engineId: 'basalt', hw: { gpus: [{ index: 0, name: '24GB', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 24576, vramFreeMiB: 23000 }], ram: { totalGiB: 64 } }, model: { family: 'muse', sizeGiB: 13.86, format: 'basalt' }, launch: {} });
  assert.equal(bigCard.patch.maxContext, 32768);
  assert.equal(bigCard.patch.spec, '', 'spec disabled at 32k where spec4 previously OOMd');
});

test('Seppia recommendation uses explicit vramBudget, mtp drafter and dynamic vision on 16GB', () => {
  const r = computeHardwareRecommendation({ engineId: 'seppia', hw: hw16, model: { family: 'qwen4', sizeGiB: 27.76, name: 'Qwen4-35B-A3B' }, launch: {} });
  assert.equal(r.patch.vramBudget, '12gb');
  assert.equal(r.patch.ctx, '16384');
  assert.equal(r.patch.drafter, 'mtp');
  assert.equal(r.patch.vision, 'dynamic');
  assert.equal(r.patch.kvQuant, 'int8');
  assert.equal(r.gpuIds, '0');
});

test('llama.cpp MoE recommendation enables moe-cache and GPU vision headroom per model size', () => {
  const r3 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw16, model: { family: 'qwen4', sizeGiB: 27.76, name: 'Qwen4-35B-A3B-UD-IQ3_S' }, launch: {} });
  assert.ok(r3.patch.extraArgs.includes('--n-cpu-moe 14 --moe-cache-mib 1024 --load-mode none') || (r3.patch.extraArgs.includes('--n-cpu-moe 14') && r3.patch.extraArgs.includes('--moe-cache-mib 1024') && r3.patch.extraArgs.includes('--load-mode none')), r3.patch.extraArgs);
  const r4 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw16, model: { family: 'qwen4', sizeGiB: 29.84, name: 'Qwen4-35B-A3B-UD-IQ4_XS' }, launch: {} });
  assert.ok(r4.patch.extraArgs.includes('--n-cpu-moe 16'), r4.patch.extraArgs);
  // Free VRAM occupied by another program drops moe-cache to avoid overcommit
  const busyHw = { gpus: [{ index: 0, name: '16GB', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 12000 }], ram: { totalGiB: 110 } };
  const busy = computeHardwareRecommendation({ engineId: 'llamacpp', hw: busyHw, model: { family: 'qwen4', sizeGiB: 27.76, name: 'Qwen4-35B-A3B' }, launch: {} });
  assert.ok(!busy.patch.extraArgs.includes('--moe-cache-mib'));
});
