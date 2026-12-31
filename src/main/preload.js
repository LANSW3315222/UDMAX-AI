'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const api = {
  invoke: async (action, payload = {}) => {
    const res = await ipcRenderer.invoke('udmax:invoke', { action, payload });
    if (res && typeof res === 'object' && Object.prototype.hasOwnProperty.call(res, 'ok')) {
      if (!res.ok) throw new Error(res.error || '操作失败');
      return res.result;
    }
    return res;
  },
  onEvent: (callback) => {
    const handler = (_event, msg) => callback(msg);
    ipcRenderer.on('udmax:push', handler);
    return () => ipcRenderer.removeListener('udmax:push', handler);
  },
  platform: process.platform
};

contextBridge.exposeInMainWorld('udmaxBridge', api);
contextBridge.exposeInMainWorld('seppiaBridge', api);
