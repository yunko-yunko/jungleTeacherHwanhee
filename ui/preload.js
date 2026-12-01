'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const invoke = (action, payload) => ipcRenderer.invoke('jungle:command', action, payload);
contextBridge.exposeInMainWorld('jungle', Object.freeze({
  getState: () => invoke('get-state'),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('jungle:state', listener);
    return () => ipcRenderer.removeListener('jungle:state', listener);
  },
  observeCamp: (campId, status, matchKey) => invoke('observe', { campId, status, matchKey }),
  toggleCamp: (campId, matchKey) => invoke('toggle-camp', { campId, matchKey }),
  completeNext: target => invoke('complete-next', target),
  recommendRoute: target => invoke('recommend-route', target),
  updateSettings: settings => invoke('settings', settings),
  setMode: mode => invoke('mode', mode),
  toggleOverlay: () => invoke('toggle-overlay'),
  toggleLock: () => invoke('toggle-lock'),
  closeWindow: () => invoke('close'),
  minimizeWindow: () => invoke('minimize')
}));
