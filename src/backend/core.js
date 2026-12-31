'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { ConfigStore, DEFAULT_CONFIG, getEngineConfig, getLaunchForEngine } = require('./configStore');
const { getHardware, getLiveGpuStats } = require('./hardware');
const { EngineHub } = require('./engineHub');
const { ModelManager, kvOptionsForFamily, CATALOG_BY_ENGINE } = require('./modelManager');
const { ServerManager } = require('./serverManager');
const { LaunchDoctor } = require('./launchDoctor');
const { computeHardwareRecommendation } = require('./hardwareRecommend');
const { buildContextPlans } = require('./contextPresets');
const { ModelRadar, listDrives } = require('./modelRadar');
const { probeGithubMirrors } = require('./download');
const { ENGINE_ORDER, getAdapter } = require('./engines/registry');
const {
  STRATA_FAMILIES, FAMILY_MAP, matchStrataFamily, resolveStrataRoute, getCachedStrataRoute,
  getComponentsOverview, componentInstalledInOverview, switchGenericEngine, ensureStrataEngine,
  listCatalogModelSizes, recommendCatalogBuild, STRATA_FAMILY_PREFERRED_SIZE,
  switchEngineBuild, listInstalledEngineBuilds, addLocalEngineBuild, runStrata,
  listStrataComponentPackages, listFeedEnginePackages, installStrataComponentsBatch, importStrataPackageFile
} = require('./strataEngines');

function variantMissingHint(engineId, variant) {
  if (engineId === 'basalt' && variant === 'local-sm75') {
    return '已选用 Basalt Turing 本地版 (local-sm75) 变体，但尚未在 UDMAX 中导入本地编译的 sm_75 二进制。请到「引擎管理 → Basalt → 导入本地引擎 → 选择可执行文件」，选择本地编译产出的 bin/basalt（官方 Ampere/Blackwell 预编译包不能在 2080S 上运行，且该变体不支持在线部署）。';
  }
  if (engineId === 'basalt') {
    return `提示：本机尚未安装 Basalt 变体 ${String(variant).toUpperCase()} 对应的安装包；已记录变体偏好，可在「引擎管理」导入或在线部署对应 Basalt 版本（或使用一键自检修复）。`;
  }
  return `提示：本机尚未安装 ${String(variant).toUpperCase()} 后端的 llama.cpp 二进制；已记录变体偏好，可在「引擎管理」一键在线部署对应版本（或在运行报错时使用一键自检自动安装）`;
}

class SeppiaCore extends EventEmitter {
  constructor(options = {}) {
    super();
    this.store = options.configStore || new ConfigStore(options.dataDir);
    this.dialogProvider = options.dialogProvider || null;
    this.externalOpener = options.externalOpener || defaultExternalOpener;
    const nativeEmit = EventEmitter.prototype.emit.bind(this);
    this.emit = (channel, payload) => nativeEmit('push', { channel, payload });
    this.engineHub = new EngineHub(this.store, this.emit);
    this.envManager = this.engineHub.envManager;
    this.modelManager = new ModelManager(this.store, this.emit);
    this.serverManager = new ServerManager(this.store, this.envManager, this.emit);
    this.serverManager.setEngineHub(this.engineHub);
    this.launchDoctor = new LaunchDoctor({
      store: this.store, serverManager: this.serverManager, engineHub: this.engineHub,
      getHardware: (force) => this.getHardwareCached(force), emit: this.emit,
      startService: (opts) => this.dispatch('server.start', {
        engineId: opts.engineId,
        activeModelId: opts.modelId || undefined,
        modelId: opts.modelId || undefined
      })
    });
    this.engineHub.beforeUninstall = async (engineId) => {
      const st = this.serverManager.getStatus(engineId);
      if (st.state === 'running' || st.state === 'starting') {
        await this.serverManager.stop(engineId);
      }
    };
    this.hwCache = null;
    this.hwCacheAt = 0;
    this._strataOverviewCache = null;
    this._strataOverviewAt = 0;
    this._strataBuildsCache = null;
    this._strataBuildsAt = 0;
    this._strataInstallInFlight = new Map();
    this._strataBatchJob = null;
    this.modelRadar = new ModelRadar({
      modelManager: this.modelManager,
      store: this.store,
      emit: this.emit,
      getHardware: (force) => this.getHardwareCached(force),
      getStrataOverview: async () => {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) return null;
        try { return await this._strataOverview(exePath, false); } catch (_) { return null; }
      },
      getEngineConfigById: (eid) => getEngineConfig(this.store.get(), eid)
    });
  }

  _strataExe(cfg) {
    try { return this.engineHub.resolveExe(cfg || this.store.get(), 'strata') || ''; } catch (_) { return ''; }
  }

  async _strataOverview(exePath, force = false) {
    if (!force && this._strataOverviewCache && Date.now() - this._strataOverviewAt < 15000) return this._strataOverviewCache;
    const ov = await getComponentsOverview(exePath);
    this._strataOverviewCache = ov;
    this._strataOverviewAt = Date.now();
    return ov;
  }

  async _strataEngineBuilds(exePath, force = false) {
    if (!force && this._strataBuildsCache && Date.now() - this._strataBuildsAt < 15000) return this._strataBuildsCache;
    const b = await listInstalledEngineBuilds(exePath);
    this._strataBuildsCache = b;
    this._strataBuildsAt = Date.now();
    return b;
  }

  _invalidateStrataCaches() {
    this._strataOverviewCache = null;
    this._strataOverviewAt = 0;
    this._strataBuildsCache = null;
    this._strataBuildsAt = 0;
  }

  async _applyStrataEngineBuildChoice(exePath, route, launch, emit) {
    const wantBuild = String(launch.strataEngineBuild || 'auto').trim() || 'auto';
    const wantBackend = String(launch.strataBackendBuild || 'auto').trim().toLowerCase() || 'auto';
    if (wantBuild === 'auto' && wantBackend === 'auto') return route;

    const groupKey = route.engineKind === 'shape' ? route.shape : 'generic';
    const builds = await this._strataEngineBuilds(exePath, true);
    const grp = builds.groups.find(g => g.group === groupKey);
    const activeFolder = (builds.activeBuilds[groupKey] && builds.activeBuilds[groupKey].folder) || '';
    const activeItem = grp ? grp.engines.find(e => e.folder === activeFolder) : null;
    const backendOk = (e) => wantBackend === 'auto' || String(e.backend || '').toLowerCase() === wantBackend;

    let targetSpec = '';
    let targetFolder = '';
    if (wantBuild.toLowerCase() === 'newest') {
      if (activeItem && activeItem.newest && backendOk(activeItem)) return route;
      targetSpec = 'newest';
    } else if (wantBuild !== 'auto') {
      const pool = grp ? grp.engines.filter(backendOk) : [];
      const item = pool.find(e => e.folder === wantBuild)
        || pool.find(e => e.folder.startsWith(wantBuild) || e.folder.includes('-' + wantBuild))
        || pool.find(e => e.version === wantBuild);
      if (!item) {
        const inOtherGroup = builds.groups.some(g => g.group !== groupKey && g.engines.some(e => e.folder === wantBuild));
        if (inOtherGroup) {
          emit({ stage: 'switch', percent: 100, message: `所选引擎构建属于其它引擎组，本次 ${groupKey} 路由保持当前激活构建` });
          return route;
        }
        throw new Error(`当前 ${route.engineKind === 'shape' ? route.shape + ' 形状' : '通用'}引擎未安装指定构建 ${wantBuild}${wantBackend !== 'auto' ? '（后端 ' + wantBackend + '）' : ''}，请改用 auto 或先在下方组件卡片安装该版本`);
      }
      if (item.folder === activeFolder) return route;
      targetSpec = item.folder;
      targetFolder = item.folder;
    } else if (wantBackend !== 'auto') {
      const pool = grp ? grp.engines.filter(backendOk) : [];
      const item = pool.find(e => e.active) || pool.find(e => e.newest) || pool[0];
      if (!item) throw new Error(`当前引擎组件没有已安装的后端构建 ${wantBackend}，请保持「引擎后端构建」为 auto`);
      if (item.folder === activeFolder) return route;
      targetSpec = item.folder;
      targetFolder = item.folder;
    }

    const srvState = (() => { try { return this.serverManager.getStatus('strata').state; } catch (_) { return ''; } })();
    if (builds.serving || srvState === 'running' || srvState === 'starting') {
      throw new Error(`Strata 服务正在运行（状态 ${builds.serving ? 'serving' : srvState}），切换引擎构建前请先停止 Strata 服务，或把「引擎构建版本」保持为 auto`);
    }

    emit({ stage: 'switch', percent: 30, message: `正在按启动设置切换 ${groupKey === 'generic' ? '通用主引擎' : groupKey + ' 形状引擎'} 到构建 ${targetSpec}${wantBackend !== 'auto' ? ' (' + wantBackend + ')' : ''}...` });
    await switchEngineBuild(exePath, {
      target: targetSpec, group: groupKey, shape: route.shape,
      backend: wantBackend !== 'auto' ? wantBackend : '', wait: 20
    });
    this._invalidateStrataCaches();
    emit({ stage: 'switch', percent: 95, message: `已切换引擎构建到 ${targetFolder || targetSpec}` });
    route.engineBuildApplied = { group: groupKey, target: targetSpec, folder: targetFolder || targetSpec, backend: wantBackend };
    return route;
  }

  async _strataOverviewWithExtras(exePath, ov) {
    let feedPlan = null, feedPlanError = '';
    try {
      const cfg = this.store.get();
      const hw = this.hwCache || await this.getHardwareCached(false);
      feedPlan = await listFeedEnginePackages({ exePath, store: this.store, hw, config: cfg });
    } catch (e) {
      feedPlanError = (e && e.message) || String(e);
    }
    return Object.assign({}, ov, { families: STRATA_FAMILIES, feedPlan, feedPlanError });
  }

  _installStrataPackage(exePath, desc, { version = '', force = false, checkLatest = false, signal = null, emit = () => {}, hw = null } = {}) {
    const key = `${desc.component}:${version || ''}`;
    if (this._strataInstallInFlight.has(key)) return this._strataInstallInFlight.get(key);
    const route = {
      family: desc.family || 'qwen', modelSize: '', label: desc.label || desc.component, shortLabel: desc.label || desc.component,
      shape: desc.shape || '', component: desc.component, engineKind: desc.engineKind || (desc.shape ? 'shape' : 'generic')
    };
    const p = (async () => {
      const realHw = hw || await this.getHardwareCached(false);
      const cfg = this.store.get();
      return ensureStrataEngine({
        exePath, route, store: this.store, hw: realHw, config: cfg,
        version, force, checkLatest, signal, emit
      });
    })().finally(() => {
      this._strataInstallInFlight.delete(key);
      this._strataOverviewCache = null;
    });
    this._strataInstallInFlight.set(key, p);
    return p;
  }

  async _prepareStrataForLaunch(model, hw, launchOverride = null) {
    const cfg = this.store.get();
    const exePath = this._strataExe(cfg);
    if (!exePath || !model || !getAdapter('strata').modelFormats.includes(model.format)) return null;
    const launch = launchOverride ? Object.assign({}, getLaunchForEngine(cfg, 'strata'), launchOverride) : getLaunchForEngine(cfg, 'strata');
    const route = await resolveStrataRoute({ exePath, model, launch, hw });
    let ov = null;
    try { ov = await this._strataOverview(exePath); } catch (_) {}
    const emit = (p) => this.emit('strata-engine-progress', Object.assign({}, p, { family: route.family, engineKind: route.engineKind }));
    if (ov) {
      const allPkgs = listStrataComponentPackages();
      const needed = [];
      if (!ov.genericUsable) needed.push(allPkgs.find(p => p.component === 'strata-engine'));
      if (route.engineKind === 'shape' && !componentInstalledInOverview(ov, route)) {
        const desc = allPkgs.find(p => p.component === route.component) || {
          component: route.component, shape: route.shape, family: route.family, engineKind: 'shape', label: route.label
        };
        needed.push(desc);
      }
      for (const desc of needed.filter(Boolean)) {
        if (launch.strataAutoInstallEngine === false) {
          throw new Error(`当前模型匹配 ${route.label || route.family}，需要引擎组件 ${desc.component}，但该组件尚未安装且已关闭「启动时自动安装缺失引擎组件」。请在运行页组件卡片手动安装或开启该开关。`);
        }
        emit({ stage: 'start', percent: 0, message: `当前模型 ${model.name || ''} 匹配引擎组件 ${desc.component}，正在自动下载安装...` });
        try {
          await this._installStrataPackage(exePath, desc, { hw, emit: (p) => emit(Object.assign({}, p, { component: desc.component })) });
        } catch (e) {
          throw new Error(`当前模型需要 ${desc.component} 引擎组件，自动下载安装失败：${(e && e.message) || e}（可在「Strata 引擎族与版本组件」卡片中重试或点击一键补齐缺失引擎）`);
        }
      }
      if (needed.length) {
        try { ov = await this._strataOverview(exePath, true); } catch (_) {}
      }
    }
    await this._applyStrataEngineBuildChoice(exePath, route, launch, emit);
    return route;
  }

  async getHardwareCached(force = false) {
    if (!force && this.hwCache && Date.now() - this.hwCacheAt < 20000) return this.hwCache;
    this.hwCache = await getHardware(this.store.get());
    this.hwCacheAt = Date.now();
    this.serverManager.setLastHardware(this.hwCache);
    return this.hwCache;
  }

  openExternal(url) {
    if (!/^https?:\/\//i.test(url)) throw new Error('仅允许打开 http/https 链接');
    this.externalOpener(url);
    return { ok: true };
  }

  async pickPath(kind, defaultPath) {
    if (this.dialogProvider) return this.dialogProvider(kind, defaultPath);
    return '';
  }

  async dispatch(action, payload = {}) {
    switch (action) {
      case 'bootstrap': {
        const cfg = this.store.get();
        const hw = await this.getHardwareCached(true);
        const activeId = cfg.activeEngineId || 'seppia';
        const [engines, engineStatus] = await Promise.all([
          this.engineHub.listStatuses(hw),
          this.engineHub.status(activeId, hw)
        ]);
        const servers = {};
        for (const eid of ENGINE_ORDER) servers[eid] = this.serverManager.getStatus(eid);
        return {
          config: cfg,
          hardware: hw,
          engine: engineStatus,
          engines,
          engineMetas: engines.map(e => e.meta),
          models: this.modelManager.list(),
          server: this.serverManager.getStatus(),
          servers,
          serverAll: this.serverManager.getAllStatus(),
          downloads: this.modelManager.listDownloads(),
          strataFamilies: STRATA_FAMILIES,
          strataModelSizes: Object.fromEntries(STRATA_FAMILIES.map(f => [f.id, listCatalogModelSizes(f.id)])),
          catalog: this.modelManager.getCatalog(activeId),
          catalogs: CATALOG_BY_ENGINE,
          kvOptionsMap: {
            generic: kvOptionsForFamily('generic'),
            qwen4: kvOptionsForFamily('qwen4'),
            inkling2: kvOptionsForFamily('inkling2'),
            nemochonk: kvOptionsForFamily('nemochonk'),
            muse: kvOptionsForFamily('muse')
          }
        };
      }
      case 'config.get':
        return this.store.get();
      case 'network.testMirrors':
        return probeGithubMirrors({ config: this.store.get(), timeoutMs: (payload && payload.timeoutMs) || 10000 });
      case 'config.update':
        return this.store.update(payload || {});
      case 'config.setActiveEngine': {
        const id = payload.engineId || 'seppia';
        getAdapter(id);
        this.store.update({ activeEngineId: id });
        return { ok: true, activeEngineId: id, config: this.store.get() };
      }
      case 'config.setModelStoreDir': {
        const dir = String(payload.dir || '').trim();
        if (!dir) throw new Error('模型保存目录不能为空');
        fs.mkdirSync(dir, { recursive: true });
        this.store.update({ modelStoreDir: dir });
        return { ok: true, modelStoreDir: dir };
      }
      case 'config.resetLaunch': {
        const id = payload.engineId || this.store.get().activeEngineId || 'seppia';
        this.store.updateEngineLaunch(id, DEFAULT_CONFIG.engineLaunch[id] || DEFAULT_CONFIG.launch);
        return getLaunchForEngine(this.store.get(), id);
      }
      case 'hardware.get':
        return this.getHardwareCached(Boolean(payload.force));
      case 'hardware.liveGpu':
        return getLiveGpuStats();

      // Engine lifecycle (multi-engine)
      case 'engine.list':
      case 'engines.list': {
        const hw = this.hwCache || await this.getHardwareCached(false);
        return this.engineHub.listStatuses(hw);
      }
      case 'engine.status':
        return this.engineHub.status(payload.engineId || this.store.get().activeEngineId, this.hwCache);
      case 'engines.checkUpdate':
        return this.engineHub.checkUpdate(payload.engineId, { version: payload.version, variant: payload.variant, hw: this.hwCache });
      case 'engines.releases':
        return this.engineHub.listReleases(payload.engineId, { variant: payload.variant, hw: this.hwCache });
      case 'engines.setActive':
        return this.engineHub.setActive(payload.engineId);
      case 'engines.updateConfig':
        return this.engineHub.updateConfig(payload.engineId, payload.patch || {});
      case 'engines.updateLaunch':
        return { ok: true, launch: this.store.updateEngineLaunch(payload.engineId, payload.launch || {}) };
      case 'engines.switchVersion':
        return this.engineHub.switchVersion(payload);
      case 'engines.uninstall':
        return this.engineHub.uninstall(payload);
      case 'engines.importLocal': {
        let p = payload.path;
        if (!p) {
          const kind = payload.kind === 'dir' ? 'dir' : (payload.kind === 'exe' ? 'exe' : 'zip');
          p = await this.pickPath(kind);
        }
        if (!p) return { ok: false, cancelled: true };
        return this.engineHub.importLocal({
          engineId: payload.engineId, path: p, kind: payload.kind || 'auto',
          version: payload.version || '', inPlace: payload.inPlace
        });
      }
      case 'engines.fetchCublas':
        return this.engineHub.fetchCublas(payload.engineId || 'basalt');
      case 'engines.basaltEnv': {
        const exe = this.engineHub.resolveExe(this.store.get(), 'basalt');
        if (!exe) throw new Error('请先部署或导入 Basalt 引擎');
        return this.engineHub.ensureBasaltEnv(exe, { log: (m) => this.engineHub.log('basalt', 'env', m) });
      }

      // Legacy seppia-specific actions (still supported for any callers)
      case 'engine.deployOnline':
        return this.engineHub.deployOnline({
          engineId: payload.engineId || 'seppia', version: payload.version, variant: payload.variant,
          hw: this.hwCache
        });
      case 'engine.cancelDeploy':
        return this.engineHub.cancelDeploy();
      case 'engine.importZip': {
        const p = payload.path || await this.pickPath('zip');
        if (!p) return { ok: false, cancelled: true };
        return this.engineHub.importLocal({ engineId: payload.engineId || 'seppia', path: p, kind: 'zip' });
      }
      case 'engine.runDoctor':
      case 'engines.runDoctor':
        return this.engineHub.runDoctor(payload.engineId || this.store.get().activeEngineId, payload.modelPath || '');
      case 'engine.planMemory':
        return this.envManager.planMemory(payload.modelPath || '');
      case 'engine.ubuntuScript':
        return { script: this.envManager.buildUbuntuScript() };
      case 'engine.installWsl':
        return this.envManager.installWslUbuntu(payload.distro || '');

      // Models & downloads
      case 'models.list':
        return this.modelManager.list();
      case 'models.addPath': {
        const p = payload.path || await this.pickPath('model');
        if (!p) return { ok: false, cancelled: true };
        const rec = this.modelManager.addLocal(p);
        this.store.update({ activeModelId: rec.id });
        return { ok: true, model: rec, models: this.modelManager.list(), strataMatch: matchStrataFamily(rec) };
      }
      case 'models.scanDir': {
        const p = payload.path || await this.pickPath('dir');
        if (!p) return { ok: false, cancelled: true };
        return this.modelManager.scanDirectory(p);
      }
      case 'models.remove':
        return this.modelManager.removeModel(payload.id);
      case 'models.deleteFiles':
        return this.modelManager.deleteModelFiles(payload);
      case 'models.updateMeta': {
        const m = this.modelManager.updateModelMeta(payload.id, payload.patch || {});
        return { ok: true, model: m, models: this.modelManager.list() };
      }
      case 'models.selectActive':
        this.store.update({ activeModelId: payload.id });
        return { ok: true };
      case 'models.catalog':
        return this.modelManager.getCatalog(payload.engineId || this.store.get().activeEngineId);
      case 'models.browseRepo':
        return this.modelManager.browseRepo(payload.repo || payload.url, { source: payload.source });
      case 'models.searchRepos':
        return this.modelManager.searchRepos(payload.query);
      case 'models.download':
        return this.modelManager.startModelDownload(payload);
      case 'models.listDownloads':
        return this.modelManager.listDownloads();
      case 'models.cancelDownload':
        return this.modelManager.cancelDownload(payload.id, { cleanup: Boolean(payload.cleanup) });
      case 'models.cleanDownload':
        return this.modelManager.cleanDownloadPartials(payload.id);
      case 'models.deleteDownload':
        return this.modelManager.deleteDownloadRecord(payload);

      // Launch & server
      case 'launch.diagnose':
        return this.launchDoctor.diagnose(payload);
      case 'launch.autoRepair':
        return this.launchDoctor.autoRepair(payload);
      case 'launch.contextPlans': {
        const cfg = this.store.get();
        const id = payload.engineId || cfg.activeEngineId || 'strata';
        const adapter = getAdapter(id);
        const hw = await this.getHardwareCached(payload.forceHardware === true);
        const ecfg = getEngineConfig(cfg, id);
        const launch = getLaunchForEngine(cfg, id);
        const model = payload.modelId
          ? (cfg.models.find(x => x.id === payload.modelId) || this.serverManager.resolveModelFor(cfg, id, payload.modelId))
          : this.serverManager.resolveModelFor(cfg, id, payload.modelId);
        return buildContextPlans({
          engineId: id, hw, model, launch, ecfg, adapter,
          gpuIds: payload.gpuIds, customTokens: payload.customTokens
        });
      }
      case 'launch.applyContextPlan': {
        const cfg = this.store.get();
        const id = payload.engineId || cfg.activeEngineId || 'strata';
        const adapter = getAdapter(id);
        const hw = await this.getHardwareCached(payload.forceHardware === true);
        const ecfg = getEngineConfig(cfg, id);
        const launch = getLaunchForEngine(cfg, id);
        const model = payload.modelId
          ? (cfg.models.find(x => x.id === payload.modelId) || this.serverManager.resolveModelFor(cfg, id, payload.modelId))
          : this.serverManager.resolveModelFor(cfg, id, payload.modelId);
        const plans = buildContextPlans({
          engineId: id, hw, model, launch, ecfg, adapter,
          gpuIds: payload.gpuIds, customTokens: payload.customTokens
        });
        if (!plans.ok) throw new Error(plans.error || '上下文推荐方案计算失败');
        const selected = payload.key === 'custom'
          ? plans.customOption
          : plans.options.find(o => o.key === payload.key);
        if (!selected) throw new Error('未找到所选的上下文方案，请重新选择');
        const appliedPatch = Object.assign({}, selected.patch);
        if (plans.gpuIds) {
          appliedPatch.gpuIds = String(plans.gpuIds);
          appliedPatch.device = String(plans.gpu.index);
          appliedPatch.gpu = String(plans.gpuIds);
        }
        this.store.updateEngineLaunch(id, appliedPatch);
        if (payload.modelId && cfg.models.some(x => x.id === payload.modelId)) {
          this.store.update({ activeModelId: payload.modelId });
        }
        let variantMissing = false;
        if (selected.variant) {
          const vr = this.engineHub.applyVariantSelection(id, selected.variant);
          variantMissing = !vr.matched;
        }
        const nextCfg = this.store.get();
        const reasons = (selected.reasons || []).concat(selected.notes || []).slice();
        reasons.unshift(`已选择「${selected.label}」上下文档位：${selected.badge || selected.riskLabel}，参考解码 ${selected.speed && selected.speed.decodeTps ? selected.speed.decodeTps + ' t/s' : '视负载而定'}${selected.speed && selected.speed.measured ? '（实测）' : '（估算）'}`);
        if (variantMissing) {
          reasons.push(variantMissingHint(id, selected.variant));
        }
        return {
          ok: true,
          patch: selected.patch,
          selected: {
            key: selected.key, label: selected.label, tokens: selected.tokens,
            badge: selected.badge, riskLevel: selected.riskLevel, riskLabel: selected.riskLabel,
            speed: selected.speed, peakVramGiB: selected.peakVramGiB, paramChips: selected.paramChips
          },
          variant: selected.variant || null,
          variantMissing,
          targetGpuIndex: plans.gpu.index,
          targetGpuName: plans.gpu.name,
          reasons,
          config: nextCfg,
          launch: getLaunchForEngine(nextCfg, id),
          engineConfig: getEngineConfig(nextCfg, id)
        };
      }
      case 'launch.recommendHardware': {
        const cfg = this.store.get();
        const id = payload.engineId || cfg.activeEngineId || 'seppia';
        const adapter = getAdapter(id);
        const hw = await this.getHardwareCached(payload.forceHardware === true);
        const ecfg = getEngineConfig(cfg, id);
        let launch = getLaunchForEngine(cfg, id);
        if (payload.gpuIds !== undefined || payload.targetGpuIndex !== undefined) {
          const gStr = payload.gpuIds !== undefined ? String(payload.gpuIds || '').trim() : String(payload.targetGpuIndex).trim();
          launch = Object.assign({}, launch, { gpuIds: gStr, device: gStr.split(',')[0].trim(), gpu: gStr });
        }
        const model = this.serverManager.resolveModelFor(cfg, id, payload.modelId);
        const rec = computeHardwareRecommendation({ engineId: id, hw, model, launch, ecfg, adapter });
        if (!rec.ok) throw new Error(rec.error || '硬件推荐参数计算失败');
        this.store.updateEngineLaunch(id, rec.patch);
        let variantMissing = false;
        if (rec.variant) {
          const vr = this.engineHub.applyVariantSelection(id, rec.variant);
          variantMissing = !vr.matched;
        }
        const nextCfg = this.store.get();
        const reasonsOut = Array.isArray(rec.reasons) ? rec.reasons.slice() : [];
        if (variantMissing) {
          reasonsOut.push(variantMissingHint(id, rec.variant));
        }
        return {
          ...rec,
          reasons: reasonsOut,
          variantMissing,
          config: nextCfg,
          launch: getLaunchForEngine(nextCfg, id),
          engineConfig: getEngineConfig(nextCfg, id)
        };
      }
      case 'launch.preview': {
        const cfg = this.store.get();
        const id = payload.engineId || cfg.activeEngineId || 'seppia';
        if (payload.launch) this.store.updateEngineLaunch(id, payload.launch);
        const patch = {};
        if (payload.activeModelId !== undefined) patch.activeModelId = payload.activeModelId;
        if (payload.engineId && payload.engineId !== cfg.activeEngineId) patch.activeEngineId = payload.engineId;
        if (Object.keys(patch).length) this.store.update(patch);
        if (payload.hw) this.serverManager.setLastHardware(payload.hw);
        let strataRoute = payload.strataRoute || null;
        if (id === 'strata' && !strataRoute) {
          const cfgNow = this.store.get();
          const model = payload.modelId
            ? (cfgNow.models.find(m => m.id === payload.modelId) || null)
            : this.serverManager.resolveModelFor(cfgNow, 'strata');
          const exePath = this._strataExe(cfgNow);
          if (model && exePath && fs.existsSync(exePath)) {
            try {
              const hw = payload.hw || this.hwCache || null;
              strataRoute = await resolveStrataRoute({ exePath, model, launch: getLaunchForEngine(cfgNow, 'strata'), hw });
            } catch (_) { strataRoute = getCachedStrataRoute(model, getLaunchForEngine(cfgNow, 'strata'), this.hwCache || null); }
          } else if (model) {
            strataRoute = getCachedStrataRoute(model, getLaunchForEngine(cfgNow, 'strata'), this.hwCache || null);
          }
        }
        return this.serverManager.previewCommand({ engineId: id, modelId: payload.modelId, launch: payload.launch, strataRoute });
      }
      case 'strata.components': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先在环境页部署或导入 Strata');
        const ov = await this._strataOverview(exePath, Boolean(payload.force));
        return this._strataOverviewWithExtras(exePath, ov);
      }
      case 'strata.modelBuilds': {
        const cfg = this.store.get();
        const model = (payload.modelId ? cfg.models.find(m => m.id === payload.modelId) : null)
          || (payload.path ? { path: payload.path, name: path.basename(payload.path) } : null)
          || this.serverManager.resolveModelFor(cfg, 'strata')
          || null;
        const m = matchStrataFamily(model || {});
        const explicitFam = payload.family && payload.family !== 'auto' ? String(payload.family) : '';
        const famInfo = FAMILY_MAP.get(explicitFam || m.family) || FAMILY_MAP.get('qwen');
        const sizes = listCatalogModelSizes(famInfo.id);
        const hw = this.hwCache || null;
        const vramGiB = ((hw && hw.gpus) || []).reduce((mx, g) => Math.max(mx, Number(g.vramTotalGiB) || Number(g.vramTotalMiB) / 1024 || 0), 0);
        const rec = recommendCatalogBuild(famInfo.id, m.modelSize || '', { vramGiB });
        return {
          ok: true, family: famInfo.id, label: famInfo.label, shortLabel: famInfo.shortLabel,
          sizes, preferredSize: STRATA_FAMILY_PREFERRED_SIZE[famInfo.id] || sizes[0] || '',
          quantSize: m.modelSize || '', recommendedSize: rec.modelSize, adjusted: rec.adjusted, reason: rec.reason
        };
      }
      case 'strata.engineBuilds': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先在环境页部署或导入 Strata');
        return this._strataEngineBuilds(exePath, Boolean(payload.force));
      }
      case 'strata.switchEngineBuild': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先部署或导入 Strata');
        const group = payload.group || (payload.shape ? payload.shape : 'generic');
        const shape = payload.shape || '';
        const target = payload.target || payload.versionOrFolder || 'newest';
        const emit = (p) => this.emit('strata-engine-progress', Object.assign({ percent: 40, family: payload.family || '' }, p));
        const buildsNow = await this._strataEngineBuilds(exePath, true).catch(() => null);
        if ((buildsNow && buildsNow.serving) || ['running', 'starting'].includes((this.serverManager.getStatus('strata') || {}).state)) {
          if (payload.stopFirst) {
            emit({ stage: 'stop', percent: 10, message: '正在停止 Strata 服务以切换引擎构建...' });
            try { await this.serverManager.stop('strata'); } catch (_) {}
            try { await runStrata(exePath, ['launch', '--stop'], 60000); } catch (_) {}
          } else {
            throw new Error('当前有 Strata 模型正在运行，切换引擎构建前请先停止服务（或勾选停止后切换）');
          }
        }
        emit({ stage: 'switch', percent: 30, message: `正在切换引擎构建到 ${target}（含组件校验）...` });
        const result = await switchEngineBuild(exePath, {
          target, group, shape, backend: payload.backend || '', wait: payload.wait !== undefined ? payload.wait : 20
        });
        this._invalidateStrataCaches();
        const [ov, builds] = await Promise.all([this._strataOverview(exePath, true), this._strataEngineBuilds(exePath, true).catch(() => null)]);
        emit({ stage: 'done', percent: 100, message: `引擎构建已就绪：${target === 'newest' ? '最新正式版 (newest)' : target}` });
        return { ok: true, result, overview: Object.assign({}, ov, { families: STRATA_FAMILIES }), builds };
      }
      case 'strata.addLocalBuild': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先部署或导入 Strata');
        const folder = payload.folder || await this.pickPath('dir');
        if (!folder) return { ok: false, cancelled: true };
        const emit = (p) => this.emit('strata-engine-progress', Object.assign({ percent: 50 }, p));
        emit({ stage: 'install', percent: 10, message: `正在导入本地编译引擎构建并做运行自检：${folder}` });
        const result = await addLocalEngineBuild(exePath, folder, {
          backend: payload.backend || '', wait: payload.wait !== undefined ? payload.wait : 20, force: Boolean(payload.force)
        });
        this._invalidateStrataCaches();
        const [ov, builds] = await Promise.all([this._strataOverview(exePath, true), this._strataEngineBuilds(exePath, true).catch(() => null)]);
        emit({ stage: 'done', percent: 100, message: `本地编译引擎已导入并设为当前通用引擎${result.folder ? '：' + result.folder : ''}` });
        return { ok: true, result, overview: Object.assign({}, ov, { families: STRATA_FAMILIES }), builds };
      }
      case 'strata.matchModel': {
        const cfg = this.store.get();
        const model = (payload.modelId ? cfg.models.find(m => m.id === payload.modelId) : null)
          || this.serverManager.resolveModelFor(cfg, 'strata')
          || cfg.models.find(m => m.id === cfg.activeModelId) || null;
        const launch = Object.assign({}, getLaunchForEngine(cfg, 'strata'), payload.launch || {});
        const exePath = this._strataExe(cfg);
        let route;
        if (exePath && fs.existsSync(exePath) && model) {
          route = await resolveStrataRoute({ exePath, model, launch, useScan: payload.useScan !== false, hw: this.hwCache || null });
        } else {
          route = getCachedStrataRoute(model || {}, launch, this.hwCache || null);
        }
        let installed = null, genericUsable = null;
        if (exePath && fs.existsSync(exePath)) {
          try {
            const ov = await this._strataOverview(exePath, false);
            installed = componentInstalledInOverview(ov, route);
            genericUsable = ov.genericUsable;
          } catch (_) {}
        }
        return {
          ok: true, modelId: model ? model.id : '', modelName: model ? model.name : '',
          family: route.family, modelSize: route.modelSize, quantSize: route.quantSize || '',
          recommendedSize: route.recommendedSize || '', modelSizeReason: route.modelSizeReason || '',
          sizes: route.sizes || listCatalogModelSizes(route.family),
          modelSizeAdjusted: Boolean(route.modelSizeAdjusted), label: route.label, shortLabel: route.shortLabel,
          component: route.component, engineKind: route.engineKind, shape: route.shape,
          route, installed, genericUsable
        };
      }
      case 'strata.selectEngine': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd');
        const r = await switchGenericEngine(exePath, payload.version || 'newest');
        this._invalidateStrataCaches();
        const ov = await this._strataOverview(exePath, true);
        return { ok: true, result: r, overview: Object.assign({}, ov, { families: STRATA_FAMILIES }) };
      }
      case 'strata.installComponent': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先部署或导入 Strata');
        const famId = payload.family || '';
        const info = FAMILY_MAP.get(famId) || STRATA_FAMILIES.find(f => f.component === famId || f.shape === famId);
        if (!info) throw new Error('未知的 Strata 引擎族/组件: ' + famId);
        const desc = listStrataComponentPackages().find(p => p.component === info.component)
          || { component: info.component, family: info.id, shape: info.shape, engineKind: info.engineKind, label: info.label };
        const emit = (p) => this.emit('strata-engine-progress', Object.assign({}, p, { family: info.id, component: desc.component }));
        const result = await this._installStrataPackage(exePath, desc, {
          version: payload.version || '', force: Boolean(payload.force), checkLatest: payload.checkLatest !== false, emit
        });
        const ov = await this._strataOverview(exePath, true);
        return { ok: true, result, overview: await this._strataOverviewWithExtras(exePath, ov) };
      }
      case 'strata.installAllComponents': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先部署或导入 Strata');
        if (this._strataBatchJob && this._strataBatchJob.running) throw new Error('已有批量引擎组件安装任务正在进行中，请等待完成或先取消');
        const onlyMissing = payload.onlyMissing !== false;
        let pkgs = listStrataComponentPackages();
        if (Array.isArray(payload.components) && payload.components.length) {
          const allow = new Set(payload.components.map(String));
          pkgs = pkgs.filter(p => allow.has(p.component));
        }
        if (onlyMissing) {
          const ov = await this._strataOverview(exePath, true);
          pkgs = pkgs.filter(p => {
            if (p.engineKind === 'generic') return !ov.genericUsable;
            const row = (ov.shapes || []).find(s => s.shape === p.shape);
            return !(row && row.installedCount > 0 && row.usable !== false);
          });
        }
        const controller = new AbortController();
        this._strataBatchJob = { running: true, cancelRequested: false, controller, startedAt: Date.now() };
        const hw = await this.getHardwareCached(false);
        const emit = (p) => this.emit('strata-engine-progress', Object.assign({}, p, { component: p.component || '' }));
        try {
          const summary = await installStrataComponentsBatch({
            packages: pkgs,
            emit,
            shouldCancel: () => Boolean(this._strataBatchJob && this._strataBatchJob.cancelRequested),
            installOne: (item, itemEmit) => this._installStrataPackage(exePath, item, {
              force: Boolean(payload.force),
              checkLatest: !payload.force,
              signal: controller.signal,
              emit: itemEmit,
              hw
            })
          });
          this._strataOverviewCache = null;
          let ov = null;
          try { ov = await this._strataOverview(exePath, true); } catch (_) {}
          return Object.assign({}, summary, { overview: ov ? await this._strataOverviewWithExtras(exePath, ov) : null });
        } finally {
          this._strataBatchJob = null;
        }
      }
      case 'strata.importPackageFile': {
        const exePath = this._strataExe();
        if (!exePath || !fs.existsSync(exePath)) throw new Error('未找到 strata.cmd，请先部署或导入 Strata');
        const result = await importStrataPackageFile(exePath, payload.path || '', {
          force: Boolean(payload.force),
          emit: (p) => this.emit('strata-engine-progress', Object.assign({}, p, { source: 'import-file' }))
        });
        this._strataOverviewCache = null;
        const ov = await this._strataOverview(exePath, true);
        return { ok: true, result, overview: await this._strataOverviewWithExtras(exePath, ov) };
      }
      case 'strata.cancelInstallAll': {
        if (this._strataBatchJob && this._strataBatchJob.running) {
          this._strataBatchJob.cancelRequested = true;
          try { this._strataBatchJob.controller.abort(); } catch (_) {}
          return { ok: true, cancelling: true };
        }
        return { ok: true, cancelling: false };
      }
      case 'server.status': {
        const id = payload.engineId || '';
        if (id) {
          const inst = this.serverManager.instances.get(id);
          return { ...this.serverManager.getStatus(id), logs: this.serverManager.getLogs(id), telemetry: inst ? inst.lastStats : null, all: this.serverManager.getAllStatus() };
        }
        const pid = this.serverManager.primaryEngineId;
        return { ...this.serverManager.getStatus(), logs: this.serverManager.getLogs(), telemetry: this.serverManager.lastStats, all: this.serverManager.getAllStatus(), primaryEngineId: pid };
      }
      case 'server.start': {
        const hw = await this.getHardwareCached(false);
        this.serverManager.setLastHardware(hw);
        const cfg = this.store.get();
        const id = payload.engineId || cfg.activeEngineId || 'seppia';
        const patch = {};
        if (payload.activeModelId) patch.activeModelId = payload.activeModelId;
        if (id !== cfg.activeEngineId) patch.activeEngineId = id;
        if (Object.keys(patch).length) this.store.update(patch);
        if (id === 'strata' && payload.launchOverrides) this.store.updateEngineLaunch('strata', payload.launchOverrides);
        let strataRoute = payload.strataRoute || null;
        if (id === 'strata' && !payload.skipStrataPrepare) {
          try {
            const cfgNow = this.store.get();
            const model = payload.activeModelId
              ? (cfgNow.models.find(m => m.id === payload.activeModelId) || this.serverManager.resolveModelFor(cfgNow, 'strata'))
              : this.serverManager.resolveModelFor(cfgNow, 'strata');
            const route = await this._prepareStrataForLaunch(model, hw, payload.launchOverrides || null);
            if (route) strataRoute = route;
          } catch (err) {
            this.emit('strata-engine-progress', { stage: 'error', status: 'error', message: err.message || String(err) });
            throw new Error('Strata 引擎组件准备失败：' + (err.message || String(err)));
          }
        }
        return this.serverManager.start({ ...payload, engineId: id, strataRoute });
      }
      case 'server.stop':
        return this.serverManager.stop(payload.engineId);
      case 'server.logs':
        return this.serverManager.getLogs(payload.engineId);
      case 'server.testChat':
        return this.serverManager.testChat(payload);

      case 'radar.drives':
        return { ok: true, drives: listDrives() };
      case 'radar.startScan':
        return this.modelRadar.startScan({ path: payload.path, maxDepth: payload.maxDepth });
      case 'radar.getStatus':
        return this.modelRadar.getStatus();
      case 'radar.cancelScan':
        return this.modelRadar.cancelScan();
      case 'radar.addModels':
        return this.modelRadar.addModels(payload.paths || []);

      case 'dialog.pick': {
        const p = await this.pickPath(payload.kind || 'model', payload.defaultPath);
        return { path: p };
      }
      case 'app.openExternal':
        return this.openExternal(payload.url);

      default:
        throw new Error('未知操作: ' + action);
    }
  }

  async shutdown() {
    try { this.modelRadar.cancelScan(); } catch (_) {}
    await this.serverManager.shutdown();
  }
}

function defaultExternalOpener(url) {
  if (process.platform === 'win32') {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

module.exports = { SeppiaCore, UdmaxCore: SeppiaCore };
