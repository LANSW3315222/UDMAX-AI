'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseGpuIds } = require('../src/backend/launchBuilder');
const llamacpp = require('../src/backend/engines/llamacppAdapter');
const strata = require('../src/backend/engines/strataAdapter');
const basalt = require('../src/backend/engines/basaltAdapter');
const { buildServeCommand } = require('../src/backend/launchBuilder');
const { ConfigStore } = require('../src/backend/configStore');
const {
  gpuCompatForEngine, computeHardwareRecommendation, computeMemoryReliefPatch
} = require('../src/backend/hardwareRecommend');
const { LaunchDoctor, detectLogIssues, removeFlagsFromExtra } = require('../src/backend/launchDoctor');

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `udmax-${name}-`));
}

const GPUS = [
  { index: 0, name: 'NVIDIA GeForce RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramUsedMiB: 200, vramFreeMiB: 7900 },
  { index: 1, name: 'NVIDIA GeForce RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramUsedMiB: 14200, vramFreeMiB: 2100 }
];

test('parseGpuIds and gpuIds mapping across all four engine adapters', () => {
  assert.deepEqual(parseGpuIds('1, 0,1,9'), [1, 0, 9]);
  assert.deepEqual(parseGpuIds([2, '3']), [2, 3]);
  assert.deepEqual(parseGpuIds(''), []);
  assert.equal(gpuCompatForEngine('seppia', GPUS[0]).level, 'bad');
  assert.equal(gpuCompatForEngine('seppia', GPUS[1]).level, 'ok');
  assert.equal(gpuCompatForEngine('basalt', GPUS[0], 'win-x64-ampere').level, 'bad');

  const tmp = tmpDir('basalt-gpu');
  try {
    const ggufFile = path.join(tmp, 'm.gguf');
    fs.writeFileSync(ggufFile, 'GGUF');
    const s = buildServeCommand({ exePath: process.execPath, model: { path: ggufFile, name: 'm', format: 'gguf' }, launch: { gpuIds: '1,0', device: '0' } });
    const dIdx = s.args.indexOf('--device');
    assert.ok(dIdx >= 0 && s.args[dIdx + 1] === '1', 'seppia --device takes first gpuIds entry');

  const l = llamacpp.buildCommand({ exePath: process.execPath, model: { path: 'D:/m.gguf', format: 'gguf' }, launch: { gpuIds: '1,0', gpuLayers: '99' } });
  assert.equal(l.env.CUDA_VISIBLE_DEVICES, '1,0');
  assert.ok(l.args.includes('-mg'));

  const lCpu = llamacpp.buildCommand({ exePath: process.execPath, model: { path: 'D:/m.gguf', format: 'gguf' }, launch: { gpuIds: '1', gpuLayers: '0' } });
  assert.ok(!lCpu.args.includes('-mg'), 'no -mg override when pure CPU mode');

  const st = strata.buildCommand({ exePath: process.execPath, model: { path: 'D:/m.gguf', format: 'gguf' }, launch: { gpuIds: '1,0' }, allowMissing: true });
  const gIdx = st.args.indexOf('--gpu');
  assert.equal(st.args[gIdx + 1], '1,0');

    const b = basalt.buildCommand({ exePath: process.execPath, model: { path: 'D:/m.basalt', name: 'm', format: 'basalt' }, launch: { gpuIds: '1,0' }, runtimeDir: tmp, allowMissing: true });
    const cfg = JSON.parse(fs.readFileSync(b.configFile, 'utf8'));
    assert.equal(cfg.models[0].gpu, '1,0');
    assert.equal(cfg.models[0]['gpu-mode'], 'split');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeHardwareRecommendation adapts to GPU arch, free VRAM and model size', () => {
  const hw = { gpus: GPUS, ram: { totalGiB: 64 } };
  const recS = computeHardwareRecommendation({ engineId: 'seppia', hw, model: { sizeGiB: 12 }, launch: {}, ecfg: {} });
  assert.equal(recS.ok, true);
  assert.equal(recS.gpuIds, '1', 'seppia skips unsupported sm_75 GPU 0 for sm_86 GPU 1');
  assert.equal(recS.patch.device, '1');
  assert.equal(recS.patch.kvQuant, 'int8');

  const hwAda = { gpus: [{ index: 0, name: 'RTX 4090', computeCap: '8.9', smCode: 'sm_89', vramTotalMiB: 24576, vramFreeMiB: 23000 }], ram: { totalGiB: 64 } };
  assert.equal(computeHardwareRecommendation({ engineId: 'seppia', hw: hwAda, launch: {} }).patch.kvQuant, 'fp8');

  const recB = computeHardwareRecommendation({ engineId: 'basalt', hw, model: { sizeGiB: 10 }, launch: {}, ecfg: { variant: 'win-x64' } });
  assert.equal(recB.gpuIds, '1');
  assert.equal(recB.variant, 'win-x64-ampere', 'switches off Blackwell-only variant for Ampere GPU');
  assert.equal(recB.patch.kv, 'nvfp4');
  assert.equal(recB.patch.residentExperts, false, 'small free VRAM disables resident experts');

  const recL = computeHardwareRecommendation({ engineId: 'llamacpp', hw, model: { sizeGiB: 14 }, launch: {}, ecfg: {} });
  assert.ok(Number(recL.patch.gpuLayers) < 99 && Number(recL.patch.gpuLayers) > 0, 'partial offload when model exceeds free VRAM');
  assert.equal(recL.patch.kvK, 'q4_0');

  const relief = computeMemoryReliefPatch('llamacpp', { ctx: '16384', gpuLayers: '99' }, hw, [1]);
  assert.equal(relief.ctx, '8192');
  assert.equal(relief.kvK, 'q4_0');
});

test('ServerManager captures real child crash into state=error and triggers autoRepair-ready events', async () => {
  const { SeppiaCore } = require('../src/backend/core');
  const dir = tmpDir('real-crash');
  try {
    const cmdPath = path.join(dir, process.platform === 'win32' ? 'fail.cmd' : 'fail.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(cmdPath, '@echo off\r\necho CUDA error: out of memory 1>&2\r\nexit /b 7\r\n');
    } else {
      fs.writeFileSync(cmdPath, '#!/bin/sh\necho "CUDA error: out of memory" >&2\nexit 7\n', { mode: 0o755 });
      fs.chmodSync(cmdPath, 0o755);
    }
    const modelPath = path.join(dir, 'm.gguf');
    fs.writeFileSync(modelPath, 'x'.repeat(2048));
    const core = new SeppiaCore({ dataDir: path.join(dir, 'cfg'), externalOpener: () => {} });
    const events = [];
    core.on('push', msg => events.push(msg));
    core.store.updateEngine('llamacpp', { binaryPath: cmdPath });
    const rec = core.modelManager.addLocal(modelPath);
    core.store.update({ activeModelId: rec.id });
    core.store.updateEngineLaunch('llamacpp', { port: 18995, ctx: '8192' });
    await core.dispatch('server.start', { engineId: 'llamacpp', activeModelId: rec.id });
    let st;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 200));
      st = core.serverManager.getStatus('llamacpp');
      if (st.state === 'error') break;
    }
    assert.equal(st.state, 'error', 'non-zero child exit transitions instance to error state');
    assert.match(st.lastError, /exit code 7/);
    assert.ok(events.some(e => e.channel === 'server-failed' && e.payload.engineId === 'llamacpp'), 'server-failed push event emitted');
    const diag = await core.dispatch('launch.diagnose', { engineId: 'llamacpp' });
    assert.ok(diag.issues.some(i => i.id === 'oom'), 'diagnose finds OOM from real crash logs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectLogIssues and removeFlagsFromExtra match common failures', () => {
  const issues = detectLogIssues({
    engineId: 'llamacpp',
    logText: 'CUDA error: out of memory\nllama_kv_cache_init: failed to allocate buffer\nllama-server: error: unknown argument: --definitely-bad',
    launch: { port: 8080, extraArgs: '--definitely-bad 123 --keep-me' },
    adapter: { modelFormats: ['gguf'] },
    findAltModel: () => null
  });
  const ids = issues.map(i => i.id);
  assert.ok(ids.includes('oom'));
  assert.ok(ids.includes('unknown-flag-extra'));
  const unk = issues.find(i => i.id === 'unknown-flag-extra');
  assert.deepEqual(unk.fix.flags, ['--definitely-bad']);
  assert.equal(removeFlagsFromExtra('--foo bar --keep 1 --baz=2 --foo', ['--foo', '--baz']), '--keep 1');
});

test('LaunchDoctor diagnose + autoRepair closes the loop on OOM and repairs switch-gpu', async () => {
  const dir = tmpDir('doctor');
  try {
    const store = new ConfigStore(dir);
    const exePath = path.join(dir, 'llama-server.exe');
    fs.writeFileSync(exePath, 'MZ');
    const modelPath = path.join(dir, 'm.gguf');
    fs.writeFileSync(modelPath, 'gguf');
    store.update({ models: [{ id: 'm1', name: 'DemoGGUF', format: 'gguf', path: modelPath, sizeGiB: 6 }], activeModelId: 'm1' });
    store.updateEngineLaunch('llamacpp', { port: 18991, ctx: '16384', kvK: 'q8_0', extraArgs: '' });
    store.updateEngine('llamacpp', { binaryPath: exePath });

    const inst = {
      engineId: 'llamacpp', state: 'error', ready: false, lastError: '引擎异常退出 (exit code 1)：CUDA error: out of memory',
      logs: [
        { text: '启动命令: llama-server' },
        { text: '—— 重新启动尝试 ——' },
        { text: 'llama_kv_cache_init: CUDA error: out of memory' },
        { text: 'ggml_backend_cuda_buffer_type_alloc_buffer: failed to allocate buffer' }
      ]
    };
    const sm = {
      instances: new Map([['llamacpp', inst]]),
      getFullLogText: () => inst.logs.map(l => l.text).join('\n'),
      getStatus: () => ({ engineId: 'llamacpp', state: inst.state, ready: inst.ready, lastError: inst.lastError }),
      resolveModelFor: (cfg) => cfg.models[0],
      stop: async () => { inst.state = 'stopped'; inst.ready = false; return { ok: true }; },
      start: async () => {
        inst.state = 'starting'; inst.ready = false;
        setTimeout(() => { inst.ready = true; inst.state = 'running'; }, 60);
        return { ok: true };
      }
    };
    const hub = {
      resolveExe: (cfg, eid) => eid === 'basalt' ? path.join(dir, 'basalt.exe') : exePath,
      findBasaltRoot: (exe) => path.dirname(exe),
      deployOnline: async () => ({ version: 'b-test' }),
      updateConfig: () => ({ ok: true })
    };
    const doc = new LaunchDoctor({ store, serverManager: sm, engineHub: hub, getHardware: async () => ({ gpus: GPUS, ram: { totalGiB: 64 } }), emit: () => {} });

    const diag = await doc.diagnose({ engineId: 'llamacpp' });
    assert.ok(diag.issues.some(i => i.id === 'oom' && i.autoFixable), 'diagnoses OOM from recent logs');
    assert.ok(!diag.issues.some(i => i.id === 'engine-missing'), 'installed binary not flagged missing');

    const r = await doc.autoRepair({ engineId: 'llamacpp', autoRetry: true, verifyWindowMs: 6000 });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.ready, true);
    const nextLaunch = store.get().engineLaunch.llamacpp;
    assert.equal(Number(nextLaunch.ctx), 8192, 'OOM auto-fix halves context');
    assert.equal(nextLaunch.kvK, 'q4_0');

    // switch-gpu pre-check for Basalt Blackwell-only variant on sm_86 GPU, with Blackwell GPU available
    const hwMix = { gpus: [...GPUS, { index: 2, name: 'RTX 5090', computeCap: '12.0', smCode: 'sm_120', vramTotalMiB: 32768, vramFreeMiB: 32000 }], ram: { totalGiB: 64 } };
    const bExe = path.join(dir, 'basalt.exe');
    fs.writeFileSync(bExe, 'MZ');
    store.updateEngine('basalt', { binaryPath: bExe, variant: 'win-x64' });
    store.updateEngineLaunch('basalt', { port: 18992, gpuIds: '1' });
    const docB = new LaunchDoctor({ store, serverManager: sm, engineHub: hub, getHardware: async () => hwMix, emit: () => {} });
    const diagB = await docB.diagnose({ engineId: 'basalt' });
    const gpuIssue = diagB.issues.find(i => i.id === 'gpu-arch-mismatch');
    assert.ok(gpuIssue, 'detects selected GPU incompatible with Blackwell variant');
    assert.equal(gpuIssue.fix.gpuIds, '2', 'recommends Blackwell GPU 2');

    const rb = await docB.autoRepair({ engineId: 'basalt', issueIds: ['gpu-arch-mismatch'], autoRetry: false });
    assert.equal(rb.ok, true);
    assert.equal(String(store.get().engineLaunch.basalt.gpuIds), '2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
