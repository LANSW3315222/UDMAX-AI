'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const IS_WINDOWS = process.platform === 'win32';
const APP_DIR_NAME = IS_WINDOWS ? 'UDMAX' : 'udmax';
const LOCAL_APPDATA = IS_WINDOWS
  ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
  : (process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));

const DEFAULT_ENGINE_CONFIGS = {
  llamacpp: {
    installDir: path.join(LOCAL_APPDATA, APP_DIR_NAME, 'engines', 'llamacpp'),
    binaryPath: '',
    version: 'latest',
    variant: 'auto', // auto | cuda13 | cuda12 | vulkan | cpu
    installedVersion: '',
    versionDir: '',
    versions: []
  },
  strata: {
    installDir: path.join(LOCAL_APPDATA, APP_DIR_NAME, 'engines', 'strata'),
    binaryPath: '',
    version: 'latest',
    variant: 'control',
    installedVersion: '',
    versionDir: '',
    versions: []
  },
  basalt: {
    installDir: path.join(LOCAL_APPDATA, APP_DIR_NAME, 'engines', 'basalt'),
    binaryPath: '',
    version: 'latest',
    variant: 'auto',
    installedVersion: '',
    versionDir: '',
    versions: []
  }
};

const DEFAULT_CONFIG = {
  targetOs: IS_WINDOWS ? 'windows' : 'ubuntu',
  activeEngineId: 'seppia',
  systemVersion: {
    windowsProfile: 'auto',
    ubuntuVersion: '24.04',
    ubuntuMode: 'native',
    wslDistro: ''
  },
  network: {
    useSystemProxy: true,
    proxyUrl: '',
    githubMirror: '',
    githubMirrors: '',
    autoMirrorSwitch: true,
    stallTimeoutSec: 20,
    githubToken: '',
    modelSource: 'modelscope',
    hfToken: '',
    pypiMirror: ''
  },
  engine: {
    installDir: path.join(LOCAL_APPDATA, APP_DIR_NAME, 'engines', 'seppia'),
    cudaVariant: 'auto',
    version: 'latest',
    binaryPath: '',
    versionDir: '',
    installedVersion: '',
    versions: [],
    modelsPresetEnabled: false
  },
  engines: DEFAULT_ENGINE_CONFIGS,
  modelStoreDir: path.join(os.homedir(), '.udmax', 'models'),
  scanDirs: [],
  models: [],
  activeModelId: '',
  launch: {
    profile: 'auto',
    host: '127.0.0.1',
    port: 8003,
    ctx: '8192',
    kvQuant: '',
    denseQuant: '',
    vramBudget: 'auto',
    kvGrow: true,
    kvHostBudget: 'auto',
    kvDisk: 'off',
    kvDiskBudget: '16gb',
    embedHost: 'auto',
    vision: 'auto',
    visionPathOverride: '',
    drafter: 'auto',
    drafterPath: '',
    draftTokens: '',
    minConfidence: '',
    maxBatch: 'auto',
    prefillChunk: '',
    spillMode: 'auto',
    lang: 'zh-CN',
    apiKey: '',
    zdr: false,
    temperature: '',
    topP: '',
    topK: '',
    repeatPenalty: '',
    defaultEffort: '',
    thinkingMaxTokens: '',
    device: '',
    gpuIds: '',
    extraArgs: ''
  },
  engineLaunch: {
    llamacpp: {
      host: '127.0.0.1',
      port: 8081,
      ctx: '8192',
      gpuLayers: '99',
      kvK: 'q8_0',
      kvV: 'q8_0',
      flashAttn: 'auto',
      threads: 0,
      ubatchSize: '',
      batchSize: '',
      parallel: -1,
      device: '',
      gpuIds: '',
      variant: 'auto',
      mmprojPath: '',
      vision: 'auto',
      mmprojOffload: true,
      apiKey: '',
      temperature: '',
      topP: '',
      topK: '',
      jinja: true,
      metrics: true,
      extraArgs: ''
    },
    strata: {
      host: '127.0.0.1',
      port: 8080,
      context: '256k',
      kv: 'int8',
      vision: 'auto',
      parallel: 1,
      gpu: '',
      gpuIds: '',
      mtp: 'off',
      tune: 'skip',
      vramReserveMib: '',
      apiKey: '',
      dataDir: '',
      strataFamily: 'auto',
      modelSize: 'auto',
      strataEngineBuild: 'auto',
      strataBackendBuild: 'auto',
      strataAutoInstallEngine: true,
      drafting: 'auto',
      splitEngine: 'auto',
      restartExisting: true,
      backend: 'auto',
      ple: 'auto',
      effort: 'auto',
      enginePath: '',
      extraArgs: ''
    },
    basalt: {
      host: '127.0.0.1',
      port: 8084,
      kv: 'nvfp4',
      maxContext: 262144,
      vision: 'off',
      maxRunning: '',
      gpu: '',
      gpuIds: '',
      gpuMode: '',
      vramReserveMib: '',
      kvResident: '',
      residentExperts: true,
      spec: '',
      apiKey: '',
      temperature: '',
      topP: '',
      extraArgs: ''
    }
  }
};

const ENGINE_IDS = ['seppia', 'llamacpp', 'strata', 'basalt'];

function deepMerge(base, extra) {
  if (Array.isArray(base)) return Array.isArray(extra) ? extra : base.slice();
  if (base && typeof base === 'object') {
    const out = { ...base };
    if (extra && typeof extra === 'object') {
      for (const k of Object.keys(extra)) {
        if (Object.prototype.hasOwnProperty.call(base, k)) {
          out[k] = deepMerge(base[k], extra[k]);
        } else {
          out[k] = extra[k];
        }
      }
    }
    return out;
  }
  return extra !== undefined ? extra : base;
}

function getEngineConfig(cfg, engineId) {
  const id = engineId || cfg.activeEngineId || 'seppia';
  if (id === 'seppia') return cfg.engine;
  return cfg.engines[id] || DEFAULT_ENGINE_CONFIGS[id] || cfg.engine;
}

function getLaunchForEngine(cfg, engineId) {
  const id = engineId || cfg.activeEngineId || 'seppia';
  if (id === 'seppia') return cfg.launch;
  return deepMerge(DEFAULT_CONFIG.engineLaunch[id] || {}, (cfg.engineLaunch && cfg.engineLaunch[id]) || {});
}

class ConfigStore {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(os.homedir(), '.udmax');
    this.file = path.join(this.dataDir, 'config.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.data = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        return deepMerge(DEFAULT_CONFIG, raw);
      }
    } catch (e) {
      try { fs.copyFileSync(this.file, this.file + '.bak'); } catch (_) {}
    }
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }

  get() {
    return this.data;
  }

  update(patch) {
    this.data = deepMerge(this.data, patch);
    if (patch && patch.engines && patch.engines.seppia) {
      // never mirror engines.seppia because seppia canonical config is cfg.engine
      delete this.data.engines.seppia;
    }
    this.save();
    return this.data;
  }

  updateEngine(engineId, enginePatch) {
    if (engineId === 'seppia') {
      this.update({ engine: enginePatch });
    } else {
      this.update({ engines: { [engineId]: enginePatch } });
    }
    return getEngineConfig(this.data, engineId);
  }

  updateEngineLaunch(engineId, launchPatch) {
    if (engineId === 'seppia') {
      this.update({ launch: launchPatch });
    } else {
      this.update({ engineLaunch: { [engineId]: launchPatch } });
    }
    return getLaunchForEngine(this.data, engineId);
  }

  replace(next) {
    this.data = deepMerge(DEFAULT_CONFIG, next);
    this.save();
    return this.data;
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { ConfigStore, DEFAULT_CONFIG, DEFAULT_ENGINE_CONFIGS, deepMerge, getEngineConfig, getLaunchForEngine, ENGINE_IDS };
