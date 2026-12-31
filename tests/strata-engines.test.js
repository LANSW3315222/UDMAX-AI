'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  matchStrataFamily, extractQuantSize, pickFeedPackage, componentInstalledInOverview
} = require('../src/backend/strataEngines');
const strata = require('../src/backend/engines/strataAdapter');
const llamacpp = require('../src/backend/engines/llamacppAdapter');
const { buildServeCommand } = require('../src/backend/launchBuilder');
const { detectLogIssues } = require('../src/backend/launchDoctor');

test('matchStrataFamily auto-routes known model names, quant tokens and unknown abliterated names', () => {
  const m1 = matchStrataFamily({
    name: 'Muse-Glimmer-1.5-30B-UD-IQ3_XXS',
    path: 'C:\\m\\Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf',
    family: 'muse'
  });
  assert.equal(m1.family, 'glimmer');
  assert.equal(m1.modelSize, 'UD-IQ3_XXS');
  assert.equal(m1.shape, 'glimmer');
  assert.equal(m1.component, 'strata-glimmer');

  const m2 = matchStrataFamily({
    name: 'Qwen4-35B-A3B-UD-IQ4_XS',
    path: 'D:\\m\\Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'
  });
  assert.equal(m2.family, 'qwen4-35b-a3b');
  assert.equal(m2.modelSize, 'UD-IQ4_XS');
  assert.equal(m2.component, 'strata-q4-lite');

  const m3 = matchStrataFamily({
    name: 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S',
    path: 'D:\\m\\Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf'
  });
  assert.equal(m3.family, 'qwen');
  assert.equal(m3.modelSize, 'IQ3_S');
  assert.equal(m3.engineKind, 'generic');

  assert.equal(matchStrataFamily('DeepSeek-V4.1-IQ4_XS.gguf').family, 'deepseek41');
  assert.equal(matchStrataFamily('Hy4-Flash-Q4_K_M.gguf').family, 'hy4-flash');
  assert.equal(matchStrataFamily('some-inkling-2-mini-Q4.gguf').family, 'inkling-2-mini');
  assert.equal(extractQuantSize('model-Q4_K_M-00001-of-00002.gguf'), 'Q4_K_M');
});

test('strataAdapter.buildCommand builds validated family/model flags, env guards and safe defaults', () => {
  const hw = { gpus: [
    { index: 0, computeCap: '8.6', smCode: 'sm_86' },
    { index: 1, computeCap: '7.5', smCode: 'sm_75' }
  ] };
  const r = strata.buildCommand({
    exePath: process.execPath,
    model: { path: 'D:\\m\\Qwen3.8-Flash-Next-abliterated-IQ3_S-00001-of-00002.gguf', name: 'Qwen3.8 abliterated', format: 'gguf' },
    launch: { parallel: '011', kv: 'int8', mtp: 'auto' },
    hw,
    allowMissing: true
  });
  assert.ok(r.args.includes('--restart'));
  assert.equal(r.args[r.args.indexOf('--family') + 1], 'qwen');
  assert.equal(r.args[r.args.indexOf('--model') + 1], 'IQ3_S');
  const pi = r.args.indexOf('--parallel');
  assert.ok(pi >= 0 && Number(r.args[pi + 1]) >= 1 && Number(r.args[pi + 1]) <= 16);
  assert.equal(r.args[r.args.indexOf('--mtp') + 1], 'off');
  assert.equal(r.env.STRATA_NO_AUTO_UPDATE, '1');
  assert.equal(r.env.STRATA_PF_FUSED_SM75, '0');
  assert.ok(!r.args.includes('--engine-path'));

  const manual = strata.buildCommand({
    exePath: process.execPath,
    model: { path: 'D:\\m\\custom.gguf', name: 'custom', format: 'gguf' },
    launch: { strataFamily: 'qwen4-35b-a3b', modelSize: 'UD-IQ4_XS', restartExisting: false, ple: 'q4', effort: 'low', enginePath: 'X:\\e.exe' },
    allowMissing: true
  });
  assert.equal(manual.args[manual.args.indexOf('--family') + 1], 'qwen4-35b-a3b');
  assert.equal(manual.args[manual.args.indexOf('--model') + 1], 'UD-IQ4_XS');
  assert.ok(!manual.args.includes('--restart'));
  assert.ok(manual.args.includes('--ple'));
  assert.ok(manual.args.includes('--effort'));
  assert.ok(!manual.args.includes('--engine-path'), '--engine-path ignored outside hy4-flash');
});

test('llamacppAdapter isolates away from sm_75 when CUDA13 auto variant used with empty gpuIds', () => {
  const hw = {
    driverCuda: '13.0',
    gpus: [
      { index: 0, name: 'RTX 3080 Ti Laptop', computeCap: '8.6', smCode: 'sm_86', vramFreeMiB: 14000 },
      { index: 1, name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramFreeMiB: 8000 }
    ]
  };
  const r = llamacpp.buildCommand({
    exePath: process.execPath,
    model: { path: 'D:\\m.gguf', name: 'm', format: 'gguf' },
    launch: { gpuIds: '' },
    ecfg: { variant: 'cuda13' },
    hw,
    allowMissing: true
  });
  assert.equal(r.env.CUDA_VISIBLE_DEVICES, '0');
  assert.ok(r.args.includes('-mg'));
});

test('buildServeCommand normalizes Seppia auto ctx, kv fallback, vramBudget and embedHost', () => {
  const r = buildServeCommand({
    exePath: process.execPath,
    model: { path: process.execPath, family: 'muse' },
    launch: { ctx: 'auto', kvQuant: 'nvfp4', vramBudget: 'abc', embedHost: 'host' },
    allowMissing: true
  });
  assert.equal(r.args[r.args.indexOf('--ctx') + 1], '8192');
  assert.equal(r.args[r.args.indexOf('--embed-host') + 1], 'on');
  assert.ok(!r.args.includes('--vram-budget'));
  assert.ok(!r.args.some(a => a.includes('kv=nvfp4')), 'invalid KV for family falls back to valid quant');
});

test('detectLogIssues recognizes PTX toolchain crash and Strata route/component/restart errors', () => {
  const ptx = detectLogIssues({ engineId: 'llamacpp', logText: 'CUDA error: the provided PTX was compiled with an unsupported toolchain (current device: 1)', launch: {} });
  assert.ok(ptx.some(i => i.id === 'cuda-ptx-toolchain' && i.fix.type === 'llamacpp-backend-for-gpu'));

  const st = detectLogIssues({
    engineId: 'strata',
    logText: 'this model size is not a model size Strata knows\nNo engine for this PC was found, run strata update --want-engine\n--no-tui refuses without --restart',
    launch: {}
  });
  const ids = st.map(i => i.id);
  assert.ok(ids.includes('strata-family-route'));
  assert.ok(ids.includes('strata-engine-component'));
  assert.ok(ids.includes('strata-restart-refused'));
});

test('pickFeedPackage picks matching shape/cuda13 package compatible with GPU archs and driver', () => {
  const plat = process.platform === 'win32' ? 'windows-x86_64' : `${process.platform}-x86_64`;
  const feed = {
    engine: { packages: [
      { version: '0.1.90', platform: plat, backend: 'cuda', variant: 'cuda12', archs: ['sm_75', 'sm_86'], url: 'https://github.com/a/b' },
      { version: '0.1.94', platform: plat, backend: 'cuda', variant: 'cuda13', archs: ['sm_75', 'sm_86', 'sm_89'], min_driver: { nvidia: '580.65' }, url: 'https://github.com/a/b13' }
    ] },
    shape_engines: { packages: [
      { version: '0.1.94', shape: 'q4_lite', platform: plat, backend: 'cuda', variant: 'cuda13', archs: ['sm_86'], size: 100, url: 'pkg-q4.tar.gz' }
    ] }
  };
  const hw = { driverCuda: '13.0', gpus: [{ smCode: 'sm_86', driverVersion: '591.44' }] };
  const gen = pickFeedPackage(feed, { engineKind: 'generic', hw });
  assert.equal(gen.version, '0.1.94');
  const sh = pickFeedPackage(feed, { engineKind: 'shape', shape: 'q4_lite', hw });
  assert.equal(sh.shape, 'q4_lite');
  assert.ok(componentInstalledInOverview({ genericUsable: true }, { engineKind: 'generic' }));
  assert.ok(!componentInstalledInOverview({ genericUsable: false }, { engineKind: 'generic' }));
});
