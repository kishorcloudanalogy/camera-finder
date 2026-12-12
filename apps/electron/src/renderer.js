'use strict';
/** Electron renderer: platform adapter for the shared web UI. */
const { startApp, mseStream } = require('../../../packages/web-ui/src/app');

const native = window.cameraFinderNative;
let counter = 0;

const adapter = {
  id: 'electron',
  name: navigator.userAgent.indexOf('Mac') !== -1 ? 'macOS desktop' : navigator.userAgent.indexOf('Windows') !== -1 ? 'Windows desktop' : 'Desktop',
  hint: 'Esc / Backspace = back.',
  backKeyCodes: [],

  async init() {
    const info = await native.platform();
    this.name = `${info.os === 'darwin' ? 'macOS' : info.os === 'win32' ? 'Windows' : info.os} · ${info.interfaces.map((i) => i.address).join(', ') || 'offline'}`;
  },

  discover({ onCamera, onProgress }) {
    const scanId = 'scan-' + ++counter;
    const done = native.discover(scanId, (msg) => {
      if (msg.type === 'camera') onCamera(msg.camera);
      else if (msg.type === 'progress') onProgress(msg.progress);
    });
    return { done, cancel: () => native.cancelScan(scanId) };
  },

  getDetails: (camera, creds) => native.getDetails(camera, creds),
  addManual: (info) => native.addManual(info),

  startIpStream({ stream, creds, container, onStats, onError, onPlaying }) {
    const id = 'stream-' + ++counter;
    const { ready } = mseStream({
      container,
      onStats,
      onError,
      onPlaying,
      start: async (sink) => {
        const res = await native.startStream(id, { url: stream.url, username: creds.username, password: creds.password }, (msg) => {
          if (msg.type === 'init') sink.init(msg.info);
          else if (msg.type === 'segment') sink.segment(msg.data);
          else if (msg.type === 'stats') sink.stats(msg.stats);
          else if (msg.type === 'error') sink.error(msg.error);
        });
        if (res && res.error) {
          native.stopStream(id);
          throw Object.assign(new Error(res.error.message), { code: res.error.code });
        }
        return () => native.stopStream(id);
      },
    });
    return ready;
  },

  saveSnapshot: (dataUrl, name) => native.saveSnapshot(dataUrl, name),
  copyText: (text) => native.copyText(text),
};

startApp(adapter);
