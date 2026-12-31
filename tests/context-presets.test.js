'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const strataAdapter = require('../src/backend/engines/strataAdapter');
const llamacppAdapter = require('../src/backend/engines/llamacppAdapter');
const { detectLogIssues } = require('../src/backend/launchDoctor');
const { computeMemoryReliefPatch } = require('../src/backend/hardwareRecommend');

const modelGguf = { path: 'D:\\m\\model.gguf', name: 'model', format: 'gguf' };

test('strataAdapter passes 128k / 256k / 1m context values through to --context', () => {
  for (const ctx of ['128k', '256k', '512k', '1m', '1048576']) {
    const r = strataAdapter.buildCommand({
      exePath: 'C:\\strata\\strata.cmd', model: modelGguf, allowMissing: true,
      launch: { context: ctx, strataFamily: 'qwen', modelSize: 'IQ3_S' },
      strataRoute: { family: 'qwen', modelSize: 'IQ3_S' },
      hw: { gpus: [] }
    });
    const idx = r.args.indexOf('--context');
    assert.ok(idx >= 0, 'expected --context in args');
    assert.equal(r.args[idx + 1], ctx);
  }
});

test('strataAdapter falls back to 32k on malformed context string', () => {
  const r = strataAdapter.buildCommand({
    exePath: 'C:\\strata\\strata.cmd', model: modelGguf, allowMissing: true,
    launch: { context: 'abc', strataFamily: 'qwen', modelSize: 'IQ3_S' },
    strataRoute: { family: 'qwen', modelSize: 'IQ3_S' },
    hw: { gpus: [] }
  });
  assert.equal(r.args[r.args.indexOf('--context') + 1], '32k');
});

test('llamacppAdapter converts k/m context suffixes into integer token counts for -c', () => {
  for (const [input, expected] of [['128k', '131072'], ['256k', '262144'], ['1m', '1048576'], ['524288', '524288']]) {
    const r = llamacppAdapter.buildCommand({ exePath: 'C:\\eng\\llama-server.exe', model: modelGguf, launch: { ctx: input }, allowMissing: true });
    assert.equal(r.args[r.args.indexOf('-c') + 1], expected, `ctx=${input}`);
  }
  const autoR = llamacppAdapter.buildCommand({ exePath: 'C:\\eng\\llama-server.exe', model: modelGguf, launch: { ctx: 'auto' }, allowMissing: true });
  assert.ok(!autoR.args.includes('-c'));
});

test('detectLogIssues recognizes Basalt context VRAM budget error as OOM and offers spec=0 keep-context fix', () => {
  const logText = '[server] error: model did not load: --max-context 131072 needs 2237 MiB, 2087 MiB available; lower --max-context';
  const issues = detectLogIssues({ engineId: 'basalt', logText, launch: { maxContext: 131072, spec: '' }, adapter: null });
  const oom = issues.find(i => i.id === 'oom');
  assert.ok(oom && oom.autoFixable, 'expected auto-fixable OOM issue for Basalt max-context budget error');
  const keep = issues.find(i => i.id === 'basalt-keep-ctx-no-spec');
  assert.ok(keep && keep.autoFixable);
  assert.deepEqual(keep.fix.patch, { spec: '0' });
});

test('computeMemoryReliefPatch halves Basalt/Strata 256K and 1M contexts sensibly', () => {
  const hw = { gpus: [{ index: 0, vramFreeMiB: 15000, vramTotalMiB: 16384 }] };
  const b = computeMemoryReliefPatch('basalt', { maxContext: 262144, kv: 'int8', vramReserveMib: 300 }, hw, [0]);
  assert.equal(b.maxContext, 131072);
  assert.equal(b.kv, 'nvfp4');
  assert.ok(b.vramReserveMib <= 300);

  const s256 = computeMemoryReliefPatch('strata', { context: '256k' }, hw, [0]);
  assert.equal(s256.context, '128k');
  const s1m = computeMemoryReliefPatch('strata', { context: '1m' }, hw, [0]);
  assert.equal(s1m.context, '512k');
});
