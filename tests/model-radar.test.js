'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ModelRadar, classifyModelForEngines } = require('../src/backend/modelRadar');
const { ModelManager } = require('../src/backend/modelManager');

function makeFakeStore() {
  const cfg = { models: [] };
  return { get: () => cfg, update: (patch) => { Object.assign(cfg, patch || {}); return cfg; } };
}

const HW_GPUS = [
  { name: 'RTX 3080 Ti Laptop', computeCap: '8.6', smCode: 'sm_86' },
  { name: 'RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75' }
];

test('classifyModelForEngines picks right engine and Strata component status per model format/family', () => {
  const ctx = {
    gpus: HW_GPUS,
    variantByEngine: { basalt: 'win-x64-ampere' },
    strataOverview: {
      genericUsable: true,
      shapes: [
        { shape: 'q4_lite', usable: true, installedCount: 1, versions: [] },
        { shape: 'glimmer', usable: true, installedCount: 1, versions: [] }
      ]
    }
  };
  const muse = classifyModelForEngines({ name: 'Muse-Glimmer-30B-UD-IQ3_XXS', path: 'D:\\m\\Muse-Glimmer-30B-UD-IQ3_XXS.gguf', format: 'gguf', family: 'muse', missingShards: [] }, ctx);
  assert.equal(muse.recommendedEngine, 'llamacpp');
  assert.equal(muse.strataMatch.family, 'glimmer');
  assert.equal(muse.strataMatch.installed, true);
  assert.equal(muse.engines.find(e => e.engineId === 'seppia').level, 'warn');

  const q4 = classifyModelForEngines({ name: 'Qwen4-35B-A3B-UD-IQ4_XS', path: 'D:\\m\\Qwen4-35B-A3B-UD-IQ4_XS.gguf', format: 'gguf', family: 'qwen4', missingShards: [] }, ctx);
  assert.equal(q4.recommendedEngine, 'strata');
  assert.equal(q4.strataMatch.family, 'qwen4-35b-a3b');
  assert.equal(q4.strataMatch.installed, true);

  const llama = classifyModelForEngines({ name: 'Llama-3.1-8B-Q4_K_M', path: 'D:\\m\\Llama-3.1-8B-Q4_K_M.gguf', format: 'gguf', family: 'generic', missingShards: [] }, ctx);
  assert.equal(llama.recommendedEngine, 'llamacpp');

  const bas = classifyModelForEngines({ name: 'foo', path: 'D:\\m\\foo.basalt', format: 'basalt', family: 'generic', missingShards: [] }, { gpus: [{ computeCap: '7.5', smCode: 'sm_75' }], variantByEngine: { basalt: 'win-x64-ampere' } });
  assert.equal(bas.recommendedEngine, 'basalt');
  assert.equal(bas.engines[0].level, 'bad');

  const nat = classifyModelForEngines({ name: 'bar', path: 'D:\\m\\bar.strata', format: 'strata', family: 'generic', missingShards: [] }, ctx);
  assert.equal(nat.recommendedEngine, 'strata');
});

test('ModelRadar async walker groups shards, includes .seppia hidden dirs, skips sidecars/system dirs, and adds to library', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-radar-test-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} });

  const write = (rel) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(1024, 1));
    return full;
  };
  write('main/Model-Q4_K_M-00001-of-00002.gguf');
  write('main/Model-Q4_K_M-00002-of-00002.gguf');
  write('main/mmproj-F16.gguf');
  write('main/model-mtp.gguf');
  write('.seppia/models/Qwen4-35B-A3B-UD-IQ4_XS.gguf');
  write('node_modules/skip/Skip-Q4_K_M.gguf');
  write('packs/real.strata');
  write('packs/foo-mtp.strata');
  write('packs/base.basalt');
  write('packs/vision-x.gguf');
  write('st-model/config.json');
  write('st-model/model-00001-of-00002.safetensors');
  write('st-model/model-00002-of-00002.safetensors');
  const incompleteShard2 = write('incomplete/X-Q4-00002-of-00002.gguf');

  const store = makeFakeStore();
  const mm = new ModelManager(store, () => {});
  const events = [];
  const radar = new ModelRadar({
    modelManager: mm, store, emit: (ch, p) => events.push({ ch, p }),
    getHardware: async () => ({ gpus: HW_GPUS }),
    getStrataOverview: async () => ({ genericUsable: true, shapes: [{ shape: 'q4_lite', usable: true, installedCount: 1, versions: [] }] })
  });

  const started = await radar.startScan({ path: root });
  assert.ok(started.scanId);
  for (let i = 0; i < 100 && radar.getStatus().status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 30));
  }
  const st = radar.getStatus();
  assert.equal(st.status, 'done');

  const ggufMain = st.items.filter(i => i.format === 'gguf' && i.path.includes('Model-Q4_K_M-00001'));
  assert.equal(ggufMain.length, 1, 'multi-shard GGUF must be grouped into one item');
  assert.equal(ggufMain[0].missingCount, 0);
  assert.equal(ggufMain[0].hasVision, true);

  assert.ok(st.items.some(i => i.path.includes('.seppia') && i.strataMatch && i.strataMatch.family === 'qwen4-35b-a3b'), '.seppia dot-directory model must be found');
  assert.ok(!st.items.some(i => i.path.includes('node_modules')), 'node_modules must be skipped');
  assert.ok(!st.items.some(i => path.basename(i.path).toLowerCase() === 'foo-mtp.strata'), 'sidecar .strata must be skipped');
  assert.ok(!st.items.some(i => path.basename(i.path).toLowerCase().startsWith('mmproj')), 'mmproj sidecar must not be listed');
  assert.equal(st.items.filter(i => i.format === 'basalt').length, 1);
  assert.equal(st.items.filter(i => i.format === 'safetensors').length, 1, 'safetensors shards grouped by directory');

  const incomplete = st.items.find(i => i.missingCount === 1);
  assert.ok(incomplete, 'non-first orphan shard detected with missing shard warning');
  assert.equal(incomplete.path.toLowerCase(), incompleteShard2.replace(/-00002-/, '-00001-').toLowerCase());

  const targetPaths = st.items.slice(0, 3).map(i => i.path);
  const addRes = radar.addModels(targetPaths);
  assert.equal(addRes.addedCount, 3);
  assert.equal(addRes.errors.length, 0);
  const st2 = radar.getStatus();
  assert.ok(targetPaths.every(p => st2.items.find(i => i.path === p).alreadyInLibrary), 'added items marked alreadyInLibrary');

  assert.ok(events.some(e => e.ch === 'radar-complete'));
});
