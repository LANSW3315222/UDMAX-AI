'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SeppiaCore } = require('../src/backend/core');
const { EngineHub } = require('../src/backend/engineHub');
const { LaunchDoctor } = require('../src/backend/launchDoctor');

const GPU_3080 = { index: 0, name: 'NVIDIA GeForce RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 };
const GPU_2080 = { index: 1, name: 'NVIDIA GeForce RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7700 };
const HW_DUAL = { ram: { totalGiB: 110 }, cpu: { threads: 24 }, gpus: [GPU_3080, GPU_2080] };

function tmpdir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `udmax-${tag}-`)); }

function makeLocalBasaltTree(baseDir, dirName = 'basalt-turing') {
  const root = path.join(baseDir, dirName);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'serve'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname="basalt"\n');
  fs.mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv', 'bin', 'python'), '');
  const exe = path.join(binDir, 'basalt');
  fs.writeFileSync(exe, '#!/bin/sh\necho "Basalt 0.11.0-sm75"\n');
  fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(binDir, 'libcublas.so.13'), '');
  fs.writeFileSync(path.join(binDir, 'libcublasLt.so.13'), '');
  return { root, exe };
}

function makePrebuiltAmpereEntry(baseDir) {
  const vdir = path.join(baseDir, 'engines', 'versions', 'v0.11.0-ampere.4-linux-x64');
  const bin = path.join(vdir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const exe = path.join(bin, 'basalt');
  fs.writeFileSync(exe, '#!/bin/sh\necho "Basalt 0.11.0"\n');
  fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(bin, 'libcublas.so.13'), '');
  return {
    version: 'v0.11.0-ampere.4', versionDir: vdir, binaryPath: exe,
    variant: 'win-x64-ampere', external: false, installedAt: new Date().toISOString()
  };
}

function seedStoreForCore(core, prebuiltEntry, modelPath, extraLaunch = {}) {
  const cfg = core.store.get();
  cfg.activeEngineId = 'basalt';
  cfg.models = [{ id: 'bm1', name: 'Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS', format: 'basalt', family: 'qwen4', sizeGiB: 27.93, path: modelPath }];
  cfg.activeModelId = 'bm1';
  cfg.engines.basalt = Object.assign({}, cfg.engines.basalt, {
    variant: 'auto', binaryPath: prebuiltEntry.binaryPath, versionDir: prebuiltEntry.versionDir,
    installedVersion: prebuiltEntry.version, versions: [prebuiltEntry]
  });
  cfg.engineLaunch.basalt = Object.assign({}, cfg.engineLaunch.basalt, {
    port: 18284, gpuIds: '0', gpu: '0', device: '0', kv: 'nvfp4', vramReserveMib: 1200, spec: '4', vision: 'dynamic'
  }, extraLaunch);
  // Persist into ConfigStore internal data cleanly
  core.store.update({
    activeEngineId: cfg.activeEngineId, models: cfg.models, activeModelId: cfg.activeModelId,
    engines: cfg.engines, engineLaunch: cfg.engineLaunch
  });
}

test('端到端: 用户只导入过官方 Ampere 二进制时，显式选 2080S 点一键推荐也绝不改选 3080Ti', async () => {
  const dir = tmpdir('core-rec-sm75');
  const prebuilt = makePrebuiltAmpereEntry(dir);
  const modelPath = path.join(dir, 'qwen4.basalt');
  fs.writeFileSync(modelPath, 'BASALTMF');

  const core = new SeppiaCore({ dataDir: path.join(dir, 'data') });
  seedStoreForCore(core, prebuilt, modelPath, { gpuIds: '1', gpu: '1', device: '1' });
  core.getHardwareCached = async () => HW_DUAL;

  try {
    const r = await core.dispatch('launch.recommendHardware', {
      engineId: 'basalt', modelId: 'bm1', gpuIds: '1', forceHardware: true
    });
    assert.equal(r.ok, true);
    assert.equal(r.gpuIds, '1', 'must keep 2080S');
    assert.equal(r.targetGpuIndex, 1);
    assert.match(r.targetGpuName, /2080 Super/);
    assert.equal(r.variant, 'local-sm75');
    assert.equal(r.patch.kv, 'int8');
    assert.equal(r.patch.spec, '4');
    assert.equal(r.patch.vramReserveMib, '');
    assert.equal(r.launch.gpuIds, '1', 'persisted launch.gpuIds must be 1');
    assert.equal(r.launch.kv, 'int8');
    assert.equal(r.engineConfig.variant, 'local-sm75', 'variant must actually persist in store via engineHub');
    // No Ampere local-sm75 binary imported yet -> variantMissing true with Basalt-specific hint (not llama.cpp, not online deploy)
    assert.equal(r.variantMissing, true);
    assert.ok(r.reasons.some(x => /导入本地引擎/.test(x) && !/llama\.cpp/i.test(x)), 'must show Basalt local import hint: ' + r.reasons.join(' | '));
    assert.ok(!/3080 Ti/.test(r.targetGpuName));
    // Variant missing must not claim llama.cpp or online deploy
    const missReasons = r.reasons.filter(x => /尚未|未安装/.test(x)).join('\n');
    assert.ok(!/llama\.cpp/.test(missReasons));
    assert.ok(!/在线部署/.test(missReasons.replace('不支持在线部署', '')), 'must not suggest online deploy for local-sm75');
  } finally {
    await core.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('端到端: 导入 Linux 无后缀 bin/basalt (kind=auto) 自动识别为 local-sm75 并落库，随后推荐与上下文方案都用 2080S', async () => {
  const dir = tmpdir('core-import-sm75');
  const prebuilt = makePrebuiltAmpereEntry(dir);
  const local = makeLocalBasaltTree(dir, 'my-engine-local');
  const modelPath = path.join(dir, 'qwen4.basalt');
  fs.writeFileSync(modelPath, 'BASALTMF');

  const core = new SeppiaCore({ dataDir: path.join(dir, 'data') });
  seedStoreForCore(core, prebuilt, modelPath);
  core.getHardwareCached = async () => HW_DUAL;

  try {
    const imp = await core.dispatch('engines.importLocal', {
      engineId: 'basalt', path: local.exe, kind: 'auto'
    });
    assert.equal(imp.ok, true, 'Linux ELF/no-extension executable must import as exe, not zip');
    assert.equal(imp.binaryPath, local.exe);

    const afterImp = core.store.get();
    assert.equal(afterImp.engines.basalt.variant, 'local-sm75', 'importing local exe registers local-sm75 variant');
    assert.equal(afterImp.engines.basalt.binaryPath, local.exe);
    assert.ok(afterImp.engines.basalt.versions.some(v => v.variant === 'local-sm75' && v.binaryPath === local.exe));

    // Explicitly select GPU 1 (2080S) and run context plan flow
    const plans = await core.dispatch('launch.contextPlans', {
      engineId: 'basalt', modelId: 'bm1', gpuIds: '1'
    });
    assert.equal(plans.ok, true);
    assert.equal(plans.gpu.index, 1, 'context modal must target GPU1 (2080S)');
    assert.match(plans.gpu.name, /2080 Super/);
    assert.equal(plans.gpuSwitchNote, '', 'no switch-away note when 2080S is valid for target variant');
    assert.equal(plans.variant, 'local-sm75');

    const app = await core.dispatch('launch.applyContextPlan', {
      engineId: 'basalt', modelId: 'bm1', gpuIds: '1', key: '256k'
    });
    assert.equal(app.ok, true);
    assert.equal(app.targetGpuIndex, 1);
    assert.match(app.targetGpuName, /2080 Super/);
    assert.equal(app.launch.gpuIds, '1', 'applied context plan must atomically persist gpuIds=1');
    assert.equal(app.launch.maxContext, 262144);
    assert.equal(app.launch.kv, 'int8');
    assert.equal(app.launch.kvResident, 32768);
    assert.equal(app.launch.vramReserveMib, '');
    assert.equal(app.variantMissing, false, 'local-sm75 binary was imported so no variantMissing');
    assert.equal(app.engineConfig.variant, 'local-sm75');
    assert.equal(app.engineConfig.binaryPath, local.exe);

    // resolveExe and buildCommand must resolve to the imported local binary and GPU1 config
    const resolved = core.engineHub.resolveExe(core.store.get(), 'basalt');
    assert.equal(resolved, local.exe);
    const doctor = await core.dispatch('launch.diagnose', { engineId: 'basalt' });
    assert.ok(!doctor.issues.some(i => i.id === 'gpu-arch-mismatch' || i.id === 'engine-missing' || i.id === 'basalt-variant-mismatch'),
      'unexpected doctor issues: ' + JSON.stringify(doctor.issues.map(i => i.id)));
  } finally {
    await core.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local-sm75 变体下若 binaryPath 仍是 Ampere 预编译包，resolveExe 不返回它且 doctor 不诱导在线下载', async () => {
  const dir = tmpdir('guard-sm75-exe');
  const prebuilt = makePrebuiltAmpereEntry(dir);
  const store = {
    get: () => ({ engines: { basalt: { variant: 'local-sm75', binaryPath: prebuilt.binaryPath, versionDir: prebuilt.versionDir, versions: [prebuilt] } } }),
    updateEngine(id, patch) { this._e = patch; },
  };
  const hub = new EngineHub(store, () => {});
  assert.equal(hub.resolveExe(store.get(), 'basalt'), '', 'must never run Ampere prebuilt binary under local-sm75 variant');

  const fullStore = {
    get: () => ({
      activeEngineId: 'basalt',
      models: [{ id: 'b1', format: 'basalt', family: 'qwen4', path: __filename }],
      engineLaunch: { basalt: { gpuIds: '1', port: 18285 } },
      engines: { basalt: { variant: 'local-sm75', binaryPath: prebuilt.binaryPath, versionDir: prebuilt.versionDir, versions: [prebuilt] } }
    })
  };
  const engineHub = {
    resolveExe: (cfg, id) => hub.resolveExe(fullStore.get(), 'basalt'),
    findBasaltRoot: () => path.dirname(prebuilt.versionDir)
  };
  const doctor = new LaunchDoctor({
    store: fullStore, engineHub,
    serverManager: { instances: new Map(), getFullLogText: () => '', resolveModelFor: (cfg) => cfg.models[0] },
    getHardware: async () => HW_DUAL
  });
  const d = await doctor.diagnose({ engineId: 'basalt' });
  const miss = d.issues.find(i => i.id === 'engine-missing');
  assert.ok(miss, 'should report missing valid local sm_75 binary');
  assert.equal(miss.autoFixable, false);
  assert.equal(miss.fix, null, 'must NOT offer deploy-engine online download for local-sm75');
});

test('非 auto 预编译变体与 auto 未显式选卡的旧行为保持兼容', () => {
  const { computeHardwareRecommendation } = require('../src/backend/hardwareRecommend');
  // Explicit pinned Blackwell variant + 2080S -> switches to Ampere-compatible GPU0
  const pinned = computeHardwareRecommendation({
    engineId: 'basalt', hw: HW_DUAL, model: { format: 'basalt', family: 'qwen4', sizeGiB: 27.9 },
    launch: { gpuIds: '1' }, ecfg: { variant: 'win-x64' }
  });
  assert.equal(pinned.gpuIds, '0');
  assert.equal(pinned.patch.kv, 'nvfp4');
  // Auto (non-explicit) on dual GPU machine prefers GPU0 (3080 Ti)
  const autoDual = computeHardwareRecommendation({
    engineId: 'basalt', hw: HW_DUAL, model: { format: 'basalt', family: 'qwen4', sizeGiB: 27.9 },
    launch: {}, ecfg: { variant: 'auto' }
  });
  assert.equal(autoDual.gpuIds, '0');
  assert.equal(autoDual.variant, 'win-x64-ampere');
});

test('显存卸载补丁在 sm_75 目标卡上保持 int8 且不切换 nvfp4 / 强加预留', () => {
  const { computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');
  const patch = computeMemoryReliefPatch('basalt', { gpuIds: '1', maxContext: 262144, kv: 'int8', spec: '4' }, HW_DUAL, null, { format: 'basalt' });
  assert.equal(patch.kv, 'int8');
  assert.equal(patch.vramReserveMib, '');
  assert.equal(patch.spec, '4');
  assert.equal(patch.maxContext, 131072);
});

test('updateConfig 切换变体时自动同步已登记 versions 条目的 binaryPath', async () => {
  const dir = tmpdir('variant-sync');
  try {
    const core = new SeppiaCore({ dataDir: dir });
    const tree = makeLocalBasaltTree(dir, 'basalt-turing');
    // Seed two registered variants with separate fake binaries (ampere path & local-sm75 path)
    const ampereDir = path.join(dir, 'win-x64-ampere', 'bin');
    fs.mkdirSync(ampereDir, { recursive: true });
    const ampereExe = path.join(ampereDir, 'basalt');
    fs.writeFileSync(ampereExe, '#!/bin/sh\necho ampere\n');
    fs.chmodSync(ampereExe, 0o755);
    core.store.updateEngine('basalt', {
      variant: 'win-x64-ampere',
      binaryPath: ampereExe,
      versions: [
        { id: 'v_ampere', version: '0.11.0', variant: 'win-x64-ampere', binaryPath: ampereExe, versionDir: path.dirname(ampereDir), external: true },
        { id: 'v_local', version: '0.11.0-sm75', variant: 'local-sm75', binaryPath: tree.exe, versionDir: tree.root, external: true }
      ]
    });
    core.engineHub.updateConfig('basalt', { variant: 'local-sm75' });
    let ecfg = core.store.get().engines.basalt;
    assert.equal(ecfg.variant, 'local-sm75');
    assert.equal(ecfg.binaryPath, tree.exe);
    assert.equal(core.engineHub.resolveExe(core.store.get(), 'basalt'), tree.exe);
    // Switching back to win-x64-ampere should restore the ampere binary via updateConfig
    core.engineHub.updateConfig('basalt', { variant: 'win-x64-ampere' });
    ecfg = core.store.get().engines.basalt;
    assert.equal(ecfg.binaryPath, ampereExe);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
