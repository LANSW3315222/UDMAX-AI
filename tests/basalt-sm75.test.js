'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const basalt = require('../src/backend/engines/basaltAdapter');
const { gpuCompatForEngine, computeHardwareRecommendation } = require('../src/backend/hardwareRecommend');
const { buildContextPlans } = require('../src/backend/contextPresets');
const { LaunchDoctor } = require('../src/backend/launchDoctor');
const { getAdapter } = require('../src/backend/engines/registry');

const GPU_3080 = { index: 0, name: 'NVIDIA GeForce RTX 3080 Ti', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramFreeMiB: 15000 };
const GPU_2080 = { index: 1, name: 'NVIDIA GeForce RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramFreeMiB: 7700 };
const HW_DUAL = { ram: { totalGiB: 110 }, cpu: { threads: 24 }, gpus: [GPU_3080, GPU_2080] };
const HW_2080_ONLY = { ram: { totalGiB: 64 }, cpu: { threads: 16 }, gpus: [Object.assign({}, GPU_2080, { index: 0 })] };
const MODEL = { id: 'b1', name: 'Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS', family: 'qwen4', format: 'basalt', sizeGiB: 27.93, path: '/tmp/qwen4.basalt' };

function tmpdir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `udmax-${tag}-`)); }

test('Basalt local-sm75 variant compatibility and pure-Turing auto recommendation', () => {
  assert.equal(basalt.recommendedVariantForHw(HW_2080_ONLY), 'local-sm75');
  assert.equal(basalt.resolveVariant('auto', HW_2080_ONLY), 'local-sm75');
  // Mixed GPU box with auto keeps Ampere default for the prebuilt channel; local-sm75 is selected explicitly
  assert.equal(basalt.recommendedVariantForHw(HW_DUAL), 'win-x64-ampere');
  assert.equal(basalt.compatibility(HW_2080_ONLY, 'local-sm75').ok, true);
  assert.equal(basalt.compatibility(HW_DUAL, 'local-sm75').ok, true);
  assert.equal(basalt.compatibility(HW_DUAL, 'win-x64-ampere').ok, true); // 3080 Ti matches Ampere
  assert.equal(gpuCompatForEngine('basalt', GPU_2080, 'local-sm75').level, 'ok');
  assert.equal(gpuCompatForEngine('basalt', GPU_2080, 'win-x64-ampere').level, 'bad');
  assert.equal(gpuCompatForEngine('basalt', GPU_2080, 'local-sm75').ok, true);
  assert.equal(gpuCompatForEngine('basalt', GPU_3080, 'local-sm75').level, 'bad');
  assert.equal(basalt.repoForVariant('local-sm75'), null);
});

test('Hardware recommend on explicit 2080S keeps GPU1 and produces measured sm_75 params (int8/spec=4/no reserve override)', () => {
  const adapter = basalt;
  for (const [hw, variant, wantIds] of [[HW_DUAL, 'local-sm75', '1'], [HW_2080_ONLY, 'auto', '0']]) {
    const r = computeHardwareRecommendation({
      engineId: 'basalt', hw, model: MODEL,
      launch: { gpuIds: wantIds, port: 8084 },
      ecfg: { variant }, adapter
    });
    assert.equal(r.ok, true);
    assert.equal(r.gpuIds, wantIds, `variant=${variant} must keep 2080S (GPU ${wantIds})`);
    assert.equal(r.variant, 'local-sm75');
    assert.equal(r.patch.kv, 'int8');
    assert.equal(r.patch.spec, '4');
    assert.equal(r.patch.maxContext, 16384);
    assert.equal(r.patch.vramReserveMib, '', 'sm_75 must use engine default vram-reserve (0)');
    assert.equal(r.patch.residentExperts, false);
  }

  // Prebuilt non-Turing variant explicitly selected still switches away from sm_75 (legacy behavior preserved)
  const legacy = computeHardwareRecommendation({
    engineId: 'basalt', hw: HW_DUAL, model: MODEL,
    launch: { gpuIds: '1' }, ecfg: { variant: 'win-x64' }, adapter
  });
  assert.equal(legacy.gpuIds, '0');
  assert.notEqual(legacy.variant, 'local-sm75');
});

test('launchDoctor with local-sm75 + GPU1 reports no gpu-arch-mismatch and no switch-gpu fix', async () => {
  const dir = tmpdir('doc-basalt-sm75');
  const bundle = path.join(dir, 'bundle');
  const exe = path.join(bundle, 'bin', 'basalt');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'x');
  fs.writeFileSync(path.join(bundle, 'pyproject.toml'), '[project]\nname="basalt"\n');

  const store = {
    get: () => ({
      activeEngineId: 'basalt',
      models: [MODEL],
      engineLaunch: { basalt: { port: 18280, gpuIds: '1', kv: 'int8', spec: '4', maxContext: 16384 } },
      engines: { basalt: { variant: 'local-sm75', binaryPath: exe } }
    }),
    update() {}, updateEngine() {}, updateEngineLaunch() {}
  };
  const engineHub = {
    findBasaltRoot: () => bundle,
    resolveExe: () => exe,
    applyVariantSelection: () => ({ matched: true }),
    updateConfig: () => {},
    deployOnline: async () => ({})
  };
  const serverManager = {
    instances: new Map(), getFullLogText: () => '',
    resolveModelFor: (cfg) => cfg.models[0], stop: async () => {}
  };
  const doctor = new LaunchDoctor({ store, engineHub, serverManager, getHardware: async () => HW_DUAL });
  const d = await doctor.diagnose({ engineId: 'basalt' });
  assert.ok(!d.issues.some(i => i.id === 'gpu-arch-mismatch'), 'must not flag gpu-arch-mismatch on 2080S with local-sm75');
  assert.ok(!d.issues.some(i => i.fix && i.fix.type === 'switch-gpu'), 'must not offer to switch away from 2080S');
});

test('buildCommand emits kv-resident, spec string and --vision dynamic cleanly', () => {
  const dir = tmpdir('basalt-buildcmd');
  const r = basalt.buildCommand({
    exePath: path.join(dir, 'bin', 'basalt'),
    model: { path: MODEL.path, name: 'qwen4', format: 'basalt' },
    launch: { port: 18281, kv: 'int8', maxContext: 262144, spec: '4', gpuIds: '1', vision: 'dynamic', kvResident: 32768 },
    allowMissing: true, runtimeDir: dir
  });
  const cfg = JSON.parse(fs.readFileSync(r.configFile, 'utf8'));
  assert.equal(cfg.models[0].kv, 'int8');
  assert.equal(cfg.models[0]['max-context'], 262144);
  assert.equal(cfg.models[0].spec, '4');
  assert.equal(cfg.models[0]['kv-resident'], 32768);
  assert.equal(cfg.models[0].gpu, 1);
  assert.equal(cfg.models[0]['vram-reserve-mib'], undefined);
  const ai = r.args.indexOf('--vision');
  assert.ok(ai >= 0 && r.args[ai + 1] === 'dynamic');
});

test('context presets on 2080S produce measured int8/spec=4 tiers including 256K kv-resident', () => {
  const r = buildContextPlans({
    engineId: 'basalt', hw: HW_2080_ONLY, model: MODEL,
    launch: { gpuIds: '0' }, ecfg: { variant: 'local-sm75' }, adapter: getAdapter('basalt')
  });
  assert.equal(r.ok, true, r.error || '');
  const t16 = r.options.find(o => o.key === '16k');
  assert.equal(t16.patch.kv, 'int8');
  assert.equal(t16.patch.spec, '4');
  assert.equal(t16.speed.measured, true);
  assert.equal(t16.feasible, true);
  const t256 = r.options.find(o => o.key === '256k');
  assert.equal(t256.patch.kv, 'int8');
  assert.equal(t256.patch.spec, '4');
  assert.equal(t256.patch['kvResident'] ?? t256.patch.kvResident, 32768);
  const t512 = r.options.find(o => o.key === '512k');
  assert.equal(t512.feasible, false, '512K untested on 8GB sm_75 should be marked high risk');
});
