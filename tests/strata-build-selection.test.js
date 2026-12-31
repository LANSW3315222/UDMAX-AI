'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  listCatalogModelSizes, recommendCatalogBuild, resolveStrataRoute, getCachedStrataRoute,
  parseEngineBuilds, setShapeEnginePin, addLocalEngineBuild,
  STRATA_FAMILY_SIZES, STRATA_FAMILY_EXTRA_SIZES
} = require('../src/backend/strataEngines');
const strataAdapter = require('../src/backend/engines/strataAdapter');
const { SeppiaCore } = require('../src/backend/core');

test('listCatalogModelSizes merges official and community builds without duplicates', () => {
  for (const fam of Object.keys(STRATA_FAMILY_SIZES)) {
    const list = listCatalogModelSizes(fam);
    const lower = list.map(x => x.toLowerCase());
    assert.equal(new Set(lower).size, list.length, `${fam} has duplicate sizes`);
    for (const s of STRATA_FAMILY_SIZES[fam]) assert.ok(list.includes(s));
    for (const s of (STRATA_FAMILY_EXTRA_SIZES[fam] || [])) assert.ok(list.includes(s));
  }
  assert.ok(listCatalogModelSizes('glimmer').includes('UD-IQ3_XXS'));
});

test('recommendCatalogBuild respects exact build, official preset, low VRAM and quant proximity', () => {
  const exact = recommendCatalogBuild('qwen4-35b-a3b', 'Balanced');
  assert.deepEqual(exact, { modelSize: 'Balanced', adjusted: false, reason: '' });

  const q4def = recommendCatalogBuild('qwen4-35b-a3b', 'UD-IQ3_S');
  assert.equal(q4def.modelSize, 'UD-IQ4_XS');
  assert.equal(q4def.adjusted, true);
  assert.ok(q4def.reason.includes('UD-IQ3_S'));

  const lowVram = recommendCatalogBuild('qwen4-35b-a3b', 'UD-IQ3_S', { vramGiB: 10 });
  // GGUF must not get native .strata pack tier Compact even on low-VRAM GPUs (measured exit code 6 on 2080S).
  assert.equal(lowVram.modelSize, 'UD-IQ3_XXS');
  assert.ok(lowVram.reason.includes('显存'));
  const lowVramPack = recommendCatalogBuild('qwen4-35b-a3b', 'UD-IQ3_S', { vramGiB: 10, nativePack: true });
  assert.equal(lowVramPack.modelSize, 'Compact');

  const bf16 = recommendCatalogBuild('qwen4-35b-a3b', 'BF16');
  assert.ok(listCatalogModelSizes('qwen4-35b-a3b').includes(bf16.modelSize));
});

test('route uses manual modelSize build when legal, falls back safely and reports sizes on auto', async () => {
  const model = { path: 'D:\\m\\Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf', name: 'Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002', format: 'gguf' };
  const manual = getCachedStrataRoute(model, { modelSize: 'Balanced' });
  assert.equal(manual.family, 'qwen4-35b-a3b');
  assert.equal(manual.modelSize, 'Balanced');
  assert.equal(manual.modelSizeAdjusted, false);
  assert.ok(manual.sizes.includes('Ultra'));

  const badManual = getCachedStrataRoute(model, { modelSize: 'UD-IQ3_S' });
  assert.equal(badManual.modelSizeAdjusted, true);
  assert.ok(badManual.sizes.includes(badManual.modelSize));

  const autoRoute = await resolveStrataRoute({ model, launch: { modelSize: 'auto' }, useScan: false });
  assert.equal(autoRoute.family, 'qwen4-35b-a3b');
  assert.ok(autoRoute.sizes.includes(autoRoute.modelSize));
  assert.equal(autoRoute.quantSize, 'UD-IQ3_S');

  const built = strataAdapter.buildCommand({
    exePath: process.execPath, model, launch: { modelSize: 'Ultra', strataEngineBuild: '0.1.94', strataBackendBuild: 'cuda' },
    strataRoute: manual, allowMissing: true
  });
  assert.equal(built.args[built.args.indexOf('--model') + 1], 'Balanced');
  assert.ok(built.warnings.some(w => w.includes('启动前自动切换') && w.includes('cuda')));
  assert.ok(!built.args.includes('--engine-path'));
});

test('parseEngineBuilds normalizes groups, activeBuilds, backendTag and backends', () => {
  const listJson = {
    components_dir: 'C:\\comp', serving: false,
    families: [
      { family: 'qwen', title: 'Qwen', engines: [
        { version: '0.1.94', folder: '0.1.94-cuda', backend: 'cuda', variant: 'cuda13', active: true, newest: true, fits: true, bytes: 100, can_use: false }
      ] },
      { family: 'shape:glimmer', shape: 'glimmer', engines: [
        { version: '0.1.90', folder: '0.1.90-cuda', backend: 'cuda', variant: 'cuda12', active: false, newest: false, fits: true, bytes: 50, can_use: true }
      ] }
    ]
  };
  const oneJson = {
    components_dir: 'C:\\comp', backend: 'cuda',
    engine: { version: '0.1.94', root: process.platform === 'win32' ? 'C:\\comp\\engine\\0.1.94-cuda' : '/comp/engine/0.1.94-cuda', backend: 'cuda', variant: 'cuda13', exe: 'x.exe' },
    shapes: [{ shape: 'glimmer', engine: { version: '0.1.88', root: process.platform === 'win32' ? 'C:\\comp\\shapes\\glimmer\\engine\\0.1.88-cuda' : '/comp/shapes/glimmer/engine/0.1.88-cuda' } }]
  };
  const backJson = { matrix: [{ backend: 'cuda', here: true }, { backend: 'metal', here: false }] };
  const parsed = parseEngineBuilds(listJson, oneJson, backJson);
  assert.equal(parsed.groups.length, 2);
  assert.equal(parsed.groups[0].group, 'generic');
  assert.equal(parsed.groups[1].shape, 'glimmer');
  assert.equal(parsed.groups[0].engines[0].backendTag, 'cuda-cuda13');
  assert.equal(parsed.activeBuilds.generic.folder, '0.1.94-cuda');
  assert.equal(parsed.activeBuilds.glimmer.folder, '0.1.88-cuda');
  assert.ok(parsed.backends.includes('cuda') && !parsed.backends.includes('metal'));
});

test('setShapeEnginePin writes and clears engine.pinned safely without touching other keys', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-pin-test-'));
  try {
    const sf = path.join(tmp, 'shapes', 'glimmer', '.updates', 'state.json');
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ engine: { active: 'keep-me' }, schema_version: 1 }), 'utf8');
    setShapeEnginePin(tmp, 'glimmer', '0.1.90-cuda');
    const j1 = JSON.parse(fs.readFileSync(sf, 'utf8'));
    assert.equal(j1.engine.pinned, '0.1.90-cuda');
    assert.equal(j1.engine.active, 'keep-me');
    setShapeEnginePin(tmp, 'glimmer', null);
    const j2 = JSON.parse(fs.readFileSync(sf, 'utf8'));
    assert.equal('pinned' in j2.engine, false);
    assert.throws(() => setShapeEnginePin(tmp, 'glimmer', '../escape'), /无效的引擎目录名/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('addLocalEngineBuild validates folder, executable and BUILD.json before spawning', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-addbuild-test-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
  await assert.rejects(() => addLocalEngineBuild('C:\\nope\\strata.cmd', ''), /路径/);
  await assert.rejects(() => addLocalEngineBuild('C:\\nope\\strata.cmd', path.join(tmp, 'missing')), /不存在/);
  await assert.rejects(() => addLocalEngineBuild('C:\\nope\\strata.cmd', tmp), /strata.exe/);
  fs.writeFileSync(path.join(tmp, 'strata.exe'), 'MZ');
  await assert.rejects(() => addLocalEngineBuild('C:\\nope\\strata.cmd', tmp), /BUILD.json/);
});

test('SeppiaCore strata.modelBuilds action and launch preview use consistent route for manual build', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-core-build-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
  const core = new SeppiaCore({ dataDir: tmp });
  t.after(async () => { try { await core.shutdown(); } catch (_) {} });
  const fakeCmd = path.join(tmp, 'strata.cmd');
  fs.writeFileSync(fakeCmd, '@echo off\r\necho {"builds":[]}\r\n');
  core.store.updateEngine('strata', { binaryPath: fakeCmd });

  const mPath = path.join(tmp, 'Qwen4-35B-A3B-UD-IQ3_S.gguf');
  fs.writeFileSync(mPath, Buffer.alloc(2048, 1));
  const added = await core.dispatch('models.addPath', { path: mPath });

  const mb = await core.dispatch('strata.modelBuilds', { family: 'qwen4-35b-a3b', modelId: added.model.id });
  assert.equal(mb.family, 'qwen4-35b-a3b');
  assert.equal(mb.quantSize, 'UD-IQ3_S');
  assert.ok(mb.sizes.length > 20);

  const prev = await core.dispatch('launch.preview', { engineId: 'strata', modelId: added.model.id, launch: { modelSize: 'Balanced', strataFamily: 'auto' } });
  assert.equal(prev.ok, true, prev.error);
  const cmdModel = prev.command.match(/--model\s+"?([^\s"]+)"?/);
  assert.ok(cmdModel, prev.command);
  assert.equal(cmdModel[1], 'Balanced');

  const prevAuto = await core.dispatch('launch.preview', { engineId: 'strata', modelId: added.model.id, launch: { modelSize: 'auto' } });
  const cmdAuto = prevAuto.command.match(/--model\s+"?([^\s"]+)"?/);
  assert.equal(cmdAuto[1], 'UD-IQ4_XS');
});
