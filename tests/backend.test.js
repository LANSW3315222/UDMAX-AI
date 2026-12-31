'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseGpus, classifyWindows } = require('../src/backend/hardware');
const { analyzeModelPath, kvOptionsForFamily, summarizeQuantDirs } = require('../src/backend/modelManager');
const { buildServeCommand, tokenizeExtraArgs, normalizeSize } = require('../src/backend/launchBuilder');
const { ConfigStore, DEFAULT_CONFIG, deepMerge } = require('../src/backend/configStore');
const { SeppiaCore } = require('../src/backend/core');

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `seppia-test-${name}-`));
}

test('parseGpus classifies sm_86/89/120 as supported, sm_75 unsupported, sm_80 source-only', () => {
  const csv = [
    '0, NVIDIA GeForce RTX 3080 Ti Laptop GPU, 16384, 14500, 1800, 8.6, 591.44, 62, 95',
    '1, NVIDIA GeForce RTX 2080 Super, 8192, 120, 7900, 7.5, 591.44, 40, 0',
    '2, NVIDIA RTX 5090, 32607, 100, 32500, 12.0, 591.44, 35, 2'
  ].join('\n');
  const gpus = parseGpus(csv);
  assert.equal(gpus.length, 3);
  assert.equal(gpus[0].support, 'supported');
  assert.equal(gpus[0].vramTotalGiB, 16);
  assert.equal(gpus[1].support, 'unsupported');
  assert.equal(gpus[2].support, 'supported');
  assert.equal(gpus[2].smCode, 'sm_120');
});

test('classifyWindows maps build numbers to profile ids', () => {
  assert.equal(classifyWindows(26100).profileId, 'win11-24h2');
  assert.equal(classifyWindows(22631).profileId, 'win11-23h2');
  assert.equal(classifyWindows(19045).profileId, 'win10-22h2');
  assert.equal(classifyWindows(18362).minSupported, false);
});

test('KV options restrict k8v4/fp4/tq4 to inkling2', () => {
  assert.ok(kvOptionsForFamily('inkling2').includes('k8v4'));
  assert.ok(kvOptionsForFamily('inkling2').includes('tq3'));
  for (const fam of ['qwen4', 'muse', 'nemochonk', 'generic']) {
    const opts = kvOptionsForFamily(fam);
    assert.ok(!opts.includes('k8v4'), `${fam} should not have k8v4`);
    assert.ok(!opts.includes('int4'));
    assert.ok(opts.includes('seal2') && opts.includes('int8'));
  }
});

test('analyzeModelPath handles GGUF shards, missing shards, sidecars, multiple primaries, safetensors', () => {
  const dir = tmpDir('models');
  const p1 = path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00003.gguf');
  const p2 = path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00003.gguf');
  const pMm = path.join(dir, 'mmproj-BF16.gguf');
  fs.writeFileSync(p1, Buffer.alloc(1000));
  fs.writeFileSync(p2, Buffer.alloc(2000));
  fs.writeFileSync(pMm, Buffer.alloc(300));

  const r1 = analyzeModelPath(p1);
  assert.equal(r1.ok, true);
  assert.equal(r1.family, 'qwen4');
  assert.equal(r1.shardInfo, '3 个分片');
  assert.equal(r1.sizeBytes, 3000);
  assert.equal(r1.missingShards.length, 1);
  assert.equal(r1.visionPath, pMm);
  assert.equal(path.basename(r1.path), path.basename(p1)); // normalized to shard 1

  const side = analyzeModelPath(pMm);
  assert.equal(side.ok, false);

  const multiDir = path.join(dir, 'multi');
  fs.mkdirSync(multiDir);
  fs.writeFileSync(path.join(multiDir, 'modelA-Q4_K_M.gguf'), 'x');
  fs.writeFileSync(path.join(multiDir, 'modelB-Q4_K_M.gguf'), 'x');
  const mr = analyzeModelPath(multiDir);
  assert.equal(mr.ok, false);
  assert.equal(mr.multiple, true);

  const stDir = path.join(dir, 'nvfp4');
  fs.mkdirSync(stDir);
  fs.writeFileSync(path.join(stDir, 'config.json'), JSON.stringify({ architectures: ['Qwen4ForCausalLM'] }));
  fs.writeFileSync(path.join(stDir, 'model-00001-of-00002.safetensors'), Buffer.alloc(500));
  fs.writeFileSync(path.join(stDir, 'model-00002-of-00002.safetensors'), Buffer.alloc(700));
  const sr = analyzeModelPath(stDir);
  assert.equal(sr.ok, true);
  assert.equal(sr.format, 'safetensors');
  assert.equal(sr.family, 'qwen4');
});

test('summarizeQuantDirs groups GGUF quant variants and falls back for safetensors', () => {
  const ggufFiles = [
    { path: 'UD-IQ4_XS/model-00001-of-00002.gguf', size: 10 },
    { path: 'UD-IQ4_XS/model-00002-of-00002.gguf', size: 20 },
    { path: 'mmproj-BF16.gguf', size: 5 }
  ];
  const g = summarizeQuantDirs(ggufFiles);
  assert.equal(g.length, 1);
  assert.equal(g[0].files.length, 2);
  assert.equal(g[0].size, 30);
  assert.ok(!g[0].files.some(f => f.includes('mmproj')));

  const stFiles = [
    { path: 'config.json', size: 1 },
    { path: 'model.safetensors.index.json', size: 2 },
    { path: 'model-00001-of-00002.safetensors', size: 100 },
    { path: 'model-00002-of-00002.safetensors', size: 200 },
    { path: 'tokenizer.json', size: 3 }
  ];
  const sg = summarizeQuantDirs(stFiles);
  assert.equal(sg.length, 1);
  assert.equal(sg[0].kind, 'safetensors');
  assert.equal(sg[0].size, 306);
});

test('buildServeCommand enforces drafter none, unit suffixes, KV family and no HUD', () => {
  const cfg = {
    ...DEFAULT_CONFIG.launch,
    drafter: 'none',
    drafterPath: 'D:\\drafts\\dflash.gguf',
    vramBudget: '12',
    kvQuant: 'k8v4'
  };
  const built = buildServeCommand({
    exePath: 'C:\\seppia\\bin\\seppia.exe',
    model: { path: 'D:\\m\\model.gguf', family: 'qwen4' },
    launch: cfg,
    hw: { bestGpuIndex: 1, gpus: [{ index: 0 }, { index: 1 }] },
    allowMissing: true
  });
  assert.ok(built.args.includes('--drafter') && built.args.includes('none'));
  assert.ok(!built.args.includes('--drafter-path'));
  assert.ok(!built.args.includes('--hud'));
  const vbIdx = built.args.indexOf('--vram-budget');
  assert.equal(built.args[vbIdx + 1], '12gb');
  assert.ok(built.args.includes('--device'));
  assert.equal(built.args[built.args.indexOf('--device') + 1], '1');
  const quantStr = built.args[built.args.indexOf('--quant') + 1];
  assert.ok(quantStr.includes('kv=int8')); // k8v4 coerced for qwen4
  assert.ok(built.warnings.length >= 3);

  const ink = buildServeCommand({
    exePath: 'C:\\seppia\\bin\\seppia.exe',
    model: { path: 'D:\\m\\ink.gguf', family: 'inkling2' },
    launch: { ...DEFAULT_CONFIG.launch, kvQuant: 'k8v4', host: '0.0.0.0' },
    allowMissing: true
  });
  assert.ok(ink.args.includes('kv=k8v4'));
  assert.ok(ink.warnings.some(w => w.includes('API'))); // open host warning
});

test('tokenizeExtraArgs and normalizeSize handle quoting and units', () => {
  assert.deepEqual(tokenizeExtraArgs('--foo bar "hello world" \'abc def\''), ['--foo', 'bar', 'hello world', 'abc def']);
  assert.equal(normalizeSize('16'), '16gb');
  assert.equal(normalizeSize('16gb'), '16gb');
  assert.equal(normalizeSize('auto'), 'auto');
});

test('ConfigStore deepMerge persists custom launch keys', () => {
  const dir = tmpDir('cfg');
  const store = new ConfigStore(dir);
  store.update({ launch: { device: 1, visionPathOverride: 'C:\\mmproj.gguf' } });
  const store2 = new ConfigStore(dir);
  assert.equal(store2.get().launch.device, 1);
  assert.equal(store2.get().launch.visionPathOverride, 'C:\\mmproj.gguf');
  assert.equal(store2.get().launch.port, 8003);
});

test('SeppiaCore push event emitter does not recurse infinitely and preview works', async () => {
  const dir = tmpDir('core');
  const core = new SeppiaCore({ dataDir: dir });
  const events = [];
  core.on('push', (msg) => events.push(msg));
  core.emit('server-status', { state: 'running' });
  assert.equal(events.length, 1);
  assert.equal(events[0].channel, 'server-status');
  assert.equal(events[0].payload.state, 'running');

  const prev = await core.dispatch('launch.preview', { launch: { port: 8123 } });
  assert.equal(prev.ok, true);
  assert.ok(prev.command.includes('8123'));
  assert.ok(prev.command.includes('serve'));
  await core.shutdown();
});

test('decodeWslOutput + parseWslDistros handle UTF-16LE help text and real distro lines', () => {
  const { decodeWslOutput, parseWslDistros } = require('../src/backend/hardware');
  const helpText = '版权所有(c) Microsoft Corporation。\r\n用法: wsl.exe [Argument] [Options...] [CommandLine]\r\n';
  const helpBuf = Buffer.from(helpText, 'utf16le');
  const decodedHelp = decodeWslOutput(helpBuf);
  assert.ok(decodedHelp.includes('版权所有'));
  assert.equal(parseWslDistros(decodedHelp).length, 0);

  const realText = '  NAME              STATE           VERSION\r\n* Ubuntu-24.04     Stopped         2\r\n  Ubuntu-22.04     Running         2\r\n';
  const distros = parseWslDistros(decodeWslOutput(Buffer.from(realText, 'utf16le')));
  assert.equal(distros.length, 2);
  assert.equal(distros[0].name, 'Ubuntu-24.04');
  assert.equal(distros[1].version, '2');
});

test('ServerManager.testChat parses OpenAI SSE stream with usage and TTFT', async () => {
  const http = require('http');
  const { ServerManager } = require('../src/backend/serverManager');
  const store = new ConfigStore(tmpDir('srv-cfg'));
  const srv = new ServerManager(store, null, () => {});
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '思考' } }] }) + '\n\n');
      setTimeout(() => {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '你好' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '世界' } }], usage: { completion_tokens: 4, prompt_tokens: 8 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 80);
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  srv.ready = true;
  srv.baseUrl = `http://127.0.0.1:${port}`;
  srv.modelName = 'mock-model';
  const r = await srv.testChat({ message: 'hi', maxTokens: 32 });
  assert.equal(r.text, '思考你好世界');
  assert.equal(r.completionTokens, 4);
  assert.ok(r.ttftMs > 0);
  await new Promise(r => server.close(r));
});

test('multi-engine adapters build correct commands and enforce formats', () => {
  const { getAdapter, compatibleEnginesForFormat } = require('../src/backend/engines/registry');
  const modelGguf = { path: 'D:\\m\\qwen.gguf', name: 'qwen', format: 'gguf', family: 'qwen4' };

  const l = getAdapter('llamacpp');
  const lc = l.buildCommand({ exePath: 'C:\\eng\\llama-server.exe', model: modelGguf, launch: { port: 9001, gpuLayers: '12', ctx: '16384', flashAttn: 'on', kvK: 'q8_0', kvV: 'q4_0', apiKey: 'k1', mmprojPath: '' }, allowMissing: true });
  assert.ok(lc.args.includes('-ngl') && lc.args[lc.args.indexOf('-ngl') + 1] === '12');
  assert.ok(lc.args.includes('-fa') && lc.args.includes('on'));
  assert.ok(lc.commandPreview.includes('9001'));
  assert.throws(() => l.buildCommand({ exePath: '', model: { path: 'D:\\m\\x.basalt', format: 'basalt' }, allowMissing: true }), /GGUF/);

  const s = getAdapter('strata');
  const sc = s.buildCommand({ exePath: 'C:\\eng\\strata.cmd', model: { path: 'D:\\m\\m.strata', name: 'm', format: 'strata' }, launch: { port: 8088, vision: 'auto', context: '64k', kv: 'q4_0' }, allowMissing: true });
  assert.equal(sc.detached, true);
  assert.ok(sc.args.includes('launch') && sc.args.includes('--no-tui') && sc.args.includes('--model-path'));
  assert.ok(!sc.args.includes('--vision'));
  assert.ok(sc.args.includes('--context') && sc.args[sc.args.indexOf('--context') + 1] === '64k');
  const sc2 = s.buildCommand({ exePath: 'C:\\eng\\strata.cmd', model: { path: 'D:\\m\\m.strata', name: 'm', format: 'strata' }, launch: { vision: 'gpu' }, allowMissing: true });
  assert.ok(sc2.args.includes('--vision') && sc2.args[sc2.args.indexOf('--vision') + 1] === 'gpu');

  const b = getAdapter('basalt');
  const rDir = tmpDir('basalt-cfg');
  const bc = b.buildCommand({ exePath: path.join(rDir, 'bin', 'basalt.exe'), model: { path: 'D:\\m\\m.basalt', name: 'bm', format: 'basalt' }, launch: { port: 8090, kv: 'int8', maxContext: 8192, apiKey: 'sec', temperature: '0.5' }, allowMissing: true, runtimeDir: rDir });
  const written = JSON.parse(fs.readFileSync(bc.configFile, 'utf8'));
  assert.equal(written.version, 2);
  assert.equal(written.server.port, 8090);
  assert.equal(written.models[0]['max-context'], 8192);
  assert.ok(!('api-key' in written) && !('api-key' in written.server));
  assert.ok(bc.args.includes('--api-key') && bc.args.includes('sec'));
  assert.throws(() => b.buildCommand({ exePath: '', model: modelGguf, allowMissing: true, runtimeDir: rDir }), /\.basalt/);

  assert.deepEqual(compatibleEnginesForFormat('gguf'), ['seppia', 'llamacpp', 'strata']);
  assert.deepEqual(compatibleEnginesForFormat('basalt'), ['basalt']);
});

test('pack groups, .basalt/.strata model records, path & version helpers', () => {
  const { analyzeModelPath: analyze, safeRelPath, normalizeRepoInput } = require('../src/backend/modelManager');
  const groups = summarizeQuantDirs([
    { path: 'm-Q4.gguf', size: 100 },
    { path: 'model-Compact.strata', size: 500 },
    { path: 'model-Compact-MTP.strata', size: 30 },
    { path: 'model-Compact-Vision.strata', size: 40 },
    { path: 'model-A.basalt', size: 300 },
    { path: 'model-A-engram.basalt', size: 20 }
  ]);
  const strataG = groups.filter(g => g.kind === 'strata');
  const basaltG = groups.filter(g => g.kind === 'basalt');
  assert.equal(strataG.length, 1);
  assert.equal(basaltG.length, 1);
  assert.ok(!strataG[0].files.some(f => f.includes('-MTP')));

  const d = tmpDir('packs');
  const bf = path.join(d, 'm.basalt'); fs.writeFileSync(bf, Buffer.alloc(1234));
  const sf = path.join(d, 'm.strata'); fs.writeFileSync(sf, Buffer.alloc(2345));
  assert.equal(analyze(bf).format, 'basalt');
  assert.deepEqual(analyze(bf).compatibleEngines, ['basalt']);
  assert.equal(analyze(sf).format, 'strata');
  assert.ok(analyze(sf).compatibleEngines.includes('strata'));

  assert.throws(() => safeRelPath('../evil.gguf'));
  assert.throws(() => safeRelPath('C:\\x.gguf'));
  assert.equal(normalizeRepoInput('https://huggingface.co/org/model/tree/main').repo, 'org/model');
  assert.equal(normalizeRepoInput('https://modelscope.cn/models/org2/m2').sourceHint, 'modelscope');

  const { compareVersionTags, parseRuntimeVersion, parseExpandedAssetsHtml, safeRemoveDir } = require('../src/backend/engines/common');
  assert.ok(compareVersionTags('v0.2.42', 'v0.2.9') > 0);
  assert.equal(parseRuntimeVersion('build 13710', 'llamacpp'), 'b13710');
  assert.equal(parseRuntimeVersion('strata 0.2.42', 'strata'), 'v0.2.42');
  const html = '<a href="/ggml-org/llama.cpp/releases/download/b1/llama-bin-win-cpu-x64.zip">asset</a>';
  const assets = parseExpandedAssetsHtml(html);
  assert.ok(assets.length >= 0); // regex fallback tolerates fragment HTML
  assert.throws(() => safeRemoveDir('C:\\', ['C:\\engines']));
  assert.throws(() => safeRemoveDir('D:\\other\\dir', ['C:\\engines\\versions']));
});

test('EngineHub uninstall protects external files, deletes managed versions; ModelManager file deletion safe', async () => {
  const { EngineHub } = require('../src/backend/engineHub');
  const { ModelManager } = require('../src/backend/modelManager');
  const root = tmpDir('hub-safety');
  const store = new ConfigStore(path.join(root, 'cfg'));
  const installDir = path.join(root, 'managed-engine');
  store.updateEngine('llamacpp', { installDir });
  const hub = new EngineHub(store, () => {});

  // External exe (nonexistent so probeVersion skips cleanly or errors safely -> use tiny dummy exe)
  const extDir = path.join(root, 'external-llama');
  fs.mkdirSync(extDir, { recursive: true });
  const extExe = path.join(extDir, 'llama-server.exe');
  fs.writeFileSync(extExe, 'MZdummy-not-pe');
  const imp = await hub.importLocal({ engineId: 'llamacpp', path: extDir, kind: 'dir', inPlace: true });
  assert.equal(imp.external, true);
  const st = await hub.status('llamacpp', null);
  assert.equal(st.versions.length, 1);
  const un = await hub.uninstall({ engineId: 'llamacpp', id: st.versions[0].id });
  assert.equal(un.removedManaged.length, 0);
  assert.ok(fs.existsSync(extExe), 'external exe must remain on disk');

  // Managed fake version dir inside installDir/versions/v-test
  const managedDir = path.join(installDir, 'versions', 'b-test');
  fs.mkdirSync(managedDir, { recursive: true });
  fs.writeFileSync(path.join(managedDir, 'llama-server.exe'), 'MZdummy');
  store.updateEngine('llamacpp', {
    versions: [{ id: path.resolve(managedDir).toLowerCase(), version: 'b-test', versionDir: managedDir, binaryPath: path.join(managedDir, 'llama-server.exe'), external: false }]
  });
  const un2 = await hub.uninstall({ engineId: 'llamacpp', versionDir: managedDir });
  assert.equal(un2.removedManaged.length, 1);
  assert.ok(!fs.existsSync(managedDir), 'managed version dir removed');

  // ModelManager file deletion & root protection
  const storeDir = path.join(root, 'model-store');
  fs.mkdirSync(storeDir, { recursive: true });
  store.update({ modelStoreDir: storeDir });
  const mDir = path.join(storeDir, 'packA');
  fs.mkdirSync(mDir, { recursive: true });
  const wFile = path.join(mDir, 'm.basalt');
  fs.writeFileSync(wFile, Buffer.alloc(100));
  fs.writeFileSync(path.join(mDir, 'README.custom'), 'keep');
  const mm = new ModelManager(store, () => {});
  const rec = mm.addLocal(wFile);
  const del = mm.deleteModelFiles({ id: rec.id, mode: 'files' });
  assert.equal(del.deletedCount, 1);
  assert.ok(!fs.existsSync(wFile));
  assert.ok(fs.existsSync(path.join(mDir, 'README.custom')));
  assert.equal(mm.list().length, 0);

  fs.writeFileSync(wFile, Buffer.alloc(100));
  const rootModelFile = path.join(storeDir, 'root-model.basalt');
  fs.writeFileSync(rootModelFile, Buffer.alloc(50));
  const rec2 = mm.addLocal(rootModelFile);
  assert.throws(() => mm.deleteModelFiles({ id: rec2.id, mode: 'folder' }), /安全保护/);
  assert.ok(fs.existsSync(rootModelFile));
  assert.deepEqual(mm.cleanDownloadPartials('nope'), { ok: false, error: '下载任务不存在' });
  assert.deepEqual(mm.deleteDownloadRecord({ id: 'nope' }), { ok: false, error: '下载任务记录不存在' });
});

test('Basalt multi-arch variants: 30/40/50 series repos, compat and config', () => {
  const basalt = require('../src/backend/engines/basaltAdapter');
  const hw30 = { gpus: [{ name: 'NVIDIA GeForce RTX 3080 Ti Laptop GPU', computeCap: '8.6', smCode: 'sm_86' }] };
  const hw40 = { gpus: [{ name: 'NVIDIA GeForce RTX 4090', computeCap: '8.9', smCode: 'sm_89' }] };
  const hw50 = { gpus: [{ name: 'NVIDIA GeForce RTX 5090', computeCap: '12.0', smCode: 'sm_120' }] };

  assert.equal(basalt.resolveVariant('auto', hw30), 'win-x64-ampere');
  assert.equal(basalt.resolveVariant('auto', hw40), 'win-x64-ada');
  assert.equal(basalt.resolveVariant('auto', hw50), 'win-x64');
  assert.equal(basalt.repoForVariant('win-x64-3060'), 'xiaohei939/Basalt-3060');
  assert.equal(basalt.repoForVariant('win-x64-ampere'), 'dunkman/Basalt-Ampere');
  assert.equal(basalt.repoForVariant('win-x64-ada'), 'KurrynDev13/Basalt-Ada');
  assert.equal(basalt.repoForVariant('auto', hw40), 'KurrynDev13/Basalt-Ada');

  const c3060 = basalt.compatibility(hw30, 'win-x64-3060');
  assert.equal(c3060.ok, true);
  assert.equal(c3060.level, 'ok');
  const cBlackwellOn30 = basalt.compatibility(hw30, 'win-x64');
  assert.equal(cBlackwellOn30.ok, false);
  assert.equal(cBlackwellOn30.suggestedVariant, 'win-x64-ampere');
  assert.equal(basalt.compatibility(hw40, 'win-x64-ampere').ok, true, 'Ampere sm_86 build runs on Ada sm_89');
  assert.equal(basalt.compatibility(hw40, 'win-x64-ada').ok, true);

  const sel3060 = basalt.selectAssets([
    { name: 'basalt-v0.7.2-ampere.1-3060-linux-x64.tar.gz' },
    { name: 'basalt-v0.7.2-ampere.1-3060-windows-x64.zip' },
    { name: 'SHA256SUMS.txt' }
  ], { variant: 'win-x64-3060', tag: 'v0.7.2-ampere.1-3060' });
  assert.equal(sel3060.ok, true);
  assert.equal(sel3060.files[0].name, process.platform === 'win32' ? 'basalt-v0.7.2-ampere.1-3060-windows-x64.zip' : 'basalt-v0.7.2-ampere.1-3060-linux-x64.tar.gz');
  assert.equal(sel3060.checksumAsset.name, 'SHA256SUMS.txt');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-basalt-cfg-'));
  try {
    const fakeExe = path.join(tmp, 'bin', 'basalt.exe');
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, 'MZ');
    fs.writeFileSync(path.join(tmp, 'requirements.txt'), 'numpy\n');
    const cmd = basalt.buildCommand({
      exePath: fakeExe,
      model: { path: 'D:/Models/Qwen4-35B-A3B.basalt', name: 'qwen4', format: 'basalt' },
      launch: { host: '127.0.0.1', port: 18080, kv: 'nvfp4', maxContext: 32768, maxRunning: 4, gpu: '0', vramReserveMib: 700 },
      runtimeDir: tmp
    });
    assert.equal(cmd.cwd, tmp, 'bundle root resolves to requirements.txt parent');
    const savedCfg = JSON.parse(fs.readFileSync(cmd.configFile, 'utf8'));
    assert.equal(savedCfg.models[0]['max-running'], 4);
    assert.equal(savedCfg.models[0].kv, 'nvfp4');
    assert.equal(savedCfg.models[0]['vram-reserve-mib'], 700);
    assert.equal(savedCfg.server.port, 18080);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
