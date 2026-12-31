'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildServeCommand } = require('../src/backend/launchBuilder');
const llamacpp = require('../src/backend/engines/llamacppAdapter');
const { buildContextPlans } = require('../src/backend/contextPresets');
const { computeHardwareRecommendation } = require('../src/backend/hardwareRecommend');
const { getAdapter } = require('../src/backend/engines/registry');

const HW16 = {
  ram: { totalGiB: 112 },
  cpu: { threads: 24 },
  gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramUsedMiB: 450, vramFreeMiB: 15900 }]
};

const Q4_MODEL = { id: 'q4', name: 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002', family: 'qwen4', format: 'gguf', sizeGiB: 29.8, path: '/nonexistent/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf' };
const MUSE_MODEL = { id: 'muse', name: 'Muse-Glimmer-1.5-30B-IQ4_XS', family: 'muse', format: 'gguf', sizeGiB: 14.2, path: '/nonexistent/Muse-Glimmer-IQ4_XS.gguf' };

test('llamacppAdapter maps ubatchSize/batchSize to -ub/-b and validates bad values', () => {
  const base = { exePath: 'C:\\eng\\llama-server.exe', model: { path: 'D:\\m\\m.gguf', format: 'gguf' }, allowMissing: true };
  const r = llamacpp.buildCommand(Object.assign({}, base, { launch: { ubatchSize: '2048', batchSize: '4096' } }));
  assert.equal(r.args[r.args.indexOf('-ub') + 1], '2048');
  assert.equal(r.args[r.args.indexOf('-b') + 1], '4096');

  const empty = llamacpp.buildCommand(Object.assign({}, base, { launch: { ubatchSize: '', batchSize: '' } }));
  assert.ok(!empty.args.includes('-ub'), 'empty ubatchSize omits -ub so engine default applies');
  assert.ok(!empty.args.includes('-b'));

  const bad = llamacpp.buildCommand(Object.assign({}, base, { launch: { ubatchSize: 'abc', batchSize: '-5' } }));
  assert.ok(!bad.args.includes('-ub') && !bad.args.includes('-b'));
  assert.equal(bad.warnings.filter(w => /ubatch-size|batch-size/.test(w)).length, 2);
});

test('Seppia buildServeCommand maps prefillChunk and KV parking controls with validation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-sep-test-'));
  try {
    const gguf = path.join(tmp, 'm.gguf');
    fs.writeFileSync(gguf, 'x');
    const ok = buildServeCommand({
      exePath: process.execPath, model: { path: gguf, name: 'm', format: 'gguf', family: 'generic' },
      launch: { prefillChunk: '2048', kvHostBudget: '16gb', kvDisk: 'auto', kvDiskBudget: '16gb', spillMode: 'hybrid' }
    });
    assert.equal(ok.args[ok.args.indexOf('--prefill-chunk') + 1], '2048');
    assert.equal(ok.args[ok.args.indexOf('--kv-host-budget') + 1], '16gb');
    assert.equal(ok.args[ok.args.indexOf('--kv-disk') + 1], 'auto');
    assert.equal(ok.args[ok.args.indexOf('--kv-disk-budget') + 1], '16gb');
    assert.equal(ok.args[ok.args.indexOf('--spill-mode') + 1], 'hybrid');

    const omitted = buildServeCommand({
      exePath: process.execPath, model: { path: gguf, name: 'm', format: 'gguf', family: 'generic' },
      launch: { prefillChunk: '' }
    });
    assert.ok(!omitted.args.includes('--prefill-chunk'), 'empty prefillChunk keeps fast engine default');

    const bad = buildServeCommand({
      exePath: process.execPath, model: { path: gguf, name: 'm', format: 'gguf', family: 'generic' },
      launch: { prefillChunk: '12abc' }
    });
    assert.ok(!bad.args.includes('--prefill-chunk'));
    assert.ok(bad.warnings.some(w => /prefillChunk/.test(w)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('llama 16GB MoE context presets apply ubatch2048 on pure-text tiers, keep default ubatch on vision tiers, and strip stale -ub from extraArgs', () => {
  const r = buildContextPlans({ engineId: 'llamacpp', hw: HW16, model: Q4_MODEL, launch: { extraArgs: '-ub 512 -b 1024 --n-cpu-moe 14' }, adapter: getAdapter('llamacpp') });
  assert.equal(r.ok, true, r.error || '');

  // Without mmproj on synthetic path, vision defaults to off -> wide prefill on 16k
  const t16 = r.options.find(o => o.key === '16k');
  assert.equal(t16.patch.ubatchSize, '2048');
  assert.equal(t16.patch.batchSize, '4096');
  assert.ok(!/-ub\b/.test(t16.patch.extraArgs), `stale -ub stripped from extraArgs: ${t16.patch.extraArgs}`);
  assert.ok(!/--n-cpu-moe 14/.test(t16.patch.extraArgs), 'old n-cpu-moe replaced');

  const cmd = llamacpp.buildCommand({ exePath: process.execPath, model: Q4_MODEL, launch: t16.patch, allowMissing: true });
  const ubIdxs = cmd.args.reduce((acc, a, i) => (a === '-ub' ? acc.concat(i) : acc), []);
  assert.equal(ubIdxs.length, 1, 'exactly one -ub flag passed');
  assert.equal(cmd.args[ubIdxs[0] + 1], '2048');

  // 512K/1M conservative ubatch 1024
  const t512 = r.options.find(o => o.key === '512k');
  assert.equal(t512.patch.ubatchSize, '1024');
  assert.equal(t512.patch.batchSize, '2048');
  assert.equal(t512.patch.vision, 'off');

  // Force vision on by supplying an existing mmproj path -> ubatch stays default for safety
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-mmproj-'));
  try {
    const mm = path.join(tmp, 'mmproj.gguf');
    fs.writeFileSync(mm, 'x');
    const modelVis = Object.assign({}, Q4_MODEL, { visionPath: mm });
    const rVis = buildContextPlans({ engineId: 'llamacpp', hw: HW16, model: modelVis, launch: {}, adapter: getAdapter('llamacpp') });
    const v16 = rVis.options.find(o => o.key === '16k');
    assert.notEqual(v16.patch.vision, 'off', 'vision must be enabled when model has a valid mmproj sidecar');
    assert.equal(v16.patch.ubatchSize, '', 'vision-on tier keeps default ubatch');
    assert.equal(v16.patch.batchSize, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Dense model clears ubatch patch so MoE settings never leak
  const rDense = buildContextPlans({ engineId: 'llamacpp', hw: HW16, model: MUSE_MODEL, launch: { extraArgs: '-ub 2048' }, adapter: getAdapter('llamacpp') });
  const d16 = rDense.options.find(o => o.key === '16k');
  assert.equal(d16.patch.ubatchSize, '');
  assert.ok(!d16.patch.extraArgs.includes('-ub'));
});

test('Seppia context presets keep prefillChunk empty (fast engine default) and document KV cold parking', () => {
  const r = buildContextPlans({ engineId: 'seppia', hw: HW16, model: Q4_MODEL, launch: { prefillChunk: '1024' }, adapter: getAdapter('seppia') });
  assert.equal(r.ok, true, r.error || '');
  for (const o of r.options) {
    assert.equal(o.patch.prefillChunk, '');
    assert.ok(o.paramDetails.some(d => /prefill-chunk/.test(d.label) || /prefill-chunk/.test(d.desc)));
    assert.ok(o.paramDetails.some(d => /kv-host-budget|kvDisk/.test(d.desc)));
  }
});

test('computeHardwareRecommendation pure-text 16GB MoE recommends ubatch 2048 while mmproj vision keeps default', () => {
  const adapter = getAdapter('llamacpp');
  const pText = computeHardwareRecommendation({ engineId: 'llamacpp', hw: HW16, model: Q4_MODEL, launch: { mmprojPath: '' }, adapter });
  assert.equal(pText.ok, true);
  assert.equal(pText.patch.ubatchSize, '2048');
  assert.equal(pText.patch.batchSize, '4096');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-hw-mm-'));
  try {
    const mm = path.join(tmp, 'mmproj.gguf');
    fs.writeFileSync(mm, 'x');
    const modelVis = Object.assign({}, Q4_MODEL, { visionPath: mm });
    const pVis = computeHardwareRecommendation({ engineId: 'llamacpp', hw: HW16, model: modelVis, launch: {}, adapter });
    assert.equal(pVis.patch.vision, 'auto');
    assert.equal(pVis.patch.mmprojPath, mm);
    assert.equal(pVis.patch.ubatchSize, '');
    assert.equal(pVis.patch.batchSize, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
