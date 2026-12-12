'use strict';
/** Secure bridge between the renderer (web UI) and the main process. */
const { contextBridge, ipcRenderer } = require('electron');

const scanListeners = new Map();
const streamListeners = new Map();

ipcRenderer.on('cf:scan-event', (event, msg) => {
  const fn = scanListeners.get(msg.scanId);
  if (fn) fn(msg);
});
ipcRenderer.on('cf:stream', (event, msg) => {
  const fn = streamListeners.get(msg.id);
  if (fn) fn(msg);
});

contextBridge.exposeInMainWorld('cameraFinderNative', {
  platform: () => ipcRenderer.invoke('cf:platform'),
  discover: (scanId, onEvent) => {
    scanListeners.set(scanId, onEvent);
    return ipcRenderer.invoke('cf:discover', scanId).finally(() => scanListeners.delete(scanId));
  },
  cancelScan: (scanId) => ipcRenderer.invoke('cf:cancel-scan', scanId),
  getDetails: (camera, creds) => ipcRenderer.invoke('cf:details', camera, creds),
  addManual: (info) => ipcRenderer.invoke('cf:add-manual', info),
  startStream: (id, opts, onEvent) => {
    streamListeners.set(id, onEvent);
    return ipcRenderer.invoke('cf:stream-start', id, opts);
  },
  stopStream: (id) => {
    streamListeners.delete(id);
    return ipcRenderer.invoke('cf:stream-stop', id);
  },
  saveSnapshot: (dataUrl, name) => ipcRenderer.invoke('cf:save-snapshot', dataUrl, name),
  copyText: (text) => ipcRenderer.invoke('cf:copy', text),
});
