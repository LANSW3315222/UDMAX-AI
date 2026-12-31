'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { LaunchDoctor, detectLogIssues, removeFlagsFromExtra } = require('../src/backend/launchDoctor');
const { computeHardwareRecommendation, computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');
const { enrichLaunchWithSidecars } = require('../src/backend/modelIntegrity');
const llamacpp = require('../src/backend/engines/llamacppAdapter');
const basalt = require('../src/backend/engines/basaltAdapter');
const { buildServeCommand } = require('../src/backend/launchBuilder');
const { getAdapter } = require('../src/backend/engines/registry');

const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `udmax-${p}-`));

function makeStore(initial) {
  let cfg = JSON.parse(JSON.stringify(initial));
  const calls = { updateEngineLaunch: [] };
  return {
    dataDir: tmpDir('store'),
    calls,
    get: () => cfg,
    update(patch) { cfg = Object.assign({}, cfg, patch); return cfg; },
    updateEngineLaunch(id, patch) {
      calls.updateEngineLaunch.push({ id, patch });
      if (id === 'seppia') cfg.launch = Object.assign({}, cfg.launch || {}, patch);
      else cfg.engineLaunch = Object.assign({}, cfg.engineLaunch || {}, { [id]: Object.assign({}, (cfg.engineLaunch || {})[id] || {}, patch) });
      return id === 'seppia' ? cfg.launch : cfg.engineLaunch[id];
    }
  };
}

function makeHarness({ engineId = 'llamacpp', launch = {}, models = [], modelId = '', instState = 'error', logs = '', hw } = {}) {
  const modelObj = models[0] || null;
  const store = makeStore(Object.assign({
    activeEngineId: engineId, activeModelId: modelId || (modelObj ? modelObj.id : ''),
    models,
    launch: Object.assign({ port: 8003, ctx: '8192', vramBudget: '10gb' }, launch),
    engine: { binaryPath: '/nonexistent-engine' },
    engineLaunch: Object.assign({}, { [engineId]: Object.assign({ port: 18101, ctx: '16384' }, launch) }),
    engines: Object.assign({}, { [engineId]: { binaryPath: '/nonexistent-engine', variant: 'auto' } })
  }, {}));
  const inst = instState ? { state: instState, ready: instState === 'running', lastError: '', logs: [] } : undefined;
  const instances = new Map(inst ? [[engineId, inst]] : []);
  const serverManager = {
    instances,
    getFullLogText: () => logs,
    getStatus: () => inst || { state: 'stopped' },
    resolveModelFor: (cfg, id, mid) => cfg.models.find(m => m.id === (mid || cfg.activeModelId)) || cfg.models.find(m => (getAdapter(id).modelFormats || []).includes(m.format)) || null,
    stop: async () => { if (inst) inst.state = 'stopped'; }
  };
  const engineHub = {
    resolveExe: () => '',
    findBasaltRoot: () => '/nonexistent-root',
    updateConfig: () => {},
    fetchCublas: async () => ({ dir: '', files: [] })
  };
  const defaultHw = hw || { gpus: [{ index: 0, name: 'RTX 3080 Ti', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 }, { index: 1, name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7800 }], ram: { totalGiB: 110 } };
  const doctor = new LaunchDoctor({ store, serverManager, engineHub, getHardware: async () => defaultHw, startService: async () => {} });
  return { doctor, store, serverManager, instances };
}

test('removeFlagsFromExtra consumes negative numeric values and ncmoe alias', () => {
  assert.equal(removeFlagsFromExtra('--bad -1 --keep 2', ['--bad']), '--keep 2');
  assert.equal(removeFlagsFromExtra('-ncmoe 12 --foo', ['--n-cpu-moe']), '--foo');
});

test('runtime library and spawn ENOENT errors never switch model files', () => {
  const so = detectLogIssues({ engineId: 'llamacpp', logText: './llama-server: error while loading shared libraries: libllama.so: cannot open shared object file: No such file or directory', launch: {} });
  assert.ok(so.some(i => i.id === 'runtime-lib-missing'));
  assert.ok(!so.some(i => i.id === 'model-file-log' || i.fix && i.fix.type === 'switch-model'));

  const spawnErr = detectLogIssues({ engineId: 'basalt', logText: 'Error: spawn /opt/basalt ENOENT', launch: {} });
  assert.ok(!spawnErr.some(i => i.id === 'model-file-log' || i.fix && i.fix.type === 'switch-model'));

  const c12 = detectLogIssues({ engineId: 'llamacpp', logText: 'error while loading shared libraries: libcublas.so.12: cannot open shared object file', launch: {} });
  assert.ok(!c12.some(i => i.fix && i.fix.type === 'fetch-cublas'), 'llama.cpp must not fetch cuBLAS into Basalt folder');
});

test('unknown flag matching is exact-token, captures multiple flags, handles -fa and --mmproj without full reset', () => {
  const sub = detectLogIssues({ engineId: 'llamacpp', logText: 'llama-server: unknown argument: --n', launch: { extraArgs: '--n-cpu-moe 10' } });
  assert.ok(!sub.some(i => i.id === 'unknown-flag-extra'), '--n must not substring-match --n-cpu-moe');

  const multi = detectLogIssues({ engineId: 'seppia', logText: 'seppia: error: unrecognized arguments: --bad1 1 --bad2 2', launch: { extraArgs: '--bad1 1 --bad2 2' } });
  const mItem = multi.find(i => i.id === 'unknown-flag-extra');
  assert.ok(mItem && mItem.fix.flags.includes('--bad1') && mItem.fix.flags.includes('--bad2'));

  const fa = detectLogIssues({ engineId: 'llamacpp', logText: 'error: unknown argument: -fa', launch: { flashAttn: 'on', extraArgs: '--n-cpu-moe 10' } });
  const faItem = fa.find(i => i.id === 'unknown-flag-builtin');
  assert.deepEqual(faItem.fix.patch, { flashAttn: 'omit' });

  const mm = detectLogIssues({ engineId: 'llamacpp', logText: 'error: unknown argument: --mmproj', launch: { mmprojPath: '/tmp/mm.gguf', extraArgs: '--n-cpu-moe 10' } });
  const mmItem = mm.find(i => i.id === 'unknown-flag-mmproj');
  assert.ok(mmItem && mmItem.fix.type === 'launch-patch');
});

test('basalt non-import Traceback is not misclassified as broken venv; real ImportError is', () => {
  const codeErr = detectLogIssues({ engineId: 'basalt', logText: 'Traceback (most recent call last):\n  File "x.py", line 1\nValueError: bad config value', launch: {} });
  assert.ok(!codeErr.some(i => i.id === 'python-env-log'));
  const importErr = detectLogIssues({ engineId: 'basalt', logText: 'ImportError: cannot import name foo from bar', launch: {} });
  assert.ok(importErr.some(i => i.id === 'python-env-log'));
});

test('healthy running instance is not flagged with stale log OOM errors', async () => {
  const dir = tmpDir('healthy');
  const mPath = path.join(dir, 'm.gguf');
  fs.writeFileSync(mPath, 'x');
  const h = makeHarness({ engineId: 'llamacpp', models: [{ id: 'm1', name: 'm', path: mPath, format: 'gguf' }], logs: 'warmup retry: CUDA error: out of memory (recovered)', instState: 'running' });
  const d = await h.doctor.diagnose({ engineId: 'llamacpp', modelId: 'm1' });
  assert.ok(!d.issues.some(i => i.id === 'oom'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('seppia device field and nonexistent gpuIds are pre-checked', async () => {
  const dir = tmpDir('gpusel');
  const mPath = path.join(dir, 'q.gguf');
  fs.writeFileSync(mPath, 'x'.repeat(1024));
  const model = { id: 'm1', name: 'Qwen4', path: mPath, format: 'gguf', family: 'qwen4' };
  const h1 = makeHarness({ engineId: 'seppia', launch: { gpu: '0', device: '1', gpuIds: '' }, models: [model] });
  const d1 = await h1.doctor.diagnose({ engineId: 'seppia', modelId: 'm1' });
  assert.ok(d1.issues.some(i => i.id === 'gpu-arch-mismatch'), 'seppia device=1 (sm_75) should flag arch mismatch');

  const h2 = makeHarness({ engineId: 'llamacpp', launch: { gpuIds: '5' }, models: [model] });
  const d2 = await h2.doctor.diagnose({ engineId: 'llamacpp', modelId: 'm1' });
  const gi = d2.issues.find(i => i.id === 'gpu-index-invalid');
  assert.ok(gi && gi.fix.type === 'launch-patch');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mmproj missing precheck proposes model sidecar fallback; autoRepair issueIds:[] with overrides has zero side effects', async () => {
  const dir = tmpDir('mmproj');
  const mPath = path.join(dir, 'm.gguf');
  const mmPath = path.join(dir, 'mmproj-BF16.gguf');
  fs.writeFileSync(mPath, 'x'.repeat(1024));
  fs.writeFileSync(mmPath, 'x'.repeat(1024));
  const model = { id: 'm1', name: 'Muse', path: mPath, format: 'gguf', family: 'muse' };
  const h = makeHarness({ engineId: 'llamacpp', launch: { mmprojPath: '/bad/mmproj.gguf' }, models: [model] });
  const d = await h.doctor.diagnose({ engineId: 'llamacpp', modelId: 'm1' });
  const mmIssue = d.issues.find(i => i.id === 'mmproj-missing');
  assert.ok(mmIssue && mmIssue.fix.patch.mmprojPath === mmPath);

  const r = await h.doctor.autoRepair({ engineId: 'llamacpp', modelId: 'm1', issueIds: [], launchOverrides: { ctx: '4096' } });
  assert.equal(r.ok, true);
  assert.equal(h.store.calls.updateEngineLaunch.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('generic restore-launch / memory-relief-plus-clean preserve MoE flags and Seppia vramBudget', async () => {
  const h = makeHarness({ engineId: 'llamacpp', launch: { extraArgs: '--temp 0.6 --n-cpu-moe 10 --load-mode none' } });
  const ctx = { engineId: 'llamacpp', launch: h.store.get().engineLaunch.llamacpp, launchPatch: {}, modelId: '' };
  await h.doctor.applyFix({ fix: { type: 'restore-launch' } }, ctx);
  assert.ok(ctx.launchPatch.extraArgs.includes('--n-cpu-moe 10'));
  assert.ok(ctx.launchPatch.extraArgs.includes('--load-mode none'));
  assert.ok(!ctx.launchPatch.extraArgs.includes('--temp'));

  const ctx2 = { engineId: 'llamacpp', launch: h.store.get().engineLaunch.llamacpp, launchPatch: {}, modelId: '' };
  await h.doctor.applyFix({ fix: { type: 'memory-relief-plus-clean' } }, ctx2);
  assert.ok(ctx2.launchPatch.extraArgs.includes('--n-cpu-moe 10'));

  const hs = makeHarness({ engineId: 'seppia', launch: { vramBudget: '12gb' } });
  const cs = { engineId: 'seppia', launch: hs.store.get().launch, launchPatch: {}, modelId: '' };
  await hs.doctor.applyFix({ fix: { type: 'restore-launch' } }, cs);
  assert.equal(cs.launchPatch.vramBudget, '12gb');
});

test('seppia teardown-crash does clean retry then memory-relief (preserving vramBudget) on second failure', async () => {
  const dir = tmpDir('teardown');
  const mPath = path.join(dir, 'q.gguf');
  fs.writeFileSync(mPath, 'x'.repeat(1024));
  const model = { id: 'm1', name: 'Qwen4', path: mPath, format: 'gguf', family: 'qwen4' };
  const h = makeHarness({ engineId: 'seppia', launch: { ctx: '32768', vramBudget: '12gb' }, models: [model], instState: 'error', logs: 'memory teardown failed: cudaErrorIllegalAddress' });
  h.doctor.diagnose = async () => {
    const inst = h.serverManager.instances.get('seppia');
    const state = inst ? inst.state : 'error';
    const issues = state === 'error' ? detectLogIssues({ engineId: 'seppia', logText: h.serverManager.getFullLogText('seppia'), launch: h.store.get().launch }) : [];
    return { ok: true, engineId: 'seppia', state, issues, lastError: '' };
  };
  h.doctor.waitOutcome = async () => ({ status: 'failed', message: 'failed again' });
  let starts = 0;
  h.doctor.serverManager.start = async () => { starts++; };
  h.doctor.startService = async () => { starts++; h.serverManager.instances.set('seppia', { state: 'error', ready: false, lastError: '' }); h.serverManager.getFullLogText = () => 'memory teardown failed: cudaErrorIllegalAddress'; };
  await h.doctor.autoRepair({ engineId: 'seppia', modelId: 'm1', autoRetry: true, verifyWindowMs: 1000 });
  assert.equal(starts, 2, 'should attempt clean retry and memory-relief restart');
  assert.equal(h.store.get().launch.vramBudget, '12gb');
  assert.equal(h.store.get().launch.ctx, '16384');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('multimodal sidecar enrichment and adapters pass correct vision flags with warnings on bad mmproj', () => {
  const dir = tmpDir('vision');
  const mPath = path.join(dir, 'm.gguf');
  const mmPath = path.join(dir, 'mmproj-F16.gguf');
  fs.writeFileSync(mPath, 'x'); fs.writeFileSync(mmPath, 'x');
  const model = { path: mPath, name: 'm', format: 'gguf', visionPath: mmPath };
  const l1 = enrichLaunchWithSidecars('llamacpp', {}, model);
  assert.equal(l1.mmprojPath, mmPath);
  const l2 = enrichLaunchWithSidecars('seppia', {}, model);
  assert.equal(l2.visionPathOverride, mmPath);

  const b1 = llamacpp.buildCommand({ exePath: process.execPath, model: { path: mPath, name: 'm' }, launch: { mmprojPath: mmPath, vision: 'auto', mmprojOffload: false } });
  assert.ok(b1.args.includes('--mmproj') && b1.args.includes('--no-mmproj-offload'));
  const b2 = llamacpp.buildCommand({ exePath: process.execPath, model: { path: mPath, name: 'm' }, launch: { mmprojPath: '/missing/mm.gguf', vision: 'auto' } });
  assert.ok(!b2.args.includes('--mmproj') && b2.warnings.some(w => w.includes('mmproj')));

  const sp = buildServeCommand({ exePath: process.execPath, model, launch: l2 });
  assert.ok(sp.args.includes('--vision-path'));

  const bb = basalt.buildCommand({ exePath: process.execPath, model: { path: path.join(dir, 'm.basalt'), format: 'basalt', name: 'b' }, launch: { vision: 'dynamic' }, allowMissing: true, runtimeDir: dir });
  assert.ok(bb.args.includes('--vision') && bb.args.includes('dynamic'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dense recommendation cleans -ncmoe + load-mode none; relief normalizes short alias -ncmoe', () => {
  const hw = { gpus: [{ index: 0, name: '3080Ti', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15500 }], ram: { totalGiB: 110 } };
  const dense = computeHardwareRecommendation({ engineId: 'llamacpp', hw, model: { family: 'muse', name: 'Muse', sizeGiB: 11.7 }, launch: { extraArgs: '-ncmoe 12 --load-mode none --temp 0.7' } });
  assert.ok(!dense.patch.extraArgs.includes('ncmoe') && !dense.patch.extraArgs.includes('--load-mode'));
  assert.ok(dense.patch.extraArgs.includes('--temp 0.7'));

  const relief = computeMemoryReliefPatch('llamacpp', { ctx: '16384', extraArgs: '-ncmoe 10 --load-mode none' }, hw, [0], { family: 'qwen4', name: 'Qwen4' });
  assert.equal((relief.extraArgs.match(/--n-cpu-moe/g) || []).length, 1);
  assert.ok(!relief.extraArgs.includes('-ncmoe'));
  assert.ok(relief.extraArgs.includes('--load-mode none'));
});

test('llamacpp flashAttn off with quantized KV is flagged pre-launch and from logs', async () => {
  const logIssues = detectLogIssues({ engineId: 'llamacpp', logText: 'E llama_init_from_model: quantized V cache requires flash_attn to be enabled', launch: {} });
  const li = logIssues.find(i => i.id === 'fa-kv-log');
  assert.ok(li && li.fix.patch.flashAttn === 'on');
  assert.ok(!detectLogIssues({ engineId: 'basalt', logText: 'quantized V cache requires flash_attn', launch: {} }).some(i => i.id === 'fa-kv-log'));

  const h = makeHarness({ engineId: 'llamacpp', launch: { flashAttn: 'off', kvK: 'q4_0', kvV: 'q4_0' } });
  const d = await h.doctor.diagnose({ engineId: 'llamacpp' });
  const pi = d.issues.find(i => i.id === 'fa-kv-quant-conflict');
  assert.ok(pi && pi.fix.patch.flashAttn === 'on');

  const okH = makeHarness({ engineId: 'llamacpp', launch: { flashAttn: 'off', kvK: 'f16', kvV: 'f16' } });
  const okD = await okH.doctor.diagnose({ engineId: 'llamacpp' });
  assert.ok(!okD.issues.some(i => i.id === 'fa-kv-quant-conflict'));
});

test('basalt model rejecting cpu/gpu-id vision mode auto-fixes to dynamic', () => {
  const txt = "[server] error: model 'M': file.basalt: this model's images are encoded in the engine: --vision dynamic, not cpu";
  const issues = detectLogIssues({ engineId: 'basalt', logText: txt, launch: { vision: 'cpu' } });
  const it = issues.find(i => i.id === 'basalt-vision-mode');
  assert.ok(it && it.fix.patch.vision === 'dynamic');
});
