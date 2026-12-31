'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { getLiveGpuStats } = require('./hardware');
const { getEngineConfig, getLaunchForEngine } = require('./configStore');
const { getAdapter } = require('./engines/registry');
const { shellWrap, execWithOpts } = require('./engines/common');
const { modelIntegrityError, compatibleWithEngine, enrichLaunchWithSidecars } = require('./modelIntegrity');

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

// Strata logs these when falling back from whole-arena pinning to slice pinning; model still loads normally.
const RECOVERABLE_STRATA_LOG_RE = /cudaHostRegister of the whole arena FAILED|large pages refused|pinned-memory headroom/i;

function httpGetJson(url, timeoutMs = 2500, apiKey = '') {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text: body.slice(0, 1000) });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

class ServerManager {
  constructor(configStore, envManager, emit) {
    this.store = configStore;
    this.envManager = envManager;
    this.emit = emit || (() => {});
    this.engineHub = null;
    this.instances = new Map();
    this.primaryEngineId = '';

    // Legacy mirror fields (kept in sync with primary instance; directly used by tests)
    this.child = null;
    this.state = 'stopped';
    this.ready = false;
    this.lastError = '';
    this.baseUrl = '';
    this.pid = 0;
    this.startedAt = 0;
    this.logs = [];
    this.commandPreview = '';
    this.modelName = '';
    this.apiKey = '';
    this.statsHistory = [];
    this.lastStats = null;
    this.pollTimer = null;
  }

  setEngineHub(hub) { this.engineHub = hub; }

  _appendLog(inst, line, stream = 'stdout') {
    const clean = stripAnsi(String(line)).replace(/\r/g, '').trimEnd();
    if (!clean) return;
    for (const sub of clean.split('\n')) {
      if (!sub) continue;
      // Fold Seppia CUDA teardown error storms (hundreds of cudaFree/cudaHostUnregister sticky failures).
      if (/^memory teardown failed:/.test(sub)) {
        inst._teardownCount = (inst._teardownCount || 0) + 1;
        if (inst._teardownCount > 2) {
          if (inst._teardownCount === 3) {
            const notice = { ts: Date.now(), stream, text: '…（后续大量同类 memory teardown failed 析构清理报错已折叠，避免刷屏）', engineId: inst.engineId || '' };
            inst.logs.push(notice);
            this.emit('server-log', notice);
          }
          continue;
        }
      }
      const entry = { ts: Date.now(), stream, text: sub.slice(0, 2000), engineId: inst.engineId || '' };
      inst.logs.push(entry);
      this.emit('server-log', entry);
    }
    if (inst.logs.length > 1500) inst.logs.splice(0, inst.logs.length - 1500);
    if (inst === this._mirrorTarget() || !this.primaryEngineId) this._syncMirror(inst);
  }

  appendLog(line, stream = 'stdout') {
    if (this.primaryEngineId && this.instances.has(this.primaryEngineId)) {
      this._appendLog(this.instances.get(this.primaryEngineId), line, stream);
      return;
    }
    const clean = stripAnsi(String(line)).replace(/\r/g, '').trimEnd();
    if (clean) this.logs.push({ ts: Date.now(), stream, text: clean });
  }

  _mirrorTarget() {
    if (this.primaryEngineId && this.instances.has(this.primaryEngineId)) return this.instances.get(this.primaryEngineId);
    return this.instances.values().next().value || null;
  }

  _syncMirror(inst) {
    if (!inst) return;
    this.child = inst.child;
    this.state = inst.state;
    this.ready = inst.ready;
    this.lastError = inst.lastError;
    this.baseUrl = inst.baseUrl;
    this.pid = inst.pid;
    this.startedAt = inst.startedAt;
    this.logs = inst.logs;
    this.commandPreview = inst.commandPreview;
    this.modelName = inst.modelName;
    this.apiKey = inst.apiKey;
    this.lastStats = inst.lastStats;
    this.pollTimer = inst.pollTimer;
  }

  _statusOf(inst, engineId) {
    return {
      engineId: inst.engineId || engineId || this.store.get().activeEngineId || 'seppia',
      state: inst.state,
      ready: inst.ready,
      pid: inst.pid,
      startedAt: inst.startedAt,
      baseUrl: inst.baseUrl,
      lastError: inst.lastError,
      commandPreview: inst.commandPreview,
      modelName: inst.modelName,
      hasLogs: (inst.logs || []).length,
      detached: Boolean(inst.detached)
    };
  }

  getStatus(engineId) {
    if (engineId) {
      const inst = this.instances.get(engineId);
      if (inst) return this._statusOf(inst, engineId);
      return {
        engineId, state: 'stopped', ready: false, pid: 0, startedAt: 0,
        baseUrl: '', lastError: '', commandPreview: '', modelName: '', hasLogs: 0, detached: false
      };
    }
    return {
      engineId: this.primaryEngineId || this.store.get().activeEngineId || 'seppia',
      state: this.state,
      ready: this.ready,
      pid: this.pid,
      startedAt: this.startedAt,
      baseUrl: this.baseUrl,
      lastError: this.lastError,
      commandPreview: this.commandPreview,
      modelName: this.modelName,
      hasLogs: this.logs.length
    };
  }

  getAllStatus() {
    const out = {};
    for (const [id, inst] of this.instances) out[id] = this._statusOf(inst, id);
    return out;
  }

  getLogs(engineId) {
    if (engineId && this.instances.has(engineId)) {
      return this.instances.get(engineId).logs.slice(-400).map(l => l.text).join('\n');
    }
    if (!engineId && this.primaryEngineId && this.instances.has(this.primaryEngineId)) {
      return this.instances.get(this.primaryEngineId).logs.slice(-400).map(l => l.text).join('\n');
    }
    return this.logs.slice(-400).map(l => l.text).join('\n');
  }

  getFullLogText(engineId) {
    const inst = this.instances.get(engineId);
    return inst ? inst.logs.map(l => l.text).join('\n') : '';
  }

  _publishFailure(inst, reason) {
    if (inst.state !== 'stopped' && inst.state !== 'stopping') inst.state = 'error';
    inst.ready = false;
    if (reason) inst.lastError = String(reason).slice(0, 320);
    this._clearInstTimers(inst);
    if (this.primaryEngineId === inst.engineId) this._syncMirror(inst);
    this.emit('server-status', { ...this.getStatus(inst.engineId), all: this.getAllStatus() });
    this.emit('server-failed', { engineId: inst.engineId, lastError: inst.lastError, state: inst.state, ts: Date.now() });
  }

  _bestErrorLine(inst) {
    const recent = (inst.logs || []).slice(-120).filter(l => l && l.stream !== 'warn' && !String(l.text || '').startsWith('⚠'));
    const clean = t => !/^(启动命令:|.*is installed\.?$)/.test(t);
    const stderrLines = recent.filter(l => l.stream === 'stderr' && !/^(引擎异常退出|引擎在就绪前提前退出|执行引擎停止命令)/.test(l.text) && clean(l.text)).map(l => l.text);
    const kwRe = /error|failed|failure|could not|cannot|unable to|missing|Traceback|CUDA|out of memory|fatal|exception|refused|occupied|not found|invalid|no longer|belongs to|not a strata/i;
    const scrub = t => String(t).replace(/\bno\s+errors?\b/ig, '').replace(/\b0\s+errors?\b/ig, '').replace(/\b0\s+failed\b/ig, '');
    const notTeardown = t => !/^memory teardown failed:/.test(t) && !t.startsWith('…（后续大量同类 memory teardown') && !RECOVERABLE_STRATA_LOG_RE.test(t) && !/^strata (serve: (prompt|decode|conversation|checkpoint|suffix)|verify:)/.test(t);
    const stderrKw = stderrLines.filter(t => kwRe.test(scrub(t)) && notTeardown(t));
    if (stderrKw.length) return stderrKw[stderrKw.length - 1].slice(0, 200);
    const cleanStderr = stderrLines.filter(notTeardown);
    if (cleanStderr.length) return cleanStderr[cleanStderr.length - 1].slice(0, 200);
    const kwLines = recent.map(l => l.text).filter(t => kwRe.test(scrub(t)) && clean(t) && notTeardown(t));
    if (kwLines.length) return kwLines[kwLines.length - 1].slice(0, 200);
    if ((inst._teardownCount || 0) > 0 || stderrLines.some(t => /^memory teardown failed:/.test(t))) {
      return 'Seppia/引擎在显存布局提交后崩溃并触发 CUDA 非法内存访问（memory teardown failed / cudaErrorIllegalAddress，共 ' + Math.max(1, inst._teardownCount || 0) + ' 条析构清理报错；保留原参数干净重启通常可恢复）';
    }
    return '';
  }

  resolveModelFor(cfg, id, modelId) {
    const adapter = getAdapter(id);
    if (modelId) {
      const m = cfg.models.find(x => x.id === modelId);
      if (m) return m;
    }
    const usable = (m) => m && !m.missing && adapter.modelFormats.includes(m.format) && compatibleWithEngine(m, id);
    const active = cfg.models.find(x => x.id === cfg.activeModelId);
    if (usable(active)) return active;
    return cfg.models.find(x => usable(x)) || cfg.models.find(x => adapter.modelFormats.includes(x.format)) || null;
  }

  resolveExePath(cfg, id, launch = null) {
    if (this.engineHub) return this.engineHub.resolveExe(cfg, id, launch);
    const ecfg = getEngineConfig(cfg, id);
    return ecfg.binaryPath || (this.envManager && this.envManager.getBinaryPath ? this.envManager.getBinaryPath() : '');
  }

  previewCommand(engineIdOrOpts) {
    const opts = typeof engineIdOrOpts === 'string' ? { engineId: engineIdOrOpts } : (engineIdOrOpts || {});
    const id = opts.engineId || this.store.get().activeEngineId || 'seppia';
    const cfg = this.store.get();
    const adapter = getAdapter(id);
    const model = opts.modelId ? (cfg.models.find(m => m.id === opts.modelId) || null) : this.resolveModelFor(cfg, id);
    const baseLaunch = getLaunchForEngine(cfg, id);
    const rawLaunch = opts.launch ? { ...baseLaunch, ...opts.launch } : baseLaunch;
    const launch = enrichLaunchWithSidecars(id, rawLaunch, model);
    const fallbackBin = adapter.binaryNames.find(n => process.platform === 'win32' ? n.endsWith('.exe') : !n.endsWith('.exe')) || adapter.binaryNames[0] || 'engine';
    const exePath = this.resolveExePath(cfg, id, launch)
      || (process.platform === 'win32' ? 'C:\\engines\\' + id + '\\' + fallbackBin : '/path/to/' + id + '/' + fallbackBin);
    try {
      const built = adapter.buildCommand({
        exePath,
        model: model || {
          path: (process.platform === 'win32' ? 'D:\\models\\model.' : '/path/to/models/model.') + (adapter.modelFormats[0] || 'gguf'),
          family: 'generic',
          format: adapter.modelFormats[0]
        },
        launch,
        hw: this._lastHw || null,
        ecfg: getEngineConfig(cfg, id),
        serverCfg: cfg,
        strataRoute: opts.strataRoute || null,
        allowMissing: true,
        runtimeDir: path.join(this.store.dataDir, 'run-configs')
      });
      return {
        ok: true, engineId: id, command: built.commandPreview, warnings: built.warnings || [],
        modelPath: model ? model.path : '', modelFormat: model ? model.format : '',
        baseUrl: built.baseUrl || ''
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  setLastHardware(hw) {
    this._lastHw = hw;
  }

  async start(options = {}) {
    const cfg0 = this.store.get();
    const id = options.engineId || cfg0.activeEngineId || 'seppia';
    const adapter = getAdapter(id);

    const existing = this.instances.get(id);
    if (existing && (existing.state === 'running' || existing.state === 'starting')) {
      throw new Error(`${adapter.name} 引擎服务已在运行中，请先停止当前服务。`);
    }
    if (existing && existing.child && existing.pid) {
      try {
        if (process.platform === 'win32') await new Promise(r => execFile('taskkill.exe', ['/pid', String(existing.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => r()));
      } catch (_) {}
    }

    if (options.launchOverrides) {
      this.store.updateEngineLaunch(id, options.launchOverrides);
    }
    const prevLogs = existing ? existing.logs : [];
    const inst = {
      engineId: id,
      adapter,
      child: null,
      state: 'starting',
      ready: false,
      lastError: '',
      baseUrl: '',
      pid: 0,
      startedAt: Date.now(),
      startupTimeoutMs: Number(options.startupTimeoutMs) > 10000 ? Number(options.startupTimeoutMs) : 600000,
      logs: prevLogs.length ? prevLogs.concat([{ ts: Date.now(), stream: 'stdout', text: '—— 重新启动尝试 ——', engineId: id }]) : [],
      commandPreview: '',
      modelName: '',
      modelPath: '',
      apiKey: '',
      lastStats: null,
      pollTimer: null,
      exe: '',
      cwd: '',
      port: 0,
      detached: Boolean(adapter.detachedLaunch),
      stopping: false,
      strataSlug: '',
      strataReadState: {},
      strataFatalAt: 0,
      strataFatalMsg: '',
      strataScanning: false
    };
    this.instances.set(id, inst);
    this.primaryEngineId = id;

    let built = null;
    const cfg = this.store.get();
    try {
      const model = this.resolveModelFor(cfg, id, options.modelId || options.activeModelId);
      if (!model) throw new Error(`尚未选择与 ${adapter.name} 兼容的模型（支持格式：${adapter.modelFormats.join(', ')}）。`);
      if (!adapter.modelFormats.includes(model.format)) {
        throw new Error(`${adapter.name} 不支持 ${model.format} 格式模型（支持：${adapter.modelFormats.join(', ')}）`);
      }

      const integrityErr = modelIntegrityError(model, id);
      if (integrityErr) throw new Error(integrityErr);

      const launch = enrichLaunchWithSidecars(id, getLaunchForEngine(cfg, id), model);
      const exePath = this.resolveExePath(cfg, id, launch);
      inst.port = Number(launch.port) || Number(adapter.defaultPort) || 0;
      let hwForBuild = this._lastHw;
      try {
        const live = await getLiveGpuStats();
        if (live && live.length && this._lastHw && Array.isArray(this._lastHw.gpus)) {
          hwForBuild = Object.assign({}, this._lastHw, {
            gpus: this._lastHw.gpus.map(g => {
              const l = live.find(x => x.index === g.index);
              return l ? Object.assign({}, g, { vramFreeMiB: l.vramFreeMiB, vramUsedMiB: l.vramUsedMiB }) : g;
            })
          });
        }
      } catch (_) {}
      built = adapter.buildCommand({
        exePath,
        model,
        launch,
        hw: hwForBuild,
        ecfg: getEngineConfig(cfg, id),
        serverCfg: cfg,
        strataRoute: options.strataRoute || null,
        runtimeDir: path.join(this.store.dataDir, 'run-configs')
      });

      inst.baseUrl = built.baseUrl || `${launch.host === '0.0.0.0' ? '127.0.0.1' : (launch.host || '127.0.0.1')}:${launch.port || adapter.defaultPort}`;
      inst.commandPreview = built.commandPreview;
      inst.modelName = model.name;
      inst.modelId = model.id || '';
      inst.modelPath = model.path;
      inst.apiKey = launch.apiKey || '';
      inst.exe = built.exe;
      inst.cwd = built.cwd;
      inst.detached = Boolean(built.detached || adapter.detachedLaunch);
    } catch (err) {
      inst.state = 'error';
      inst.lastError = err.message || String(err);
      this._appendLog(inst, '启动前检查未通过: ' + inst.lastError, 'stderr');
      this._publishFailure(inst, inst.lastError);
      throw err;
    }
    if (!inst.baseUrl.startsWith('http')) inst.baseUrl = 'http://' + inst.baseUrl;
    if (!inst.port) { try { inst.port = Number(new URL(inst.baseUrl).port) || 0; } catch (_) {} }

    this.instances.set(id, inst);
    this.primaryEngineId = id;
    this._syncMirror(inst);

    for (const w of (built.warnings || [])) this._appendLog(inst, '⚠ ' + w, 'warn');
    this._appendLog(inst, '启动命令: ' + built.commandPreview);
    if (built.cwd) this._appendLog(inst, '工作目录: ' + built.cwd);
    this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });

    const env = { ...process.env, ...(built.env || {}), NO_COLOR: '1' };
    if (cfg.network && cfg.network.hfToken) env.HF_TOKEN = cfg.network.hfToken;

    const wrapped = shellWrap(built.exe, built.args);
    const child = spawn(wrapped.exe, wrapped.args, {
      cwd: built.cwd || undefined,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(wrapped.windowsVerbatimArguments)
    });
    inst.child = child;
    inst.pid = child.pid;
    if (this.primaryEngineId === id) this._syncMirror(inst);

    let bufOut = '';
    let bufErr = '';
    const onData = (buf, which) => {
      const text = buf.toString('utf8');
      if (which === 'out') {
        bufOut += text;
        const lines = bufOut.split('\n');
        bufOut = lines.pop();
        lines.forEach(l => this._appendLog(inst, l, 'stdout'));
      } else {
        bufErr += text;
        const lines = bufErr.split('\n');
        bufErr = lines.pop();
        lines.forEach(l => this._appendLog(inst, l, 'stderr'));
      }
    };
    child.stdout.on('data', d => onData(d, 'out'));
    child.stderr.on('data', d => onData(d, 'err'));

    child.on('error', (err) => {
      inst.state = 'error';
      inst.child = null;
      inst.pid = 0;
      inst.ready = false;
      this._appendLog(inst, '进程启动失败: ' + err.message, 'stderr');
      this._publishFailure(inst, `进程无法启动: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      if (bufOut) this._appendLog(inst, bufOut, 'stdout');
      if (bufErr) this._appendLog(inst, bufErr, 'stderr');
      if (inst.stopping || inst.state === 'stopping' || (code === 0 && !(inst.state === 'starting' && !inst.detached))) {
        if (inst.detached && !inst.stopping && inst.state !== 'stopping' && code === 0 && (inst.state === 'starting' || inst.state === 'running')) {
          const wasRunning = inst.state === 'running';
          inst.child = null;
          inst.pid = 0;
          this._appendLog(inst, wasRunning
            ? '启动器已退出 (exit 0)，后台模型服务保持运行中...'
            : '启动器已转入后台运行（--no-tui 模式），继续等待模型服务就绪...');
          this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });
          return;
        }
        inst.state = 'stopped';
        this._appendLog(inst, `服务已停止 (exit ${code})`);
        inst.child = null;
        inst.pid = 0;
        inst.ready = false;
        this._clearInstTimers(inst);
        if (this.primaryEngineId === id) this._syncMirror(inst);
        this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });
      } else {
        inst.child = null;
        inst.pid = 0;
        inst.ready = false;
        inst.state = 'error';
        const hint = this._bestErrorLine(inst);
        const msg = code === 0
          ? '引擎在就绪前提前退出 (exit 0)'
          : `引擎异常退出 (exit code ${code}${signal ? ', ' + signal : ''})`;
        this._appendLog(inst, `${msg}。${hint ? '错误线索: ' + hint : '可点击「一键自检并修复」自动诊断。'}`, 'stderr');
        this._publishFailure(inst, hint ? `${msg}：${hint}` : msg);
      }
    });

    this._startInstPolling(inst);
    return this.getStatus(id);
  }

  _startInstPolling(inst) {
    this._clearInstTimers(inst);
    const adapter = inst.adapter;
    inst.pollTimer = setInterval(async () => {
      if (inst.state !== 'starting' && inst.state !== 'running') return;
      if (!inst.ready && inst.state === 'starting' && Date.now() - inst.startedAt > (inst.startupTimeoutMs || 600000)) {
        inst.state = 'error';
        const mins = Math.max(1, Math.round((inst.startupTimeoutMs || 600000) / 60000));
        this._appendLog(inst, `模型启动超时：超过 ${mins} 分钟健康检查仍未就绪，可点击「一键自检并修复」。`, 'stderr');
        this._publishFailure(inst, `模型启动超时（超过 ${mins} 分钟未完成加载，健康检查未通过）`);
        return;
      }
      try {
        const paths = adapter.healthPaths || ['/health'];
        let readyHit = false;
        for (const hp of paths) {
          const r = await httpGetJson(`${inst.baseUrl}${hp}`, 2000, inst.apiKey);
          if (adapter.healthCheck(r.status || (r.ok ? 200 : 0), r.json, r.text)) { readyHit = true; break; }
        }
        if (readyHit && !inst.ready) {
          inst.ready = true;
          inst.state = 'running';
          inst.missedHealth = 0;
          this._appendLog(inst, '模型服务已就绪，可开始对话！');
          if (this.primaryEngineId === inst.engineId) this._syncMirror(inst);
          this.emit('server-status', { ...this.getStatus(inst.engineId), all: this.getAllStatus() });
        } else if (readyHit) {
          inst.missedHealth = 0;
        } else if (inst.ready && inst.detached) {
          inst.missedHealth = (inst.missedHealth || 0) + 1;
          if (inst.missedHealth >= 8 && !inst.stopping) {
            this._appendLog(inst, '后台模型服务连续 16 秒无法通过健康检查，判定后台引擎已退出或失去响应。', 'stderr');
            inst.state = 'error';
            inst.missedHealth = 0;
            this._publishFailure(inst, '后台模型服务已停止响应（进程可能已退出），可点击「一键自检并修复」。');
            return;
          }
        }

        if (inst.detached || inst.engineId === 'strata') {
          await this._pollStrataBackground(inst);
          if (inst.state === 'error') return;
        }

        let engineStats = null;
        if (inst.ready && adapter.statsPath) {
          const st = await httpGetJson(`${inst.baseUrl}${adapter.statsPath}`, 2000, inst.apiKey);
          if (st.ok) engineStats = st.json;
        }
        const gpuStats = await getLiveGpuStats();
        const payload = {
          ts: Date.now(),
          engineId: inst.engineId,
          ready: inst.ready,
          uptimeSec: Math.round((Date.now() - inst.startedAt) / 1000),
          gpu: gpuStats,
          seppia: inst.engineId === 'seppia' ? engineStats : null,
          engineStats
        };
        inst.lastStats = payload;
        if (this.primaryEngineId === inst.engineId) this._syncMirror(inst);
        this.emit('telemetry', payload);
      } catch (_) {}
    }, 2000);
    if (inst.pollTimer.unref) inst.pollTimer.unref();
  }

  _clearInstTimers(inst) {
    if (inst.pollTimer) clearInterval(inst.pollTimer);
    inst.pollTimer = null;
  }

  clearTimers() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const inst of this.instances.values()) this._clearInstTimers(inst);
  }

  _portBusy(port, host = '127.0.0.1') {
    return new Promise((resolve) => {
      if (!port) return resolve(false);
      const srv = net.createServer();
      srv.unref();
      let doneFlag = false;
      const finish = (busy) => { if (!doneFlag) { doneFlag = true; try { srv.close(); } catch (_) {} resolve(busy); } };
      srv.once('error', () => finish(true));
      try { srv.listen(Number(port), host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1', () => finish(false)); } catch (_) { finish(true); }
    });
  }

  _strataDirs() {
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      return {
        launch: process.env.STRATA_LAUNCH_DIR || path.join(local, 'Strata', 'launch'),
        runtime: process.env.STRATA_RUNTIME_DIR || path.join(local, 'Strata', 'runtime')
      };
    }
    // Strata on Linux follows XDG state dir (~/.local/state/strata), not LOCALAPPDATA.
    const stateRoot = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
    const base = process.env.STRATA_STATE_DIR || path.join(stateRoot, 'strata');
    return {
      launch: process.env.STRATA_LAUNCH_DIR || path.join(base, 'launch'),
      runtime: process.env.STRATA_RUNTIME_DIR || path.join(base, 'runtime')
    };
  }

  _findStrataProfile(inst) {
    const { launch } = this._strataDirs();
    if (!launch || !fs.existsSync(launch)) return null;
    if (inst.strataSlug) {
      try {
        const p = path.join(launch, inst.strataSlug + '.json');
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (Number(j.port) === Number(inst.port)) return { slug: inst.strataSlug, cfg: j };
      } catch (_) {}
    }
    let best = null;
    let names = [];
    try { names = fs.readdirSync(launch).filter(n => n.endsWith('.json') && !/\.(choices|tune)\.json$/.test(n)); } catch (_) { return null; }
    for (const n of names) {
      const full = path.join(launch, n);
      try {
        const st = fs.statSync(full);
        if (inst.startedAt && st.mtimeMs < inst.startedAt - 30000) continue;
        const j = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (Number(j.port) !== Number(inst.port)) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { slug: n.slice(0, -5), cfg: j, mtimeMs: st.mtimeMs };
      } catch (_) {}
    }
    return best;
  }

  _readLogIncremental(inst, filePath, cutoffMs) {
    if (!filePath) return [];
    let st;
    try { st = fs.statSync(filePath); } catch (_) { return []; }
    let rs = inst.strataReadState[filePath];
    if (!rs) {
      rs = { off: st.mtimeMs >= cutoffMs ? 0 : st.size, rest: '' };
      inst.strataReadState[filePath] = rs;
    }
    if (st.size < rs.off) { rs.off = 0; rs.rest = ''; }
    if (st.size <= rs.off) return [];
    const start = Math.max(rs.off, st.size - 131072);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buf, 0, len, start);
    } catch (_) { return []; } finally { if (fd !== null) try { fs.closeSync(fd); } catch (_) {} }
    rs.off = st.size;
    const text = rs.rest + buf.toString('utf8');
    const lines = text.split('\n');
    rs.rest = lines.pop() || '';
    if (rs.rest.length > 4000) { lines.push(rs.rest); rs.rest = ''; }
    return lines.map(l => l.replace(/\r/g, '').trimEnd()).filter(Boolean).slice(-200);
  }

  async _pollStrataBackground(inst) {
    if (inst.strataScanning || inst.stopping || inst.state === 'stopped') return;
    inst.strataScanning = true;
    try {
      const prof = this._findStrataProfile(inst);
      if (!prof) return;
      inst.strataSlug = prof.slug;
      const dirs = this._strataDirs();
      const cutoff = (inst.startedAt || 0) - 10000;
      const files = [
        prof.cfg.log || path.join(dirs.launch, prof.slug + '.engine.log'),
        dirs.runtime ? path.join(dirs.runtime, `launch-${prof.slug}.server.log`) : '',
        dirs.runtime ? path.join(dirs.runtime, `launch-${prof.slug}.host.log`) : ''
      ];
      const freshLines = [];
      const errLineRe = /error|out of memory|traceback|failed|exception|invalid value|cannot |could not |is not free|refused|belongs to/i;
      const scrubNoErr = s => String(s).replace(/\bno\s+errors?\b/ig, '').replace(/\b0\s+errors?\b/ig, '');
      for (const f of files) {
        const lines = this._readLogIncremental(inst, f, cutoff);
        for (const l of lines) {
          if (/^\[strata\] answering: \d+ of max \d+ tokens/.test(l)) continue;
          // Known recoverable Strata messages must stay stdout (never coloured as fatal errors).
          const benign = RECOVERABLE_STRATA_LOG_RE.test(l);
          this._appendLog(inst, l, (!benign && errLineRe.test(scrubNoErr(l))) ? 'stderr' : 'stdout');
          if (!benign) freshLines.push(l);
        }
      }
      if (inst.state === 'starting' && !inst.ready) {
        // Only explicit terminal failures trigger early abort. Generic "out of memory" / "failed to allocate"
        // also appear in recoverable arena-pinning fallbacks that load fine afterwards.
        const fatalRe = /(?:^|\s)ERR\s|no model passed its checks|invalid value|could not bind|is not free|address already in use|Traceback \(most recent call last\)|exited with (?:code|status)|\[strata\] stopped|engine exited before it was ready|requests at once do not fit|This engine is too old|not a model size Strata knows|unsupported toolchain|The saved launch at .* belongs to/i;
        const progressRe = /still starting|experts loaded|filling the GPU|almost ready|ready: http|conversation copy stream ready|strata verify: captured/i;
        if (freshLines.some(l => progressRe.test(l)) && inst.strataFatalAt) inst.strataFatalAt = 0;
        const hit = freshLines.filter(l => fatalRe.test(l)).slice(-1)[0];
        if (hit && !inst.strataFatalAt) { inst.strataFatalAt = Date.now(); inst.strataFatalMsg = hit; }
        if (inst.strataFatalAt && Date.now() - inst.strataFatalAt >= 15000) {
          const r = await httpGetJson(`${inst.baseUrl}/health`, 1500, inst.apiKey);
          if (!r.ok) {
            inst.state = 'error';
            this._appendLog(inst, '检测到 Strata 后台引擎启动失败，停止等待: ' + inst.strataFatalMsg, 'stderr');
            this._publishFailure(inst, 'Strata 后台引擎启动失败：' + String(inst.strataFatalMsg || '').slice(0, 220));
          } else {
            inst.strataFatalAt = 0;
          }
        }
      }
    } catch (_) {
    } finally {
      inst.strataScanning = false;
    }
  }

  async stop(engineId) {
    const id = engineId || this.primaryEngineId || this.store.get().activeEngineId || 'seppia';
    const inst = this.instances.get(id);
    const cfgNow = this.store.get();
    const exeForStop = (inst && inst.exe) || this.resolveExePath(cfgNow, id);
    const cwdForStop = (inst && inst.cwd) || (exeForStop ? path.dirname(exeForStop) : undefined);
    const logLine = (m, stream = 'stdout') => { if (inst) this._appendLog(inst, m, stream); else this.appendLog(m, stream); };

    if (inst) {
      inst.stopping = true;
      inst.state = 'stopping';
      this._clearInstTimers(inst);
      if (this.primaryEngineId === id) this._syncMirror(inst);
      this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });
    }

    // Strata 托管后台服务：按 profile 精准停止，绝不无差别 --stop 停掉机器上所有 strata launch
    if (id === 'strata' && exeForStop && fs.existsSync(exeForStop)) {
      const cfgL = getLaunchForEngine(cfgNow, 'strata');
      const port = (inst && inst.port) || Number(cfgL.port) || 8080;
      // 临时 --custom-label 运行配置不是 saved preset，--preset 停不掉；按端口精准停止只影响本实例。
      const args = ['launch', '--stop', '--port', String(port)];
      logLine('执行引擎停止命令: ' + args.join(' '));
      const r = await execWithOpts(exeForStop, args, { cwd: cwdForStop, timeout: 60000 });
      if (r && r.ok === false) {
        logLine('Strata 按端口停止返回非零: ' + String(r.stderr || r.stdout || '').slice(0, 200), 'stderr');
        let slug = inst && inst.strataSlug;
        if (!slug) {
          try { slug = (this._findStrataProfile({ port, strataSlug: '', startedAt: 0 }) || {}).slug || ''; } catch (_) {}
        }
        if (slug) {
          const alt = ['launch', '--stop', '--preset', slug];
          logLine('尝试按 profile 名称停止: ' + alt.join(' '));
          await execWithOpts(exeForStop, alt, { cwd: cwdForStop, timeout: 60000 });
        }
      }
    } else if (inst && inst.adapter.stopArgs && exeForStop) {
      logLine('执行引擎停止命令: ' + inst.adapter.stopArgs.join(' '));
      await execWithOpts(exeForStop, inst.adapter.stopArgs, { cwd: cwdForStop, timeout: 20000 });
    }

    const pid = inst ? (inst.child ? inst.child.pid : inst.pid) : 0;
    if (pid && process.platform === 'win32') {
      await new Promise((resolve) => {
        execFile('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, () => resolve());
      });
    } else if (inst && inst.child) {
      try { inst.child.kill('SIGTERM'); } catch (_) {}
    }

    if (inst) {
      const port = inst.port || (() => { try { return Number(new URL(inst.baseUrl).port) || 0; } catch (_) { return 0; } })();
      const deadline = Date.now() + (id === 'strata' ? 25000 : 10000);
      while (Date.now() < deadline) {
        const busy = port ? await this._portBusy(port) : false;
        if (!busy && (inst.state === 'stopped' || !inst.child)) break;
        await new Promise(r => setTimeout(r, 300));
      }
      if (port && await this._portBusy(port) && id === 'strata' && exeForStop) {
        logLine(`端口 ${port} 仍未释放，再执行一次 Strata 按端口停止...`);
        await execWithOpts(exeForStop, ['launch', '--stop', '--port', String(port)], { cwd: cwdForStop, timeout: 45000 }).catch(() => {});
      }
      if (port && await this._portBusy(port)) logLine(`提示：停止后端口 ${port} 仍被占用，若重启报端口占用可让自检换端口。`, 'stderr');
      inst.child = null;
      inst.pid = 0;
      inst.state = 'stopped';
      inst.ready = false;
      inst.strataFatalAt = 0;
      this._clearInstTimers(inst);
      if (this.primaryEngineId === id) this._syncMirror(inst);
      this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });
    } else {
      this.state = 'stopped';
      this.ready = false;
      this.child = null;
      this.pid = 0;
      this.emit('server-status', { ...this.getStatus(id), all: this.getAllStatus() });
    }
    return { ok: true };
  }

  async stopAll() {
    for (const [id, inst] of this.instances) {
      if (inst.state === 'running' || inst.state === 'starting') await this.stop(id);
    }
    this.state = 'stopped';
    this.ready = false;
    this.child = null;
    this.pid = 0;
  }

  async testChat({ engineId, message = '你好，请用一句话介绍一下你自己。', maxTokens = 256, temperature = 0.7 } = {}) {
    let ready = this.ready;
    let baseUrl = this.baseUrl;
    let modelName = this.modelName;
    let apiKey = this.apiKey;
    if (engineId && this.instances.has(engineId)) {
      const inst = this.instances.get(engineId);
      ready = inst.ready;
      baseUrl = inst.baseUrl;
      modelName = inst.modelName;
      apiKey = inst.apiKey;
    }
    if (!ready || !baseUrl) throw new Error('服务尚未就绪，请等待模型加载完成。');
    // Strata 等托管引擎对外暴露的模型 ID 常与本地文件名不同，直接拿本地文件名请求会 404 model_not_found。
    // 发送前优先对齐 /v1/models 返回的实际服务模型 ID（找不到该名称时取第一个已加载模型）。
    let effectiveModel = modelName || 'model';
    try {
      const mres = await httpGetJson(`${baseUrl}/v1/models`, 4000, apiKey);
      const list = mres && mres.json && Array.isArray(mres.json.data) ? mres.json.data : [];
      const ids = list.map(x => x && x.id).filter(Boolean);
      if (ids.length && !ids.includes(effectiveModel)) effectiveModel = ids[0];
    } catch (_) {}
    const url = new URL(`${baseUrl}/v1/chat/completions`);
    const payload = JSON.stringify({
      model: effectiveModel,
      messages: [{ role: 'user', content: message }],
      max_tokens: Math.min(4096, Math.max(16, Number(maxTokens) || 256)),
      temperature: Number(temperature),
      stream: true,
      stream_options: { include_usage: true }
    });

    return new Promise((resolve, reject) => {
      const started = Date.now();
      let ttftMs = 0;
      let fullText = '';
      let completionTokens = 0;
      let promptTokens = 0;
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        timeout: 300000
      }, (res) => {
        if (res.statusCode !== 200) {
          let errBody = '';
          res.on('data', c => errBody += c);
          res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${errBody.slice(0, 500)}`)));
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('data:')) continue;
            const dataStr = t.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const j = JSON.parse(dataStr);
              const delta = j.choices && j.choices[0] && j.choices[0].delta;
              const piece = delta ? (delta.content || delta.reasoning_content || '') : '';
              if (piece && !ttftMs) ttftMs = Date.now() - started;
              fullText += piece;
              if (j.usage) {
                completionTokens = j.usage.completion_tokens || completionTokens;
                promptTokens = j.usage.prompt_tokens || promptTokens;
              }
            } catch (_) {}
          }
        });
        res.on('end', () => {
          const totalMs = Date.now() - started;
          const decodeMs = Math.max(1, totalMs - ttftMs);
          const estTokens = completionTokens || Math.ceil(fullText.length / 2.5);
          const tps = completionTokens ? (completionTokens / (decodeMs / 1000)) : null;
          resolve({
            text: fullText,
            ttftMs,
            totalMs,
            completionTokens,
            promptTokens,
            tokensPerSec: tps ? +tps.toFixed(1) : null,
            approxTokens: estTokens
          });
        });
      });
      req.on('error', (e) => reject(e));
      req.on('timeout', () => { req.destroy(new Error('测试请求超时')); });
      req.write(payload);
      req.end();
    });
  }

  async shutdown() {
    await this.stopAll();
  }
}

module.exports = { ServerManager };
