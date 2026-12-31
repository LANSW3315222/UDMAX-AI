'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { EngineHub } = require('../src/backend/engineHub');
const { LaunchDoctor, detectLogIssues } = require('../src/backend/launchDoctor');
const { computeHardwareRecommendation, computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');
const llamacpp = require('../src/backend/engines/llamacppAdapter');

function tmpdir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `udmax-${tag}-`)); }

function fakeStore(initial) {
  let cfg = JSON.parse(JSON.stringify(initial));
  return {
    get: () => cfg,
    update: (patch) => { cfg = Object.assign({}, cfg, patch); return cfg; },
    updateEngine(id, patch) {
      cfg.engines = Object.assign({}, cfg.engines, { [id]: Object.assign({}, (cfg.engines || {})[id] || {}, patch) });
      return cfg.engines[id];
    },
    updateEngineLaunch(id, patch) {
      cfg.engineLaunch = Object.assign({}, cfg.engineLaunch || {}, { [id]: Object.assign({}, (cfg.engineLaunch || {})[id] || {}, patch) });
      return cfg.engineLaunch[id];
    }
  };
}

test('llamacpp Vulkan buildCommand uses GGML_VK_VISIBLE_DEVICES for selected GPU1 and never CUDA_VISIBLE_DEVICES', () => {
  const model = { name: 'Qwen4', format: 'gguf', path: __filename };
  const b = llamacpp.buildCommand({
    exePath: __filename, model,
    launch: { gpuIds: '1', device: '1', port: 18201, ctx: '8192', gpuLayers: '99', variant: 'vulkan' },
    hw: { gpus: [{ index: 0, computeCap: '8.6' }, { index: 1, computeCap: '7.5' }] },
    ecfg: { variant: 'cuda13' }, allowMissing: true
  });
  assert.equal(b.env.GGML_VK_VISIBLE_DEVICES, '1');
  assert.equal(b.env.CUDA_VISIBLE_DEVICES, '1');
  const cmd = Array.isArray(b.args) ? b.args.join(' ') : b.commandPreview;
  assert.ok(cmd.includes('-mg 0') || b.commandPreview.includes('-mg 0'));
  assert.ok(!b.commandPreview.includes('-mg 1'));
});

test('engineHub resolveExe honors launch/ecfg variant and applyVariantSelection switches binaryPath', () => {
  const root = tmpdir('variants');
  const cuda13Bin = path.join(root, 'versions', 'b13741-cuda13.5', 'llama-server');
  const vkBin = path.join(root, 'versions', 'import-b13574-vulkan', 'llama-server');
  const c12Bin = path.join(root, 'versions', 'b13741-cuda12.8', 'llama-server');
  for (const f of [cuda13Bin, vkBin, c12Bin]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
  const versions = [
    { version: 'b13741', variant: 'cuda13', binaryPath: cuda13Bin, versionDir: path.dirname(cuda13Bin) },
    { version: 'b13574', variant: 'auto', binaryPath: vkBin, versionDir: path.dirname(vkBin) },
    { version: 'b13741', variant: 'cuda12', binaryPath: c12Bin, versionDir: path.dirname(c12Bin) }
  ];
  const store = fakeStore({ engines: { llamacpp: { variant: 'cuda13', binaryPath: cuda13Bin, versions } } });
  const hub = new EngineHub(store, () => {});
  // Explicit launch variant overrides ecfg variant
  assert.equal(hub.resolveExe(store.get(), 'llamacpp', { variant: 'vulkan' }), vkBin);
  assert.equal(hub.resolveExe(store.get(), 'llamacpp', { variant: 'cuda12' }), c12Bin);
  // ecfg variant used when launch variant is auto
  assert.equal(hub.resolveExe(store.get(), 'llamacpp', { variant: 'auto' }), cuda13Bin);
  // Path-inferred variant works for legacy 'auto' entries (vulkan folder)
  store.get().engines.llamacpp.variant = 'vulkan';
  assert.equal(hub.resolveExe(store.get(), 'llamacpp', {}), vkBin);
  // applyVariantSelection switches binaryPath + variant persistently
  const r = hub.applyVariantSelection('llamacpp', 'cuda12');
  assert.equal(r.matched, true);
  assert.equal(store.get().engines.llamacpp.binaryPath, c12Bin);
  assert.equal(store.get().engines.llamacpp.variant, 'cuda12');
});

test('launchDoctor flags CUDA13 binary on sm_75 pre-launch and applies backend switch without switching GPU', async () => {
  const dir = tmpdir('doc-sm75');
  const cuda13Bin = path.join(dir, 'b13741-cuda13.5', 'llama-server');
  const vkBin = path.join(dir, 'vulkan-b13574', 'llama-server');
  for (const f of [cuda13Bin, vkBin]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
  const versions = [
    { version: 'b13741', variant: 'cuda13', binaryPath: cuda13Bin, versionDir: path.dirname(cuda13Bin) },
    { version: 'b13574', variant: 'vulkan', binaryPath: vkBin, versionDir: path.dirname(vkBin) }
  ];
  const hw = {
    ram: { totalGiB: 110, freeGiB: 90 },
    gpus: [
      { index: 0, name: 'RTX 3080 Ti', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 },
      { index: 1, name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7700 }
    ]
  };
  const store = fakeStore({
    activeEngineId: 'llamacpp', models: [{ id: 'm1', format: 'gguf', path: '/tmp/m.gguf', name: 'Qwen4' }],
    engineLaunch: { llamacpp: { port: 18201, gpuIds: '1', device: '1', gpuLayers: '99' } },
    engines: { llamacpp: { variant: 'cuda13', binaryPath: cuda13Bin, versions } }
  });
  let appliedVariant = '';
  const engineHub = {
    resolveExe: () => cuda13Bin,
    applyVariantSelection: (id, v) => { appliedVariant = v; return { matched: true }; },
    updateConfig: () => {},
    deployOnline: async () => ({ binaryPath: vkBin })
  };
  const serverManager = {
    instances: new Map(), getFullLogText: () => '',
    resolveModelFor: (cfg) => cfg.models[0],
    stop: async () => {}
  };
  const doctor = new LaunchDoctor({ store, engineHub, serverManager, getHardware: async () => hw });
  const d = await doctor.diagnose({ engineId: 'llamacpp' });
  const it = d.issues.find(i => i.id === 'llamacpp-cuda13-sm75');
  assert.ok(it && it.severity === 'error' && it.fix.type === 'llamacpp-backend-for-gpu');
  assert.ok(!d.issues.some(i => i.id === 'cuda-ptx-risk'));
  await doctor.applyFix(it, { engineId: 'llamacpp', launchPatch: {}, launch: {}, modelId: 'm1' });
  assert.equal(appliedVariant, 'vulkan');

  const logIssues = detectLogIssues({ engineId: 'llamacpp', logText: 'CUDA error: the provided PTX was compiled with an unsupported toolchain.', launch: {} });
  assert.equal(logIssues.find(i => i.id === 'cuda-ptx-toolchain').fix.type, 'llamacpp-backend-for-gpu');
});

test('Strata catalog fallback never picks native pack tier for GGUF on 8GB GPU, and doctor catches pack tier on GGUF', async () => {
  const { recommendCatalogBuild, getCachedStrataRoute } = require('../src/backend/strataEngines');
  const r = recommendCatalogBuild('qwen4-35b-a3b', 'UD-IQ3_S', { vramGiB: 8 });
  assert.ok(!/^(Compact|Balanced|Ultra)$/i.test(r.modelSize), 'got pack tier ' + r.modelSize);
  assert.equal(r.modelSize, 'UD-IQ3_XXS');

  const fakePath = tmpdir('q3s-model') + '/Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf';
  fs.writeFileSync(fakePath, 'GGUF');
  const model = { id: 'm-q3s', format: 'gguf', name: 'Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002', path: fakePath, family: 'qwen4' };
  const hw = { gpus: [{ index: 1, vramTotalMiB: 8192 }] };
  const route = getCachedStrataRoute(model, { gpuIds: '1', modelSize: 'auto', strataFamily: 'auto' }, hw);
  assert.ok(!/^(Compact|Balanced|Ultra)$/i.test(route.modelSize), 'route picked pack tier ' + route.modelSize);

  const dir = tmpdir('doc-pack-gguf');
  const store = fakeStore({
    activeEngineId: 'strata', models: [model],
    engineLaunch: { strata: { port: 0, gpuIds: '1', modelSize: 'Compact', strataFamily: 'auto' } },
    engines: { strata: { binaryPath: '', variant: 'auto' } }
  });
  store.get().engineLaunch.strata.port = 19876;
  const doctor = new LaunchDoctor({
    store,
    engineHub: { resolveExe: () => '', findBasaltRoot: () => '' },
    serverManager: { instances: new Map(), getFullLogText: () => '', resolveModelFor: (cfg) => cfg.models[0], stop: async () => {} },
    getHardware: async () => ({ gpus: hw.gpus, ram: { totalGiB: 110 } })
  });
  const d = await doctor.diagnose({ engineId: 'strata', modelId: model.id });
  const it = d.issues.find(i => i.id === 'strata-pack-tier-on-gguf');
  assert.ok(it && it.fix.patch.modelSize === 'auto');
});

test('Strata 8GB recommendation uses 32k int8 r768 mtp/vision off; MoE 8GB relief steps by +6; Vulkan OOM matched', () => {
  const hw8 = { ram: { totalGiB: 110 }, gpus: [{ index: 1, name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7700 }] };
  const r = computeHardwareRecommendation({ engineId: 'strata', hw: hw8, model: { family: 'qwen4', sizeGiB: 26.8, name: 'Qwen4-35B-A3B-UD-IQ3_XXS' }, launch: { gpuIds: '1' } });
  assert.equal(r.patch.context, '32k');
  assert.equal(r.patch.kv, 'int8');
  assert.equal(r.patch.vramReserveMib, 768);
  assert.equal(r.patch.mtp, 'off');
  assert.equal(r.patch.vision, 'off');
  assert.equal(r.patch.gpuIds, '1');

  const rel = computeMemoryReliefPatch('llamacpp', { ctx: '8192', gpuLayers: '99', extraArgs: '--n-cpu-moe 28 --load-mode none' }, hw8, ['1'], { family: 'qwen4' });
  assert.ok(/--n-cpu-moe 34/.test(rel.extraArgs), 'got ' + rel.extraArgs);

  const voom = detectLogIssues({ engineId: 'llamacpp', logText: 'ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory\nfailed to allocate Vulkan0 buffer', launch: {} });
  assert.ok(voom.some(i => i.id === 'oom' && i.fix.type === 'memory-relief'));

  // Basalt recommend with explicit GPU1 (2080S sm_75) respects user's explicit choice and selects local-sm75 variant
  const hwDual = { ram: { totalGiB: 110 }, gpus: [hw8.gpus[0], { index: 0, name: 'RTX 3080 Ti', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 }] };
  const rb = computeHardwareRecommendation({ engineId: 'basalt', hw: hwDual, model: { format: 'basalt', family: 'muse', sizeGiB: 13.86 }, launch: { gpuIds: '1' }, ecfg: {} });
  assert.equal(rb.patch.gpuIds, '1');
  assert.equal(rb.targetGpuName, 'RTX 2080 Super');
  assert.equal(rb.variant, 'local-sm75');
  assert.equal(rb.patch.kv, 'int8');

  // llama.cpp recommend for explicit GPU1 chooses Vulkan/CUDA12 backend variant for sm_75
  const rl = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw8, model: { family: 'qwen4', sizeGiB: 26.76, name: 'Qwen4-35B-A3B-UD-IQ3_XXS' }, launch: { gpuIds: '1' }, ecfg: { variant: 'cuda13', binaryPath: '/x/cuda13.5/llama-server', versions: [{ variant: 'cuda13', binaryPath: __filename }] } });
  assert.equal(rl.patch.variant, 'vulkan');
  assert.equal(rl.variant, 'vulkan');
});

test('Strata variant=control must never switch binaryPath via versions list (regression: 0.1.55 override)', () => {
  const root = tmpdir('strata-control');
  const v02 = path.join(root, 'v0.2.42', 'bin', 'strata');
  const sys = path.join(root, 'local-bin', 'strata');
  for (const f of [v02, sys]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
  const versions = [{ version: '0.2.29', variant: 'control', binaryPath: sys, versionDir: path.dirname(sys) }];
  const store = fakeStore({ engines: { strata: { variant: 'control', binaryPath: v02, versionDir: path.dirname(path.dirname(v02)), versions } } });
  const hub = new EngineHub(store, () => {});
  assert.equal(hub.resolveExe(store.get(), 'strata', {}), v02);
  assert.equal(hub.resolveExe(store.get(), 'strata', { variant: 'control' }), v02);
  const r = hub.applyVariantSelection('strata', 'control');
  assert.equal(r.matched, false);
  assert.equal(store.get().engines.strata.binaryPath, v02);
});

test('launchDoctor catches Strata load-stage exit without OOM text and memory-relief closes drafting', () => {
  const log = 'strata: The engine stopped while it was loading the model (exit code 1): strata generate: native dense projections: native dense (STRATA_HC_Q8) upload blk.22';
  const found = detectLogIssues({ engineId: 'strata', logText: log, launch: {} });
  const it = found.find(i => i.id === 'strata-load-exit');
  assert.ok(it && it.severity === 'error' && it.autoFixable && it.fix.type === 'retry-only');

  const rel = computeMemoryReliefPatch('strata', { context: '32k', kv: 'int8', vramReserveMib: 768, mtp: 'off', drafting: 'auto' }, { gpus: [{ index: 1, vramTotalMiB: 8192 }] }, ['1'], { format: 'gguf' });
  assert.equal(rel.vramReserveMib, 1280);
  assert.equal(rel.context, '16k');
  assert.equal(rel.drafting, 'off');
});

test('keepMoeExtraFlags preserves moe-cache-mib and strataAdapter honors explicit drafting off', () => {
  const { keepMoeExtraFlags } = require('../src/backend/launchDoctor');
  const kept = keepMoeExtraFlags('--n-cpu-moe 30 --moe-cache-mib 256 --load-mode none -b 2048');
  assert.ok(/(--n-cpu-moe 30)/.test(kept) && /--moe-cache-mib 256/.test(kept) && /--load-mode none/.test(kept) && !/-b 2048/.test(kept), kept);

  const strata = require('../src/backend/engines/strataAdapter');
  const b = strata.buildCommand({
    exePath: __filename, model: { path: '/tmp/m-UD-IQ3_XXS.gguf', name: 'm', format: 'gguf' },
    launch: { port: 18202, context: '32k', kv: 'int8', mtp: 'off', drafting: 'off' },
    strataRoute: { family: 'qwen4-35b-a3b', modelSize: 'UD-IQ3_XXS' }, allowMissing: true
  });
  const s = b.args.join(' ');
  assert.ok(s.includes('--mtp off') && s.includes('--drafting off'), s);
});

test('llama.cpp 8GB MoE text/vision recommendations match Stage 4-5 measured sweet spots', () => {
  const hw8 = { cpu: { threads: 24 }, ram: { totalGiB: 110 }, gpus: [{ index: 1, name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7700 }] };
  const ecfg = { variant: 'cuda13', binaryPath: '/x/cuda13.5/llama-server', versions: [{ variant: 'cuda13', binaryPath: __filename }] };

  // 1) ~26.8 GiB MoE text (UD-IQ3_XXS): ncm32 + mc1024 + t20 + 16k
  const r1 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw8, model: { family: 'qwen4', sizeGiB: 26.8, name: 'Qwen4-35B-A3B-UD-IQ3_XXS' }, launch: { gpuIds: '1' }, ecfg });
  assert.equal(r1.patch.variant, 'vulkan');
  assert.equal(r1.patch.ctx, '16384');
  assert.equal(r1.patch.threads, 20);
  assert.ok(/--n-cpu-moe 32\b/.test(r1.patch.extraArgs) && /--moe-cache-mib 1024/.test(r1.patch.extraArgs) && /--load-mode none/.test(r1.patch.extraArgs), r1.patch.extraArgs);
  assert.equal(r1.patch.vision, 'off');

  // 2) ~29.8 GiB MoE text (UD-IQ4_XS): ncm29 without moe-cache
  const r2 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw8, model: { family: 'qwen4', sizeGiB: 29.8, name: 'Qwen4-35B-A3B-UD-IQ4_XS' }, launch: { gpuIds: '1' }, ecfg });
  assert.ok(/--n-cpu-moe 29\b/.test(r2.patch.extraArgs) && !/--moe-cache-mib/.test(r2.patch.extraArgs), r2.patch.extraArgs);

  // 3) Vision with mmproj: ctx 8192, GPU mmproj offload, no moe-cache; stale cross-model mmproj ignored
  const mdir = tmpdir('mmbind'); fs.mkdirSync(path.join(mdir, 'IQ3_S'), { recursive: true });
  const ownMm = path.join(mdir, 'IQ3_S', 'mmproj-BF16.gguf'); fs.writeFileSync(ownMm, 'x');
  const staleMm = path.join(mdir, 'mmproj-stale.gguf'); fs.writeFileSync(staleMm, 'x');
  const r3 = computeHardwareRecommendation({ engineId: 'llamacpp', hw: hw8, model: { family: 'qwen4', format: 'gguf', path: path.join(mdir, 'IQ3_S', 'm.gguf'), sizeGiB: 27.8, name: 'Qwen4-35B-A3B-UD-IQ3_S' }, launch: { gpuIds: '1', mmprojPath: staleMm }, ecfg });
  assert.equal(r3.patch.mmprojPath, ownMm);
  assert.equal(r3.patch.ctx, '8192');
  assert.equal(r3.patch.vision, 'auto');
  assert.equal(r3.patch.mmprojOffload, true);
  assert.ok(!/--moe-cache-mib/.test(r3.patch.extraArgs) && !/--no-mmproj-offload/.test(r3.patch.extraArgs));

  // 4) Memory relief on 8GB keeps mmproj on GPU until ncm>=36 and ctx<=4096
  const rel = computeMemoryReliefPatch('llamacpp', { ctx: '8192', mmprojPath: __filename, vision: 'auto', extraArgs: '--n-cpu-moe 32 --moe-cache-mib 1024 --load-mode none' }, hw8, ['1'], { family: 'qwen4' });
  assert.ok(!/--no-mmproj-offload/.test(rel.extraArgs), rel.extraArgs);
  assert.ok(/--moe-cache-mib 1024/.test(rel.extraArgs));
});
