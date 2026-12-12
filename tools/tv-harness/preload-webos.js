'use strict';
/** Emulates webOS's PalmServiceBridge (Luna bus) on top of Electron IPC. */
const { ipcRenderer } = require('electron');

const callbacks = {};
let seq = 0;
ipcRenderer.on('luna:response', (event, { token, payload }) => {
  const cb = callbacks[token];
  if (cb) cb(payload);
});

class PalmServiceBridge {
  constructor() {
    this.token = 'tok-' + ++seq;
    this.onservicecallback = null;
  }
  call(uri, params) {
    callbacks[this.token] = (payload) => this.onservicecallback && this.onservicecallback(payload);
    ipcRenderer.send('luna:call', { token: this.token, uri, params: JSON.parse(params || '{}') });
  }
  cancel() {
    delete callbacks[this.token];
    ipcRenderer.send('luna:cancel', { token: this.token });
  }
}

window.PalmServiceBridge = PalmServiceBridge;
window.PalmSystem = { platformBack: () => window.close() };
