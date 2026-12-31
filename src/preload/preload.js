'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codexResume', {
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('state:update', listener);
    return () => ipcRenderer.removeListener('state:update', listener);
  },
  refresh: () => ipcRenderer.invoke('threads:refresh'),
  setArm: (threadId, armed) => ipcRenderer.invoke('threads:setArm', { threadId, armed }),
  resumeNow: (threadId) => ipcRenderer.invoke('threads:resumeNow', { threadId }),
  stop: (threadId) => ipcRenderer.invoke('threads:stop', { threadId }),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  setCollapsed: (collapsed) => ipcRenderer.invoke('window:setCollapsed', collapsed),
  openLogs: () => ipcRenderer.invoke('app:openLogs'),
  diagnose: () => ipcRenderer.invoke('app:diagnose'),
  quit: () => ipcRenderer.invoke('app:quit'),
});
