'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildContextPlans, CONTEXT_TIERS } = require('../src/backend/contextPresets');
const { kvOptionsForFamily } = require('../src/backend/modelManager');
const { getAdapter } = require('../src/backend/engines/registry');
const { SeppiaCore } = require('../src/backend/core');

const HW16 = {
  ram: { totalGiB: 112 },
  cpu: { threads: 24 },
  gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86', vramTotalMiB: 16384, vramUsedMiB: 450, vramFreeMiB: 15900 }]
};
const HW8 = {
  ram: { totalGiB: 112 },
  cpu: { threads: 24 },
  gpus: [{ index: 1, name: 'NVIDIA GeForce RTX 2080 Super', computeCap: '7.5', smCode: 'sm_75', vramTotalMiB: 8192, vramUsedMiB: 200, vramFreeMiB: 7900 }]
};
const HW_DUAL = { ram: { totalGiB: 112 }, cpu: { threads: 24 }, gpus: [...HW8.gpus, ...HW16.gpus] };

const Q4_MODEL = { id: 'q4', name: 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002', family: 'qwen4', format: 'gguf', sizeGiB: 29.8, path: '/nonexistent/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf' };
const Q3_MODEL = { id: 'q3', name: 'Qwen4-35B-A3B-UD-IQ3_XXS', family: 'qwen4', format: 'gguf', sizeGiB: 26.8, path: '/nonexistent/Qwen4-35B-A3B-UD-IQ3_XXS.gguf' };
const MUSE_MODEL = { id: 'muse', name: 'Muse-Glimmer-1.5-30B-IQ4_XS', family: 'muse', format: 'gguf', sizeGiB: 14.2, path: '/nonexistent/Muse-Glimmer-IQ4_XS.gguf' };
const BASALT_MODEL = { id: 'bs', name: 'Muse-Glimmer-1.5-30B-STQ', family: 'muse', format: 'basalt', sizeGiB: 13.9, path: '/nonexistent/Muse-STQ.basalt' };

function planFor(engineId, hw, model, opts = {}) {
  const r = buildContextPlans({
    engineId, hw, model,
    launch: opts.launch || {},
    ecfg: opts.ecfg || {},
    adapter: getAdapter(engineId),
    gpuIds: opts.gpuIds,
    customTokens: opts.customTokens
  });
  assert.equal(r.ok, true, r.error || '');
  return r;
}

function getTier(r, key) {
  const o = r.options.find(x => x.key === key);
  assert.ok(o, 'missing tier ' + key);
  return o;
}

test('all four engines return 7 context tiers with patches, speed hints and param explanations', () => {
  for (const eid of ['strata', 'llamacpp', 'seppia', 'basalt']) {
    const model = eid === 'basalt' ? BASALT_MODEL : Q4_MODEL;
    const r = planFor(eid, HW16, model);
    assert.equal(r.options.length, 7);
    assert.deepEqual(r.options.map(o => o.tokens), CONTEXT_TIERS.map(t => t.tokens));
    assert.ok(r.defaultKey && getTier(r, r.defaultKey));
    for (const o of r.options) {
      assert.ok(o.patch && typeof o.patch === 'object');
      assert.ok(o.speed && o.speed.decodeTps > 0, `${eid}/${o.key} decodeTps`);
      assert.equal(typeof o.speed.measured, 'boolean');
      assert.ok(o.speed.basis && o.speed.basis.length > 8, `${eid}/${o.key} basis`);
      assert.ok(o.paramDetails.length >= 5, `${eid}/${o.key} paramDetails`);
      assert.ok(o.paramChips.length >= 3, `${eid}/${o.key} paramChips`);
      assert.ok(['ok', 'warn', 'bad'].includes(o.riskLevel));
      assert.ok(o.badge);
    }
  }
});

test('llama.cpp adapts n-cpu-moe and moe-cache to model quant size and context; dense Muse cleans MoE flags', () => {
  const rQ4 = planFor('llamacpp', HW16, Q4_MODEL);
  const t16 = getTier(rQ4, '16k');
  assert.equal(t16.patch.ctx, '16384');
  assert.equal(t16.patch.kvK, 'q4_0');
  assert.ok(/--n-cpu-moe 25\b/.test(t16.patch.extraArgs), t16.patch.extraArgs);
  assert.ok(/--moe-cache-mib 4096\b/.test(t16.patch.extraArgs), t16.patch.extraArgs);
  assert.ok(/--load-mode none/.test(t16.patch.extraArgs));
  assert.ok(!/--moe-cache-mib/.test(rQ4.options.find(o => o.key === '512k').patch.extraArgs) === false, '512k keeps mc1024');
  assert.ok(/--moe-cache-mib 1024\b/.test(getTier(rQ4, '512k').patch.extraArgs));
  assert.equal(getTier(rQ4, '512k').speed.measured, true);
  assert.ok(getTier(rQ4, '512k').speed.decodeTps >= 56);
  assert.equal(getTier(rQ4, '1m').riskLevel, 'bad');

  // Same engine, smaller quant model -> smaller n-cpu-moe than IQ4_XS
  const rQ3 = planFor('llamacpp', HW16, Q3_MODEL);
  const m3 = Number(t16.patch.extraArgs.match(/--n-cpu-moe (\d+)/)[1]);
  const mQ3 = Number(getTier(rQ3, '16k').patch.extraArgs.match(/--n-cpu-moe (\d+)/)[1]);
  assert.ok(mQ3 < m3, `expected IQ3_XXS ncm ${mQ3} < IQ4_XS ncm ${m3}`);

  // Dense Muse: no n-cpu-moe left over, no stale extraArgs MoE flags
  const rMuse = planFor('llamacpp', HW16, MUSE_MODEL, { launch: { extraArgs: '--n-cpu-moe 14 --moe-cache-mib 1024 --load-mode none -ngl 99' } });
  const m16 = getTier(rMuse, '16k');
  assert.ok(!/--n-cpu-moe/.test(m16.patch.extraArgs), m16.patch.extraArgs);
  assert.ok(!/--moe-cache-mib/.test(m16.patch.extraArgs), m16.patch.extraArgs);
  assert.equal(m16.patch.vision, 'off');
  // Dense KV is large so 1M must be high risk on 16GB
  assert.equal(getTier(rMuse, '1m').riskLevel, 'bad');
});

test('Strata presets never use unsupported nvfp4 KV and scale MTP by context and VRAM tier', () => {
  const r = planFor('strata', HW16, Q4_MODEL);
  for (const o of r.options) assert.notEqual(o.patch.kv, 'nvfp4');
  const s16 = getTier(r, '16k');
  assert.equal(s16.patch.context, '16k');
  assert.equal(s16.patch.kv, 'q4_0');
  assert.equal(s16.patch.mtp, 'on');
  assert.equal(s16.patch.drafting, 'auto');
  assert.ok(s16.speed.measured && s16.speed.decodeTps > 140);
  const s32 = getTier(r, '32k');
  assert.equal(s32.patch.kv, 'int8');
  assert.equal(s32.patch.mtp, 'on');
  assert.ok(s32.peakVramGiB > 15, '32K MTP peak warning reflected');
  assert.equal(getTier(r, '128k').patch.mtp, 'off');
  assert.equal(getTier(r, '128k').patch.kv, 'q4_0');

  const r8 = planFor('strata', HW8, Q4_MODEL);
  assert.equal(r8.defaultKey, '32k');
  const s32_8 = getTier(r8, '32k');
  assert.equal(s32_8.patch.context, '32k');
  assert.equal(s32_8.patch.kv, 'int8');
  assert.equal(s32_8.patch.vramReserveMib, 768);
  assert.equal(s32_8.patch.mtp, 'off');
  assert.equal(getTier(r8, '1m').riskLevel, 'bad');
});

test('GPU selection: Seppia/Basalt avoid sm_75; llama switches to Vulkan on 2080S', () => {
  const sep = planFor('seppia', HW_DUAL, Q4_MODEL, { gpuIds: '1' });
  assert.equal(sep.gpu.index, 0, 'Seppia falls back to sm_86 GPU0');
  assert.ok(sep.gpuSwitchNote.includes('自动改选'));
  const sp16 = getTier(sep, '16k');
  assert.equal(sp16.patch.ctx, '16384', 'Seppia gets integer ctx string');
  assert.equal(sp16.patch.vramBudget, '12gb');
  assert.ok(kvOptionsForFamily('qwen4').includes(sp16.patch.kvQuant));
  const sp128 = getTier(sep, '128k');
  assert.equal(sp128.patch.vramBudget, '10gb');
  assert.equal(sp128.patch.drafter, 'none');
  assert.ok(sp128.speed.measured);

  const ll = planFor('llamacpp', HW_DUAL, Q4_MODEL, { gpuIds: '1', ecfg: { variant: 'cuda13', versions: [{ variant: 'cuda13', binaryPath: __filename }] } });
  assert.equal(ll.options[0].patch.gpuIds, '1');
  for (const o of ll.options) assert.equal(o.patch.variant, 'vulkan');
  assert.equal(getTier(ll, '16k').patch.threads, 20);
  assert.equal(getTier(ll, '512k').riskLevel, 'bad');

  const bs = planFor('basalt', HW_DUAL, BASALT_MODEL, { gpuIds: '1', ecfg: { variant: 'win-x64' } });
  assert.equal(bs.options[0].patch.gpuIds || bs.gpuIds, '0');
  assert.equal(bs.options[0].variant, 'win-x64-ampere');
  assert.equal(getTier(bs, '16k').patch.spec, '4');
  assert.equal(getTier(bs, '256k').patch.spec, '0');
  const b1m = getTier(bs, '1m');
  assert.equal(b1m.patch.kv, 'zha');
  assert.equal(b1m.patch.spec, '0');
});

test('format mismatch warnings and custom context bounds', () => {
  const bsBad = planFor('basalt', HW16, Q4_MODEL);
  assert.ok(bsBad.formatWarning.includes('格式不匹配'));
  const llBad = planFor('llamacpp', HW16, BASALT_MODEL);
  assert.ok(llBad.formatWarning.includes('basalt'));

  for (const [eid, m] of [['strata', Q4_MODEL], ['llamacpp', Q4_MODEL], ['seppia', Q4_MODEL], ['basalt', BASALT_MODEL]]) {
    const r = planFor(eid, HW16, m, { customTokens: 98304 });
    assert.ok(r.customOption);
    assert.equal(r.customOption.tokens, 98304);
    assert.ok(r.customOption.label.includes('96K'));
    if (eid === 'strata') assert.equal(r.customOption.patch.context, '98304');
    if (eid === 'llamacpp') assert.equal(r.customOption.patch.ctx, '98304');
    if (eid === 'seppia') assert.equal(r.customOption.patch.ctx, '98304');
    if (eid === 'basalt') assert.equal(r.customOption.patch.maxContext, 98304);
  }
  // Custom matching 512K reuses exact measured anchor
  const r512 = planFor('llamacpp', HW16, Q4_MODEL, { customTokens: 524288 });
  assert.equal(r512.customOption.speed.decodeTps, getTier(r512, '512k').speed.decodeTps);
  // Invalid custom rejected cleanly
  const badCustom = buildContextPlans({ engineId: 'strata', hw: HW16, model: Q4_MODEL, adapter: getAdapter('strata'), customTokens: 100 });
  assert.equal(badCustom.ok, false);
});

test('core dispatch: contextPlans does not persist config; applyContextPlan persists chosen tier & custom', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-ctx-dispatch-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
  const core = new SeppiaCore({ dataDir: tmp });
  t.after(async () => { try { await core.shutdown(); } catch (_) {} });
  core.getHardwareCached = async () => HW16;
  core.store.update({ models: [Q4_MODEL] });

  const beforeCtx = core.store.get().engineLaunch.strata.context;
  const r1 = await core.dispatch('launch.contextPlans', { engineId: 'strata', customTokens: 49152 });
  assert.equal(r1.ok, true);
  assert.equal(r1.customOption.tokens, 49152);
  assert.equal(core.store.get().engineLaunch.strata.context, beforeCtx, 'contextPlans must not write config');

  const r2 = await core.dispatch('launch.applyContextPlan', { engineId: 'strata', key: '64k' });
  assert.equal(r2.ok, true);
  assert.equal(core.store.get().engineLaunch.strata.context, '64k');
  assert.equal(core.store.get().engineLaunch.strata.kv, 'q4_0');
  assert.equal(r2.selected.label, '64K');

  const r3 = await core.dispatch('launch.applyContextPlan', { engineId: 'llamacpp', key: 'custom', customTokens: 49152 });
  assert.equal(r3.ok, true);
  assert.equal(core.store.get().engineLaunch.llamacpp.ctx, '49152');
  assert.ok(/--moe-cache-mib/.test(core.store.get().engineLaunch.llamacpp.extraArgs));

  await assert.rejects(() => core.dispatch('launch.applyContextPlan', { engineId: 'strata', key: 'not-exist' }));
});
