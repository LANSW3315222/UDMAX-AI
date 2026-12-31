'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  matchStrataFamily,
  readGgufInfo,
  normalizeScannedFamily,
  applyScanToRoute,
  listStrataComponentPackages,
  installStrataComponentsBatch,
  importStrataPackageFile,
  resolvePackageUrl
} = require('../src/backend/strataEngines');
const { SeppiaCore } = require('../src/backend/core');

function writeSyntheticGguf(filePath, kvs) {
  const parts = [];
  const pushStr = (s) => {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(b.length));
    parts.push(len, b);
  };
  const pushVal = (v) => {
    if (v && typeof v === 'object' && v.__arr) {
      const t = Buffer.alloc(4); t.writeUInt32LE(v.__arr.type);
      const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(v.__arr.items.length));
      parts.push(n, t);
      for (const it of v.__arr.items) pushVal(it);
      return;
    }
    if (typeof v === 'string') { pushStr(v); return; }
    if (typeof v === 'boolean') { const b = Buffer.alloc(1); b[0] = v ? 1 : 0; parts.push(b); return; }
    const u32 = Buffer.alloc(4); u32.writeUInt32LE(v >>> 0); parts.push(u32);
  };
  const typeOf = (v) => typeof v === 'string' ? 8 : (typeof v === 'boolean' ? 7 : (v && v.__arr ? 9 : 4));
  for (const [k, v] of kvs) { pushStr(k); const t = Buffer.alloc(4); t.writeUInt32LE(typeOf(v)); parts.push(t); pushVal(v); }
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x46554747, 0); // 'GGUF'
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  fs.writeFileSync(filePath, Buffer.concat([header, ...parts]));
}

test('GGUF 头 arch + general.name 在文件名通用（如 model.gguf）时仍能正确判断引擎组件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-gguf-arch-'));
  try {
    const cases = [
      { arch: 'deepseek41', name: 'DeepSeek-V4.1-Flash-1214', family: 'deepseek41', comp: 'strata-dsv41' },
      { arch: 'muse-glimmer', name: 'Muse Glimmer', family: 'glimmer', comp: 'strata-glimmer' },
      { arch: 'hy4flash', name: 'Hy4.1 Flash', family: 'hy4-flash', comp: 'strata-hy4' },
      { arch: 'inkling2_loop', name: 'Inkling 2 Mini', family: 'inkling-2-mini', comp: 'strata-inkling' },
      { arch: 'ling32', name: 'Ling 3.2 Air', family: 'ling-3.2-air', comp: 'strata-ling32' },
      { arch: 'nemochonk', name: 'NemoChonk Nano', family: 'nemochonk', comp: 'strata-nemochonk' },
      { arch: 'qwen4exp', name: 'Qwen4-35B-A3B-GSQ-RCO', family: 'qwen4-35b-a3b', comp: 'strata-q4-lite' },
      { arch: 'qwen4exp', name: 'Qwen3.8 Flash Next', family: 'qwen', comp: 'strata-engine' }
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const fp = path.join(dir, `model-${i}.gguf`);
      // Put an array KV BEFORE general.architecture to verify uint64 array header offsets, and general.name AFTER arch.
      writeSyntheticGguf(fp, [
        ['tokenizer.ggml.tokens', { __arr: { type: 8, items: ['a', 'b', 'c'] } }],
        ['some.flag', true],
        ['general.architecture', c.arch],
        ['general.name', c.name]
      ]);
      const info = readGgufInfo(fp);
      assert.equal(info.arch, c.arch);
      assert.equal(info.name, c.name);
      const m = matchStrataFamily({ path: fp, name: `model-${i}.gguf` });
      assert.equal(m.family, c.family, `case ${i} arch=${c.arch}`);
      assert.equal(m.component, c.comp);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scan 结果 family 别名归一化且不会产生未知 family 路由', () => {
  assert.equal(normalizeScannedFamily('muse'), 'glimmer');
  assert.equal(normalizeScannedFamily('dsv41'), 'deepseek41');
  assert.equal(normalizeScannedFamily('q4_lite'), 'qwen4-35b-a3b');
  assert.equal(normalizeScannedFamily('inkling2'), 'inkling-2-mini');
  assert.equal(normalizeScannedFamily('totally-unknown'), '');
  const r1 = applyScanToRoute({ builds: [{ family: 'weird-unknown-family', model: 'X', can_start: true }] }, 'glimmer', 'IQ3_S', false, false, 'IQ3_S');
  assert.equal(r1.family, 'glimmer');
  const r2 = applyScanToRoute({ builds: [{ family: 'qwen', model: 'IQ3_S' }] }, 'glimmer', 'IQ3_S', true, false, 'IQ3_S');
  assert.equal(r2.family, 'glimmer'); // explicitFamily respected
});

test('可安装引擎组件包清单共 8 个且不重复 strata-engine', () => {
  const pkgs = listStrataComponentPackages();
  assert.equal(pkgs.length, 8);
  const comps = new Set(pkgs.map(p => p.component));
  assert.equal(comps.size, 8);
  assert.deepEqual(pkgs.filter(p => p.component === 'strata-engine').map(p => p.engineKind), ['generic']);
  for (const comp of ['strata-q4-lite', 'strata-glimmer', 'strata-dsv41', 'strata-hy4', 'strata-inkling', 'strata-ling32', 'strata-nemochonk']) {
    assert.ok(comps.has(comp), `missing ${comp}`);
  }
});

test('批量安装器顺序执行、去重、跳过单个失败并正确汇总', async () => {
  const input = [
    { component: 'strata-engine', family: 'qwen' },
    { component: 'strata-engine', family: 'qwen' }, // duplicate must be deduped
    { component: 'strata-dsv41', family: 'deepseek41' },
    { component: 'strata-nemochonk', family: 'nemochonk' }
  ];
  let active = 0, maxActive = 0;
  const order = [];
  const events = [];
  const res = await installStrataComponentsBatch({
    packages: input,
    emit: (e) => events.push(e),
    installOne: async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(item.component);
      await new Promise(r => setTimeout(r, 15));
      active--;
      if (item.component === 'strata-dsv41') throw new Error('simulated network failure');
      return { version: '0.1.99', alreadyInstalled: false };
    }
  });
  assert.equal(maxActive, 1); // strictly sequential
  assert.deepEqual(order, ['strata-engine', 'strata-dsv41', 'strata-nemochonk']);
  assert.equal(res.total, 3);
  assert.equal(res.installed.length, 2);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].component, 'strata-dsv41');
  assert.equal(res.ok, false);
  assert.equal(events.at(-1).stage, 'done-with-errors');
  // Intermediate per-item completion must not emit stage:'done' (only the final batch summary may).
  assert.equal(events.slice(0, -1).some(e => e.stage === 'done'), false);
});

test('批量安装器支持中途取消并标记剩余跳过', async () => {
  let cancelled = false;
  const res = await installStrataComponentsBatch({
    packages: [
      { component: 'strata-a', family: 'qwen' },
      { component: 'strata-b', family: 'glimmer' },
      { component: 'strata-c', family: 'deepseek41' }
    ],
    shouldCancel: () => cancelled,
    installOne: async (item) => {
      if (item.component === 'strata-a') cancelled = true;
      return { ok: true, version: '1' };
    }
  });
  assert.equal(res.cancelled, true);
  assert.equal(res.installed.length, 1);
  assert.equal(res.skipped.length, 2);
  assert.equal(res.failed.length, 0);
});

test('本地引擎包导入校验路径与扩展名，非法输入不调用 CLI', async () => {
  await assert.rejects(() => importStrataPackageFile('C:\\nonexistent\\strata.cmd', ''), /请提供引擎包文件路径/);
  await assert.rejects(() => importStrataPackageFile('C:\\nonexistent\\strata.cmd', 'C:\\nonexistent\\pkg.txt'), /引擎包文件不存在/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-pkg-ext-'));
  try {
    const badExt = path.join(dir, 'folder.zipx');
    fs.writeFileSync(badExt, 'x');
    await assert.rejects(() => importStrataPackageFile('C:\\nonexistent\\strata.cmd', badExt), /\.tar\.gz/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('feed 相对包 URL 按 feed 目录解析（不错误拼到旧 Release tag）', () => {
  const u = resolvePackageUrl('strata-nemochonk-0.1.96-windows-x86_64-cuda-cuda13.tar.gz', { engine: { packages: [{ url: 'https://github.com/Niko1221/Strata/releases/download/v0.2.42/old.tar.gz' }] } });
  assert.equal(u, 'https://github.com/Niko1221/Strata/releases/latest/download/strata-nemochonk-0.1.96-windows-x86_64-cuda-cuda13.tar.gz');
  const abs = resolvePackageUrl('https://github.com/Niko1221/Strata/releases/download/v0.2.33/a.tar.gz', {});
  assert.equal(abs, 'https://github.com/Niko1221/Strata/releases/download/v0.2.33/a.tar.gz');
});

test('IPC 层提供 installAllComponents / cancelInstallAll / importPackageFile 路由与默认配置开关', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udmax-batch-ipc-'));
  try {
    const core = new SeppiaCore({ dataDir: tmp });
    // Never touch the real Strata installation on this machine: force a non-existent binary path.
    core._strataExe = () => path.join(tmp, 'missing', 'strata.cmd');
    try {
      assert.equal(core.store.get().engineLaunch.strata.strataAutoInstallEngine, true);
      const cancelIdle = await core.dispatch('strata.cancelInstallAll', {});
      assert.deepEqual(cancelIdle, { ok: true, cancelling: false });
      await assert.rejects(() => core.dispatch('strata.installAllComponents', {}), /未找到 strata\.cmd/);
      await assert.rejects(() => core.dispatch('strata.importPackageFile', { path: 'C:\\no-such.pkg.zip' }), /未找到 strata\.cmd/);
    } finally {
      await core.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
