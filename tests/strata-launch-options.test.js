'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { shellWrap, execWithOpts } = require('../src/backend/engines/common');
const { resolveCatalogModelSize, getCachedStrataRoute } = require('../src/backend/strataEngines');
const strataAdapter = require('../src/backend/engines/strataAdapter');
const { detectLogIssues } = require('../src/backend/launchDoctor');

test('shellWrap returns verbatim outer-quoted cmd line for .cmd paths', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-wrap-test-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} });
  const trickyDir = path.join(root, 'space 中文 & folder');
  fs.mkdirSync(trickyDir, { recursive: true });
  const cmdPath = path.join(trickyDir, 'echo args.cmd');
  const nodeBin = process.execPath.replace(/"/g, '');
  fs.writeFileSync(cmdPath, `@echo off\r\n"${nodeBin}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`);

  const w = shellWrap(cmdPath, ['hello world', 'a&b', 'plain']);
  assert.equal(w.windowsVerbatimArguments, true);
  assert.equal(w.args[3].startsWith('"'), true);
  assert.equal(w.args[3].endsWith('"'), true);

  const r = await execWithOpts(cmdPath, ['hello world', 'a&b', 'plain'], { timeout: 20000 });
  assert.equal(r.ok, true, r.stderr || r.error);
  assert.deepEqual(JSON.parse(r.stdout.trim()), ['hello world', 'a&b', 'plain']);
});

test('resolveCatalogModelSize keeps valid preset and replaces unsupported quant with family default', () => {
  assert.deepEqual(resolveCatalogModelSize('qwen4-35b-a3b', 'UD-IQ3_S', 'UD-IQ3_S'),
    { modelSize: 'UD-IQ4_XS', adjusted: true, requestedModelSize: 'UD-IQ3_S' });
  assert.deepEqual(resolveCatalogModelSize('qwen4-35b-a3b', 'ud-iq4_xs', ''),
    { modelSize: 'UD-IQ4_XS', adjusted: false, requestedModelSize: 'ud-iq4_xs' });
  assert.equal(resolveCatalogModelSize('glimmer', 'UD-IQ3_XXS', '').modelSize, 'UD-IQ3_XXS');
  assert.equal(resolveCatalogModelSize('qwen', '', 'IQ3_XXS').modelSize, 'IQ3_XXS');
});

test('strataAdapter always passes valid --family and --model for local custom GGUF paths', () => {
  const exe = path.join(os.tmpdir(), 'strata-missing-test.cmd');
  const model = {
    path: 'D:\\models\\Qwen4.0\\IQ3_S\\Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf',
    name: 'Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002',
    format: 'gguf'
  };
  const route = getCachedStrataRoute(model, {});
  assert.equal(route.family, 'qwen4-35b-a3b');
  assert.equal(route.modelSize, 'UD-IQ4_XS');
  assert.equal(route.modelSizeAdjusted, true);

  const built = strataAdapter.buildCommand({ exePath: exe, model, launch: {}, strataRoute: route, allowMissing: true });
  const ai = built.args.indexOf('--model');
  assert.equal(built.args[ai + 1], 'UD-IQ4_XS');
  assert.equal(built.args[built.args.indexOf('--family') + 1], 'qwen4-35b-a3b');
  assert.equal(built.args[built.args.indexOf('--model-path') + 1], model.path);
  assert.ok(built.warnings.some(w => /非官方预设尺寸|不是 .* 的官方预设尺寸/.test(w)));

  const gRoute = getCachedStrataRoute({ path: 'D:\\m\\Muse-Glimmer-UD-IQ3_XXS.gguf', name: 'Muse-Glimmer-UD-IQ3_XXS', format: 'gguf' }, {});
  assert.equal(gRoute.family, 'glimmer');
  assert.equal(gRoute.modelSize, 'UD-IQ3_XXS');
});

test('detectLogIssues flags invalid catalog --model error messages for auto-fix', () => {
  const res = detectLogIssues({
    engineId: 'strata',
    logText: "There is no model called 'UD-IQ3_S'. Did you mean 'UD-IQ3_XXS'?",
    launch: {}
  });
  const issue = res.find(i => i.id === 'strata-family-route');
  assert.ok(issue);
  assert.equal(issue.autoFixable, true);
});

test('strataAdapter maps host to Strata --access mode and never passes loopback to --listen', () => {
  const exe = path.join(os.tmpdir(), 'strata-missing-test.cmd');
  const model = { path: 'D:\\m\\Qwen3.8-Flash-Next-IQ3_S.gguf', name: 'flash-next-iq3s', format: 'gguf' };

  const local = strataAdapter.buildCommand({ exePath: exe, model, launch: { host: '127.0.0.1', port: 8080 }, allowMissing: true });
  assert.equal(local.args.includes('--listen'), false);
  assert.equal(local.args[local.args.indexOf('--access') + 1], 'local');
  assert.equal(local.baseUrl, 'http://127.0.0.1:8080');

  const lanAll = strataAdapter.buildCommand({ exePath: exe, model, launch: { host: '0.0.0.0', port: 8081 }, allowMissing: true });
  assert.equal(lanAll.args.includes('--listen'), false);
  assert.equal(lanAll.args[lanAll.args.indexOf('--access') + 1], 'lan');
  assert.equal(lanAll.baseUrl, 'http://127.0.0.1:8081');

  const nic = strataAdapter.buildCommand({ exePath: exe, model, launch: { host: '192.168.1.103', port: 8082 }, allowMissing: true });
  assert.equal(nic.args[nic.args.indexOf('--access') + 1], 'address');
  assert.equal(nic.args[nic.args.indexOf('--listen') + 1], '192.168.1.103');
});

test('serverManager._bestErrorLine ignores warn badges (cuda version string) and surfaces real stderr failure', () => {
  const { ServerManager } = require('../src/backend/serverManager');
  const sm = ServerManager.prototype;
  const inst = {
    logs: [
      { stream: 'warn', text: '⚠ 引擎二进制构建将在启动前自动切换为 0.1.94-windows-x86_64-cuda-cuda13（后端族 cuda）' },
      { stream: 'stdout', text: '[!] No API key warning' },
      { stream: 'stderr', text: 'strata: 127.0.0.1 is no longer an address of this computer. Its addresses now: 192.168.10.100, 192.168.1.103. Choose one in the Access step.' }
    ]
  };
  const line = sm._bestErrorLine.call(sm, inst);
  assert.ok(line.includes('no longer an address'), 'expected real stderr line, got: ' + line);
  assert.ok(!line.startsWith('⚠'));

  const inst2 = {
    logs: [
      { stream: 'stdout', text: 'Engine for Qwen Qwen4-35B-A3B 0.1.94 (cuda) is installed.' },
      { stream: 'stderr', text: 'strata: The model could not be installed. PLE-Q8_0.gguf is missing.' }
    ]
  };
  const line2 = sm._bestErrorLine.call(sm, inst2);
  assert.ok(line2.includes('could not be installed'), 'expected could not be installed line, got: ' + line2);

  const inst3 = {
    logs: [
      { stream: 'stdout', text: 'strata verify: captured the 12-token window (upload no error, sync no error) in 236.1 ms' },
      { stream: 'stderr', text: 'strata: The saved launch at /x/ud-iq4_xs-64k.json belongs to qwen4-35b-a3b-ud-iq4_xs, not qwen4-35b-a3b-custom.' }
    ]
  };
  const line3 = sm._bestErrorLine.call(sm, inst3);
  assert.ok(line3.includes('belongs to'), 'must prefer real collision error over "no error" benchmark line, got: ' + line3);
});

test('strataAdapter avoids launch JSON collision with --save-preset unless same custom model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-launch-dir-'));
  const prevDir = process.env.STRATA_LAUNCH_DIR;
  process.env.STRATA_LAUNCH_DIR = dir;
  try {
    const exe = path.join(os.tmpdir(), 'strata-missing-test.cmd');
    const modelA = { path: path.join(dir, 'Qwen4-35B-A3B-UD-IQ3_S-00001-of-00002.gguf'), name: 'Qwen4-35B-A3B-UD-IQ3_S', format: 'gguf' };
    const modelB = { path: path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_NL-00001-of-00002.gguf'), name: 'Qwen4-35B-A3B-UD-IQ4_NL', format: 'gguf' };
    // Official preset profile already exists for UD-IQ4_XS at 64k
    fs.writeFileSync(path.join(dir, 'ud-iq4_xs-64k.json'), JSON.stringify({ model_name: 'qwen4-35b-a3b-ud-iq4_xs' }));

    const builtA = strataAdapter.buildCommand({ exePath: exe, model: modelA, launch: { context: '64k' }, allowMissing: true });
    const spIdx = builtA.args.indexOf('--save-preset');
    assert.ok(spIdx >= 0 && builtA.args[spIdx + 1].startsWith('udm-'), 'expected --save-preset fallback when default slug belongs to another model');
    assert.ok(builtA.warnings.some(w => w.includes('已被其他模型占用')));

    // Simulate that saved preset launch file now exists for modelA, then build modelB -> different preset name
    fs.writeFileSync(path.join(dir, builtA.args[spIdx + 1] + '.json'), JSON.stringify({ custom: true, custom_source: modelA.path, model_name: 'a' }));
    const builtA2 = strataAdapter.buildCommand({ exePath: exe, model: modelA, launch: { context: '64k' }, allowMissing: true });
    const spA2 = builtA2.args.indexOf('--save-preset');
    assert.ok(spA2 >= 0 && builtA2.args[spA2 + 1] === builtA.args[spIdx + 1], 'relaunch of same custom model reuses deterministic preset name without colliding');

    const builtB = strataAdapter.buildCommand({ exePath: exe, model: modelB, launch: { context: '64k' }, allowMissing: true });
    const spB = builtB.args.indexOf('--save-preset');
    assert.ok(spB >= 0 && builtB.args[spB + 1] !== builtA.args[spIdx + 1], 'different model gets a distinct preset name');

    // Free 32k slug with no existing file -> no extra flag
    const builtFree = strataAdapter.buildCommand({ exePath: exe, model: modelA, launch: { context: '16k' }, allowMissing: true });
    assert.equal(builtFree.args.includes('--save-preset'), false);
  } finally {
    if (prevDir === undefined) delete process.env.STRATA_LAUNCH_DIR;
    else process.env.STRATA_LAUNCH_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
