'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseContextTokens, inspectShardSet, modelIntegrityError, compatibleWithEngine } = require('../src/backend/modelIntegrity');
const { buildServeCommand } = require('../src/backend/launchBuilder');
const { computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');
const { matchStrataFamily, extractQuantSize } = require('../src/backend/strataEngines');
const { detectLogIssues, LaunchDoctor } = require('../src/backend/launchDoctor');
const { getAdapter } = require('../src/backend/engines/registry');
const { ServerManager } = require('../src/backend/serverManager');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeStore(initial) {
  let cfg = JSON.parse(JSON.stringify(initial));
  return {
    dataDir: makeTmpDir('udmax-store-'),
    get: () => cfg,
    update(patch) { cfg = Object.assign({}, cfg, patch); return cfg; },
    updateEngineLaunch(id, patch) {
      cfg.engineLaunch = cfg.engineLaunch || {};
      if (id === 'seppia') {
        cfg.launch = Object.assign({}, cfg.launch || {}, patch);
      } else {
        cfg.engineLaunch[id] = Object.assign({}, cfg.engineLaunch[id] || {}, patch);
      }
      return id === 'seppia' ? cfg.launch : cfg.engineLaunch[id];
    }
  };
}

const fakeHw = {
  gpus: [
    { index: 0, name: 'RTX 3080 Ti', computeCap: 8.6, smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 },
    { index: 1, name: 'RTX 2080 Super', computeCap: 7.5, smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7800 }
  ]
};

test('parseContextTokens supports k/m suffixes and rejects non-numeric strings', () => {
  assert.equal(parseContextTokens('128k'), 131072);
  assert.equal(parseContextTokens('256K'), 262144);
  assert.equal(parseContextTokens('1m'), 1048576);
  assert.equal(parseContextTokens('8192'), 8192);
  assert.ok(Number.isNaN(parseContextTokens('auto')));
  assert.ok(Number.isNaN(parseContextTokens('abc')));
});

test('inspectShardSet detects truncated non-final shards and missing shards via sparse files', () => {
  const dir = makeTmpDir('shards-');
  const s1 = path.join(dir, 'Model-00001-of-00002.gguf');
  const s2 = path.join(dir, 'Model-00002-of-00002.gguf');
  fs.writeFileSync(s1, '');
  fs.writeFileSync(s2, '');
  fs.truncateSync(s1, 74 * 1024 * 1024);
  fs.truncateSync(s2, 118 * 1024 * 1024);
  const model = { path: s1, format: 'gguf' };
  const bad = inspectShardSet(model);
  assert.equal(bad.missingFiles.length, 0);
  assert.equal(bad.anomalousFiles.length, 1);
  assert.ok(modelIntegrityError(model, 'llamacpp').includes('未下载完整'));

  fs.truncateSync(s1, 120 * 1024 * 1024);
  const ok = inspectShardSet(model);
  assert.equal(ok.anomalousFiles.length, 0);
  assert.equal(modelIntegrityError(model, 'llamacpp'), '');

  fs.unlinkSync(s1);
  assert.equal(inspectShardSet(model).missingFiles.length, 1);
  assert.ok(modelIntegrityError(model, 'llamacpp').includes('缺少 1 个分片'));
  assert.equal(compatibleWithEngine({ compatibleEngines: ['basalt'] }, 'llamacpp'), false);
});

test('Seppia buildServeCommand converts 128k context into integer tokens', () => {
  const model = { path: 'D:\\models\\qwen.gguf', format: 'gguf', family: 'qwen4', name: 'qwen' };
  const launch = {
    port: 18001, host: '127.0.0.1', ctx: '128k', kvQuant: 'int8', vramBudget: 'auto', embedHost: 'on',
    drafter: 'none', gpuIds: '0', device: '0', extraArgs: ''
  };
  const built = buildServeCommand({ exePath: process.execPath, model, launch, hw: fakeHw, allowMissing: true });
  const idx = built.args.indexOf('--ctx');
  assert.ok(idx >= 0, 'must pass --ctx');
  assert.equal(built.args[idx + 1], '131072');
});

test('Strata Compact tier and Inkling KV are mapped to engine-valid values', () => {
  assert.equal(extractQuantSize('Qwen4-35B-A3B-Compact-abliterated.strata'), 'Compact');
  assert.equal(extractQuantSize('model-balancer-Ultra-1.gguf'), 'Ultra');
  const m = matchStrataFamily({ path: 'D:\\m\\Qwen4-35B-A3B-Compact-abliterated.strata', name: 'Qwen4-35B-A3B-Compact' });
  assert.equal(m.family, 'qwen4-35b-a3b');
  assert.equal(m.modelSize, 'Compact');

  const strataAdapter = getAdapter('strata');
  const built = strataAdapter.buildCommand({
    exePath: process.execPath,
    model: { path: 'D:\\m\\Inkling-2-Mini-IQ4_XS.gguf', name: 'Inkling-2-Mini', format: 'gguf' },
    launch: { port: 18002, kv: 'int8', context: '128k', strataFamily: 'inkling-2-mini', modelSize: 'auto' },
    hw: fakeHw,
    allowMissing: true
  });
  const ki = built.args.indexOf('--kv');
  assert.equal(built.args[ki + 1], 'fp8');
  assert.ok(built.warnings.some(w => w.includes('Inkling')));
});

test('computeMemoryReliefPatch handles 128k string ctx and reduces gpuLayers below 24', () => {
  const p1 = computeMemoryReliefPatch('llamacpp', { ctx: '128k', gpuLayers: '99' }, fakeHw, [0], null);
  assert.equal(p1.ctx, '65536');
  assert.equal(p1.gpuLayers, '21');
  const p2 = computeMemoryReliefPatch('llamacpp', { ctx: '8192', gpuLayers: '12' }, fakeHw, [0], null);
  assert.equal(p2.gpuLayers, '6');
  const pMuse = computeMemoryReliefPatch('basalt', { maxContext: 32768, kv: 'k8v4' }, fakeHw, [0], { family: 'muse', name: 'Muse-Glimmer' });
  assert.equal(pMuse.kv, 'nvfp4');
});

test('detectLogIssues matches Basalt --kv k8v4 invalid value with targeted launch-patch', () => {
  const adapter = getAdapter('basalt');
  const logText = '[server] error: no model passed its checks: muse: --kv k8v4: invalid value; accepted: fp16 (default), fp8, int8, nvfp4, zha';
  const issues = detectLogIssues({
    engineId: 'basalt', logText,
    launch: { kv: 'k8v4', maxContext: 32768 },
    adapter,
    findAltModel: () => null
  });
  const kvIssue = issues.find(i => i.id === 'invalid-value-kv');
  assert.ok(kvIssue, 'must produce invalid-value-kv issue');
  assert.equal(kvIssue.fix.type, 'launch-patch');
  assert.ok(['nvfp4', 'int8', 'fp8', 'fp16', 'zha'].includes(kvIssue.fix.patch.kv));
  assert.ok(!kvIssue.fix.patch.maxContext, 'must not touch maxContext');
  assert.ok(!issues.some(i => i.id === 'generic-crash'), 'must not fall back to generic-crash memory relief');
});

test('detectLogIssues recognizes llama.cpp "invalid argument:" and Seppia argparse plural "unrecognized arguments:"', () => {
  const adapter = getAdapter('llamacpp');
  const i1 = detectLogIssues({
    engineId: 'llamacpp', logText: 'llama-server: error: invalid argument: --definitely-bad-flag',
    launch: { extraArgs: '--definitely-bad-flag 42 --keep-me 7' }, adapter, findAltModel: () => null
  });
  const f1 = i1.find(x => x.id === 'unknown-flag-extra');
  assert.ok(f1, 'llama.cpp invalid argument should map to unknown-flag-extra');
  assert.equal(f1.fix.type, 'clean-extra-args');
  assert.deepEqual(f1.fix.flags, ['--definitely-bad-flag']);

  const sepAdapter = getAdapter('seppia');
  const i2 = detectLogIssues({
    engineId: 'seppia', logText: 'usage: seppia serve [-h]\nseppia: error: unrecognized arguments: --definitely-bogus-flag',
    launch: { extraArgs: '--definitely-bogus-flag 123 --quant kv=int8' }, adapter: sepAdapter, findAltModel: () => null
  });
  const f2 = i2.find(x => x.id === 'unknown-flag-extra');
  assert.ok(f2, 'Seppia plural unrecognized arguments should map to unknown-flag-extra');
  assert.deepEqual(f2.fix.flags, ['--definitely-bogus-flag']);
  assert.equal(removeFlagsForTest(f2.fix.flags, '--definitely-bogus-flag 123 --quant kv=int8'), '--quant kv=int8');
});

function removeFlagsForTest(flags, extra) {
  const { tokenizeExtraArgs } = require('../src/backend/launchBuilder');
  const toks = tokenizeExtraArgs(extra);
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    if (flags.includes(toks[i])) { if (toks[i + 1] && !toks[i + 1].startsWith('-')) i++; continue; }
    out.push(toks[i]);
  }
  return out.join(' ');
}

function makeBasaltDoctorHarness({ initialLaunch, model }) {
  const store = makeFakeStore({
    activeEngineId: 'basalt',
    activeModelId: model.id,
    models: [model],
    engineLaunch: { basalt: Object.assign({ host: '127.0.0.1', port: 19876, gpuIds: '0', gpu: '0', device: '0' }, initialLaunch) },
    launch: {},
    engines: {}
  });
  let currentLogs = ['—— 重新启动尝试 ——'];
  const instRef = { cur: null };
  const serverManager = {
    instances: new Map(),
    getStatus(id) { const i = this.instances.get(id); return i ? { state: i.state, ready: i.ready, lastError: i.lastError } : { state: 'stopped', ready: false, lastError: '' }; },
    getFullLogText() { return currentLogs.join('\n'); },
    resolveModelFor(cfg, id, mid) { return cfg.models.find(m => m.id === mid) || cfg.models[0]; },
    stop: async (id) => { const i = serverManager.instances.get(id); if (i) { i.state = 'stopped'; i.ready = false; } return { ok: true }; },
    start: async () => { throw new Error('direct start should not be called when startService is provided'); }
  };
  const rootDir = makeTmpDir('basalt-root-');
  const fakeExe = path.join(rootDir, 'bin', 'basalt.exe');
  fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
  fs.writeFileSync(fakeExe, 'exe');
  fs.writeFileSync(path.join(rootDir, 'bin', 'cublas64_13.dll'), 'dll');
  const fakePy = path.join(rootDir, '.venv', 'Scripts', 'python.exe');
  fs.mkdirSync(path.dirname(fakePy), { recursive: true });
  fs.writeFileSync(fakePy, 'py');
  const engineHub = { resolveExe: () => fakeExe, findBasaltRoot: () => rootDir, updateConfig: () => {} };
  const startService = async ({ modelId }) => {
    const l = store.get().engineLaunch.basalt;
    currentLogs = ['—— 重新启动尝试 ——'];
    const inst = { engineId: 'basalt', state: 'starting', ready: false, lastError: '' };
    instRef.cur = inst;
    serverManager.instances.set('basalt', inst);
    await new Promise(r => setTimeout(r, 60));
    const validKvs = ['fp16', 'fp8', 'int8', 'nvfp4', 'zha'];
    if (!validKvs.includes(l.kv)) {
      const msg = `[server] error: no model passed its checks: muse: --kv ${l.kv}: invalid value; accepted: fp16 (default), fp8, int8, nvfp4, zha`;
      currentLogs.push(msg);
      inst.state = 'error';
      inst.lastError = msg;
      return;
    }
    if (l._forceOomWithSpec && l.spec !== '0') {
      const msg = `[server] error: --max-context ${l.maxContext} needs 18000 MiB but available 14000 MiB`;
      currentLogs.push(msg);
      inst.state = 'error';
      inst.lastError = msg;
      return;
    }
    inst.ready = true;
    inst.state = 'running';
    store.update({ activeModelId: modelId || model.id });
  };
  const doctor = new LaunchDoctor({
    store, serverManager, engineHub,
    getHardware: async () => fakeHw,
    emit: () => {},
    startService
  });
  return { doctor, store, serverManager, startService };
}

test('autoRepair fixes Basalt illegal kv=k8v4 to a valid KV while preserving context and spec', async () => {
  const modelPath = path.join(makeTmpDir('muse-'), 'glimmer.basalt');
  fs.writeFileSync(modelPath, 'dummy');
  const model = { id: 'm1', name: 'Muse-Glimmer-1.5', family: 'muse', format: 'basalt', path: modelPath, compatibleEngines: ['basalt'] };
  const { doctor, store } = makeBasaltDoctorHarness({
    model,
    initialLaunch: { kv: 'k8v4', maxContext: 32768, spec: '16' }
  });

  const pre = await doctor.diagnose({ engineId: 'basalt', modelId: 'm1' });
  assert.ok(pre.issues.some(i => i.id === 'basalt-kv-model-mismatch'), 'pre-check should flag Muse + k8v4 before launch');

  const res = await doctor.autoRepair({ engineId: 'basalt', modelId: 'm1', autoRetry: true, verifyWindowMs: 12000 });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.ready, true, res.message);
  const after = store.get().engineLaunch.basalt;
  assert.notEqual(after.kv, 'k8v4');
  assert.equal(after.maxContext, 32768, 'context length must not be halved for an invalid KV value');
  assert.equal(after.spec, '16');
});

test('autoRepair separates conflicting context fixes and never stacks them in one round', async () => {
  const modelPath = path.join(makeTmpDir('muse-'), 'glimmer.basalt');
  fs.writeFileSync(modelPath, 'dummy');
  const model = { id: 'm1', name: 'Muse-Glimmer-1.5', family: 'muse', format: 'basalt', path: modelPath, compatibleEngines: ['basalt'] };
  const { doctor, store } = makeBasaltDoctorHarness({
    model,
    initialLaunch: { kv: 'nvfp4', maxContext: 262144, spec: '16' }
  });
  store.get().engineLaunch.basalt._forceOomWithSpec = true;

  const res = await doctor.autoRepair({ engineId: 'basalt', modelId: 'm1', autoRetry: true, verifyWindowMs: 12000 });
  assert.equal(res.ok, true, res.message);
  const after = store.get().engineLaunch.basalt;
  assert.equal(after.spec, '0', 'round 1 should release spec memory');
  assert.equal(after.maxContext, 262144, 'context length should be preserved by spec=0 remedy');

  const byRound = new Map();
  for (const s of res.steps) {
    if (!s.title.includes('显存') || s.title.startsWith('停止') || s.title.startsWith('未捕获')) continue;
    if (!byRound.has(s.round)) byRound.set(s.round, []);
    byRound.get(s.round).push(s.title);
  }
  for (const titles of byRound.values()) {
    assert.ok(titles.length <= 1, 'at most one context/memory strategy per round: ' + titles.join(' | '));
  }
});

test('autoRepair with empty issueIds [] does not touch config or restart service', async () => {
  const modelPath = path.join(makeTmpDir('muse-'), 'glimmer.basalt');
  fs.writeFileSync(modelPath, 'dummy');
  const model = { id: 'm1', name: 'Muse-Glimmer-1.5', family: 'muse', format: 'basalt', path: modelPath, compatibleEngines: ['basalt'] };
  const { doctor, store } = makeBasaltDoctorHarness({
    model,
    initialLaunch: { kv: 'k8v4', maxContext: 32768, spec: '16' }
  });
  const res = await doctor.autoRepair({ engineId: 'basalt', modelId: 'm1', issueIds: [], autoRetry: true });
  assert.equal(res.ok, true);
  assert.equal(res.applied, false);
  assert.equal(store.get().engineLaunch.basalt.kv, 'k8v4');
  assert.equal(doctor.serverManager.instances.size, 0);
});

test('ServerManager.start preflight blocks truncated shard models before spawning processes', async () => {
  const dir = makeTmpDir('preflight-');
  const s1 = path.join(dir, 'Qwen-00001-of-00002.gguf');
  const s2 = path.join(dir, 'Qwen-00002-of-00002.gguf');
  fs.writeFileSync(s1, '');
  fs.writeFileSync(s2, '');
  fs.truncateSync(s1, 50 * 1024 * 1024);
  fs.truncateSync(s2, 120 * 1024 * 1024);
  const store = makeFakeStore({
    activeEngineId: 'llamacpp', activeModelId: 'bad1',
    models: [{ id: 'bad1', name: 'Bad Qwen', format: 'gguf', path: s1 }],
    engineLaunch: { llamacpp: { port: 19877, ctx: '8192', gpuLayers: '99' } },
    engines: { llamacpp: { binaryPath: process.execPath } }
  });
  const sm = new ServerManager(store, null, () => {});
  await assert.rejects(() => sm.start({ engineId: 'llamacpp' }), /未下载完整|分片/);
  const st = sm.getStatus('llamacpp');
  assert.equal(st.state, 'error');
  assert.equal(st.pid, 0);
});

test('Seppia teardown crash is diagnosed as clean-retry error and preserves explicit vramBudget in relief', () => {
  const teardownLog = Array.from({ length: 12 }, (_, i) =>
    i % 2 ? 'memory teardown failed: memory.cpp:293: cudaHostUnregister(pinned_base_): cudaErrorIllegalAddress: an illegal memory access was encountered'
      : 'memory teardown failed: memory.cpp:198: cudaFree(data_): cudaErrorIllegalAddress: an illegal memory access was encountered'
  ).join('\n');
  const issues = detectLogIssues({
    engineId: 'seppia', logText: teardownLog,
    launch: { ctx: '131072', vramBudget: '10gb' }, adapter: getAdapter('seppia'), findAltModel: () => null
  });
  const t = issues.find(i => i.id === 'seppia-teardown-crash');
  assert.ok(t, 'must identify Seppia teardown crash');
  assert.equal(t.severity, 'error');
  assert.equal(t.fix.type, 'retry-only');

  const p = computeMemoryReliefPatch('seppia', { ctx: '131072', vramBudget: '10gb' }, fakeHw, [0], null);
  assert.equal(p.vramBudget, '10gb', 'explicit vramBudget must not be switched to slow auto (1/40 expert layers)');
  assert.equal(p.ctx, '65536');
});

test('autoRepair clean-restarts Seppia teardown crash with unchanged ctx and vramBudget', async () => {
  const modelPath = path.join(makeTmpDir('sep-'), 'qwen4.gguf');
  fs.writeFileSync(modelPath, 'dummy');
  const model = { id: 'ms1', name: 'Qwen4-35B-A3B', family: 'qwen4', format: 'gguf', path: modelPath, compatibleEngines: ['seppia'] };
  const store = makeFakeStore({
    activeEngineId: 'seppia', activeModelId: model.id, models: [model],
    launch: { host: '127.0.0.1', port: 19931, gpuIds: '0', device: '0', ctx: '131072', kvQuant: 'int8', vramBudget: '10gb', embedHost: 'on' },
    engineLaunch: {}, engines: { seppia: { binaryPath: process.execPath } }, engine: { binaryPath: process.execPath, variant: 'auto' }
  });
  const errLine = 'memory teardown failed: memory.cpp:198: cudaFree(data_): cudaErrorIllegalAddress: an illegal memory access was encountered';
  let currentLogs = ['—— 重新启动尝试 ——', errLine];
  const serverManager = {
    instances: new Map([['seppia', { engineId: 'seppia', state: 'error', ready: false, lastError: errLine }]]),
    getStatus(id) { const i = this.instances.get(id); return i ? { state: i.state, ready: i.ready, lastError: i.lastError } : { state: 'stopped', ready: false, lastError: '' }; },
    getFullLogText() { return currentLogs.join('\n'); },
    resolveModelFor(cfg, id, mid) { return cfg.models.find(m => m.id === mid) || cfg.models[0]; },
    stop: async (id) => { const i = serverManager.instances.get(id); if (i) { i.state = 'stopped'; i.ready = false; } return { ok: true }; }
  };
  let starts = 0;
  const startService = async () => {
    starts++;
    currentLogs = ['—— 重新启动尝试 ——'];
    const inst = { engineId: 'seppia', state: 'starting', ready: false, lastError: '' };
    serverManager.instances.set('seppia', inst);
    await new Promise(r => setTimeout(r, 60));
    inst.ready = true;
    inst.state = 'running';
  };
  const doctor = new LaunchDoctor({
    store, serverManager, engineHub: { resolveExe: () => process.execPath },
    getHardware: async () => fakeHw, emit: () => {}, startService
  });
  const pre = await doctor.diagnose({ engineId: 'seppia', modelId: model.id });
  assert.ok(pre.issues.some(i => i.id === 'seppia-teardown-crash'), 'diagnose should surface seppia-teardown-crash');
  assert.ok(!pre.issues.some(i => i.id === 'generic-crash'), 'specific error issue suppresses generic-crash');

  const res = await doctor.autoRepair({ engineId: 'seppia', modelId: model.id, autoRetry: true, verifyWindowMs: 8000 });
  assert.equal(res.ready, true, res.message);
  assert.equal(starts, 1, 'should succeed on the first clean retry without extra restarts');
  const after = store.get().launch;
  assert.equal(after.ctx, '131072', 'context must stay 128K on clean retry');
  assert.equal(after.vramBudget, '10gb', 'explicit vramBudget must stay 10gb on clean retry');
});

test('ServerManager folds memory teardown log spam and summarizes lastError cleanly', () => {
  const store = makeFakeStore({ activeEngineId: 'seppia', models: [] });
  const sm = new ServerManager(store, null, () => {});
  const inst = { engineId: 'seppia', logs: [] };
  sm._appendLog(inst, 'engine: layout_v1 {"stage":"bound"}', 'stdout');
  for (let i = 0; i < 245; i++) {
    sm._appendLog(inst, `memory teardown failed: memory.cpp:198: cudaFree(data_): cudaErrorIllegalAddress: an illegal memory access was encountered`, 'stderr');
  }
  assert.ok(inst.logs.length <= 6, 'teardown storm must be folded into a handful of log entries, got ' + inst.logs.length);
  assert.equal(inst._teardownCount, 245);
  const hint = sm._bestErrorLine(inst);
  assert.ok(hint.includes('cudaErrorIllegalAddress'), 'hint should mention root CUDA illegal address: ' + hint);
  assert.ok(!hint.includes('memory.cpp:198'), 'hint should not be a raw destructor cleanup line: ' + hint);

  // Strata whole-arena cudaHostRegister fallback is recoverable (model loads normally afterwards).
  const arenaLine = 'strata generate: expert arena: locked 2 MiB via working-set minimum + VirtualLock; cudaHostRegister of the whole arena FAILED (out of memory); 48 slices pinned (46 GiB); large pages refused for 50295996416 B';
  const stIssues = detectLogIssues({
    engineId: 'strata', logText: arenaLine,
    launch: { context: '128k' }, adapter: getAdapter('strata'), findAltModel: () => null
  });
  assert.ok(!stIssues.some(i => i.id === 'oom'), 'recoverable arena pin fallback must NOT trigger OOM issue');
  const sm2 = new ServerManager(store, null, () => {});
  const inst2 = { engineId: 'strata', logs: [{ ts: Date.now(), stream: 'stderr', text: arenaLine }] };
  assert.equal(sm2._bestErrorLine(inst2), '', 'recoverable Strata arena line must not be surfaced as error hint');
});

test('Strata .strata native pack always passes its own tier to --model and fixes mismatched modelSize', () => {
  const strataAdapter = getAdapter('strata');
  const model = { path: 'D:\\m\\Qwen4-35B-A3B-Compact-abliterated.strata', name: 'Qwen4-35B-A3B-Compact-abliterated', format: 'strata' };
  const built = strataAdapter.buildCommand({
    exePath: 'C:\\strata\\strata.cmd', model,
    launch: { port: 18604, strataFamily: 'qwen4-35b-a3b', modelSize: 'IQ3_S', context: '16k', kv: 'q4_0' },
    hw: fakeHw, allowMissing: true,
    strataRoute: { family: 'qwen4-35b-a3b', modelSize: 'IQ3_S', quantSize: 'Compact', label: 'Qwen4' }
  });
  const mi = built.args.indexOf('--model');
  assert.ok(mi >= 0, 'must pass --model');
  assert.equal(built.args[mi + 1], 'Compact', '.strata pack must pass Compact instead of catalog GGUF preset UD-IQ4_XS');
  assert.ok(built.warnings.some(w => w.includes('原生 .strata 包')));

  const logIssues = detectLogIssues({
    engineId: 'strata',
    logText: 'strata: The model could not be installed. D:\\x\\Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf is missing. put ... or drop --gguf-dir to download it',
    launch: { modelSize: 'IQ3_S' }, adapter: strataAdapter, findAltModel: () => null
  });
  const rIssue = logIssues.find(i => i.id === 'strata-model-route');
  assert.ok(rIssue, 'Strata exit-6 model install error should map to strata-model-route');
  assert.equal(rIssue.severity, 'error');
  assert.equal(rIssue.fix.type, 'strata-route');
  assert.ok(!logIssues.some(i => i.id === 'generic-crash'), 'must not fall back to generic-crash when specific issue is found');
});

test('Linux platform support: tar/unzip/adapter asset selection branches', () => {
  const origPlat = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { getTarExe } = require('../src/backend/engines/common');
    assert.equal(getTarExe(), 'tar');
    const seppia = require('../src/backend/engines/seppiaAdapter');
    const sRes = seppia.selectAssets([
      { name: 'seppia-windows-x86_64-cu128.zip' },
      { name: 'seppia-ubuntu-x86_64-cu128.tar.gz' }
    ], { variant: 'cu128', hw: {} });
    assert.equal(sRes.ok, true);
    assert.equal(sRes.files[0].name, 'seppia-ubuntu-x86_64-cu128.tar.gz');

    const llama = require('../src/backend/engines/llamacppAdapter');
    const lRes = llama.selectAssets([{ name: 'llama-b13710-bin-ubuntu-x64.zip' }], { variant: 'cpu', tag: 'b13710' });
    assert.equal(lRes.ok, true);
    const lCuda = llama.selectAssets([{ name: 'llama-b13710-bin-ubuntu-x64.zip' }], { variant: 'cuda13', tag: 'b13710' });
    assert.equal(lCuda.ok, false);
    assert.ok(/GGML_CUDA/.test(lCuda.error));

    const strata = require('../src/backend/engines/strataAdapter');
    assert.ok(strata.binaryNames.includes('strata'));
    const stRes = strata.selectAssets([{ name: 'strata-control-0.2.42-linux-x86_64.tar.gz' }], { tag: 'v0.2.42' });
    assert.equal(stRes.ok, true);
  } finally {
    Object.defineProperty(process, 'platform', origPlat);
  }
});
