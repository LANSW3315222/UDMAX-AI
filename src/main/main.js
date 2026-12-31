'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { SeppiaCore } = require('../backend/core');

let mainWindow = null;
let core = null;
let quitting = false;

app.setName('UDMAX');
try {
  const udmaxUserData = process.env.UDMAX_USER_DATA_DIR
    ? path.resolve(process.env.UDMAX_USER_DATA_DIR)
    : path.join(app.getPath('appData'), 'UDMAX');
  app.setPath('userData', udmaxUserData);
} catch (_) {}

async function pickDialog(kind, defaultPath) {
  if (!mainWindow) return '';
  const filtersMap = {
    model: [
      { name: '模型文件 (GGUF / Basalt / Strata / Safetensors)', extensions: ['gguf', 'basalt', 'strata', 'safetensors'] },
      { name: 'GGUF 模型', extensions: ['gguf'] },
      { name: 'Basalt 模型包 (.basalt)', extensions: ['basalt'] },
      { name: 'Strata 模型包 (.strata)', extensions: ['strata'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    zip: [
      { name: '引擎安装压缩包 (zip / tar.gz)', extensions: ['zip', 'gz', 'tgz'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    exe: process.platform === 'win32'
      ? [
        { name: '可执行文件 (*.exe)', extensions: ['exe'] },
        { name: '所有文件', extensions: ['*'] }
      ]
      : [
        { name: '可执行文件（Linux 无后缀二进制，显示全部文件）', extensions: ['*'] }
      ],
    mmproj: [{ name: '视觉投影模型 (mmproj GGUF)', extensions: ['gguf'] }]
  };
  const props = (kind === 'dir') ? ['openDirectory'] : ['openFile'];
  const opts = { properties: props, title: kind === 'dir' ? '选择目录' : '选择文件' };
  if (defaultPath && fs.existsSync(defaultPath)) opts.defaultPath = defaultPath;
  if (filtersMap[kind]) opts.filters = filtersMap[kind];
  const res = await dialog.showOpenDialog(mainWindow, opts);
  return res.canceled || !res.filePaths.length ? '' : res.filePaths[0];
}

function migrateLegacyConfig(dataDir) {
  try {
    const targetCfg = path.join(dataDir, 'config.json');
    if (fs.existsSync(targetCfg)) return;
    const appData = app.getPath('appData');
    const candidates = [
      path.join(app.getPath('userData'), 'seppia-launcher-data', 'config.json'),
      path.join(appData, 'Seppia Studio', 'seppia-launcher-data', 'config.json'),
      path.join(appData, 'seppia-studio-launcher', 'seppia-launcher-data', 'config.json')
    ];
    for (const src of candidates) {
      if (src !== targetCfg && fs.existsSync(src)) {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.copyFileSync(src, targetCfg);
        break;
      }
    }
  } catch (_) {}
}

async function createWindow() {
  const dataDir = path.join(app.getPath('userData'), 'udmax-data');
  migrateLegacyConfig(dataDir);
  core = new SeppiaCore({
    dataDir,
    dialogProvider: pickDialog,
    externalOpener: (url) => shell.openExternal(url)
  });

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 740,
    title: 'UDMAX - 本地聚合推理引擎',
    backgroundColor: '#0b1220',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  core.on('push', (msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('udmax:push', msg);
    }
  });

  ipcMain.handle('udmax:invoke', async (_evt, { action, payload }) => {
    try {
      const result = await core.dispatch(action, payload);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  mainWindow.on('close', (e) => {
    const anyRunning = core && core.serverManager && Object.values(core.serverManager.getAllStatus()).some(s => s.state === 'running' || s.state === 'starting');
    if (!quitting && anyRunning) {
      e.preventDefault();
      quitting = true;
      core.shutdown().finally(() => {
        mainWindow.removeAllListeners('close');
        mainWindow.close();
      });
    }
  });
}

// Single-instance guard: prevent two Electron windows sharing UDMAX_USER_DATA_DIR and overwriting each other's config.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  if (core) core.serverManager.stopAll().catch(() => {});
});
