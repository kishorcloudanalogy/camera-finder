'use strict';
/**
 * LG webOS TV adapter for the shared web UI.
 * Talks to the bundled JS service (luna://com.camerafinder.app.service) via
 * PalmServiceBridge – the same native bridge webOSTV.js uses.
 */
const { startApp, mseStream } = require('../../../packages/web-ui/src/app');
const { base64Decode, concatBytes } = require('../../../packages/core/src/hash');

const SERVICE = 'luna://com.camerafinder.app.service/';

function lunaCall(uri, params, onResponse) {
  if (typeof window.PalmServiceBridge === 'undefined') {
    onResponse({ returnValue: false, errorText: 'webOS service bridge is not available (run the app on a webOS TV or emulator)' });
    return { cancel() {} };
  }
  const bridge = new window.PalmServiceBridge();
  let cancelled = false;
  bridge.onservicecallback = (msg) => {
    if (cancelled) return;
    let res;
    try {
      res = JSON.parse(msg);
    } catch (e) {
      res = { returnValue: false, errorText: 'Malformed service response' };
    }
    onResponse(res);
  };
  bridge.call(uri, JSON.stringify(params || {}));
  return {
    cancel() {
      if (cancelled) return;
      cancelled = true;
      try {
        bridge.cancel();
      } catch (e) {
        /* ignore */
      }
    },
  };
}

function lunaOnce(method, params) {
  return new Promise((resolve, reject) => {
    const req = lunaCall(SERVICE + method, params, (res) => {
      req.cancel();
      if (res.returnValue === false) reject(Object.assign(new Error(res.errorText || 'Service error'), { code: res.code }));
      else resolve(res);
    });
  });
}

/** Re-assemble chunked base64 payloads sent by the service. */
function chunkCollector(onComplete) {
  const pending = {};
  return (res) => {
    let entry = pending[res.seq];
    if (!entry) entry = pending[res.seq] = { parts: new Array(res.parts), received: 0, extra: null };
    if (res.part === 0) entry.extra = res;
    entry.parts[res.part] = base64Decode(res.data);
    entry.received++;
    if (entry.received === res.parts) {
      delete pending[res.seq];
      onComplete(res.parts === 1 ? entry.parts[0] : concatBytes(entry.parts), entry.extra);
    }
  };
}

const adapter = {
  id: 'webos',
  name: 'LG webOS TV',
  hint: 'BACK = previous screen.',
  backKeyCodes: [461],

  async init() {
    try {
      const res = await lunaOnce('interfaces', {});
      if (res.interfaces && res.interfaces.length) this.name = `LG webOS TV · ${res.interfaces.map((i) => i.address).join(', ')}`;
    } catch (e) {
      this.name = 'LG webOS TV';
    }
  },

  discover({ onCamera, onProgress }) {
    let req;
    const done = new Promise((resolve, reject) => {
      req = lunaCall(SERVICE + 'discover', { subscribe: true }, (res) => {
        if (res.returnValue === false) {
          req.cancel();
          reject(new Error(res.errorText || 'discovery failed'));
          return;
        }
        if (res.event === 'camera') onCamera(res.camera);
        else if (res.event === 'progress') onProgress(res.progress);
        else if (res.event === 'done') {
          req.cancel();
          resolve(res.cameras || []);
        }
      });
    });
    return { done, cancel: () => req && req.cancel() };
  },

  getDetails: (camera, creds) => lunaOnce('getDetails', { camera, creds }).then((r) => r.details),
  addManual: (info) => lunaOnce('addManual', { info }).then((r) => r.camera),

  startIpStream({ stream, creds, container, onStats, onError, onPlaying }) {
    const { ready } = mseStream({
      container,
      onStats,
      onError,
      onPlaying,
      start: (sink) =>
        new Promise((resolve, reject) => {
          let started = false;
          const onInit = chunkCollector((bytes, extra) => sink.init(Object.assign({}, extra.info, { data: bytes })));
          const onSeg = chunkCollector((bytes) => sink.segment(bytes));
          const req = lunaCall(SERVICE + 'stream', { subscribe: true, url: stream.url, username: creds.username, password: creds.password }, (res) => {
            if (res.returnValue === false) {
              req.cancel();
              const e = Object.assign(new Error(res.errorText || 'stream failed'), { code: res.code });
              if (!started) reject(e);
              else sink.error(e);
              return;
            }
            switch (res.event) {
              case 'started':
                started = true;
                resolve(() => req.cancel());
                break;
              case 'init':
                onInit(res);
                break;
              case 'segment':
                onSeg(res);
                break;
              case 'stats':
                sink.stats(res.stats);
                break;
              case 'error':
                req.cancel();
                if (!started) reject(Object.assign(new Error(res.error.message), { code: res.error.code }));
                else sink.error(res.error);
                break;
              default:
                break;
            }
          });
        }),
    });
    return ready;
  },

  exit() {
    if (window.webOSSystem && window.webOSSystem.close) window.webOSSystem.close();
    else if (window.PalmSystem && window.PalmSystem.platformBack) window.PalmSystem.platformBack();
    else window.close();
  },
};

startApp(adapter);
