'use strict';
/**
 * Samsung Tizen TV adapter for the shared web UI.
 *
 * - Discovery: ONVIF device-service probing over HTTP (XHR is cross-origin enabled by
 *   <access origin="*"> in config.xml; Tizen web apps cannot open raw UDP/TCP sockets).
 * - Live view: Samsung AVPlay (native RTSP / H.264 / H.265 player).
 * - USB cameras: getUserMedia (privilege http://tizen.org/privilege/mediacapture).
 */
const { startApp } = require('../../../packages/web-ui/src/app');
const { CameraFinder, createAbort } = require('../../../packages/core/src/finder');
const { createHttpClient } = require('../../../packages/core/src/http');
const { withCredentials } = require('../../../packages/core/src/vendors');
const { base64Encode } = require('../../../packages/core/src/hash');
const { isIPv4, netmaskFromPrefix } = require('../../../packages/core/src/subnet');

/* ------------------------------ HTTP transport ------------------------------ */
function parseHeaders(raw) {
  const out = {};
  String(raw || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const i = line.indexOf(':');
      if (i <= 0) return;
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      out[k] = out[k] === undefined ? v : [].concat(out[k], v);
    });
  return out;
}

function xhrTransport({ url, method, headers, body, timeout, binary }) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method || 'GET', url, true);
    x.timeout = timeout || 5000;
    if (binary) x.responseType = 'arraybuffer';
    Object.keys(headers || {}).forEach((k) => {
      if (/^content-length$/i.test(k)) return;
      try {
        x.setRequestHeader(k, headers[k]);
      } catch (e) {
        /* forbidden header */
      }
    });
    x.onload = () =>
      resolve({
        status: x.status,
        headers: parseHeaders(x.getAllResponseHeaders()),
        body: binary ? '' : x.responseText,
        data: binary ? new Uint8Array(x.response || new ArrayBuffer(0)) : null,
      });
    x.onerror = () => reject(Object.assign(new Error('Network error'), { code: 'NETWORK' }));
    x.ontimeout = () => reject(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' }));
    x.send(body == null ? null : body);
  });
}

/* --------------------------- network interfaces --------------------------- */
function systemInfo(prop) {
  return new Promise((resolve) => {
    try {
      window.tizen.systeminfo.getPropertyValue(prop, resolve, () => resolve(null));
    } catch (e) {
      resolve(null);
    }
  });
}

function webrtcLocalIp() {
  return new Promise((resolve) => {
    const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
    if (!RTC) {
      resolve(null);
      return;
    }
    const pc = new RTC({ iceServers: [] });
    const done = (ip) => {
      try {
        pc.close();
      } catch (e) {
        /* ignore */
      }
      resolve(ip);
    };
    pc.createDataChannel('x');
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      const m = /(\d+\.\d+\.\d+\.\d+)/.exec(e.candidate.candidate);
      if (m && !m[1].startsWith('0.')) done(m[1]);
    };
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => done(null));
    setTimeout(() => done(null), 2000);
  });
}

async function getInterfaces() {
  const out = [];
  try {
    if (window.webapis && window.webapis.network) {
      const ip = window.webapis.network.getIp();
      const mask = window.webapis.network.getSubnetMask();
      if (isIPv4(ip)) out.push({ name: 'tv', address: ip, netmask: isIPv4(mask) ? mask : '255.255.255.0' });
    }
  } catch (e) {
    /* webapis not available */
  }
  if (!out.length && window.tizen && window.tizen.systeminfo) {
    for (const prop of ['ETHERNET_NETWORK', 'WIFI_NETWORK']) {
      const info = await systemInfo(prop);
      if (info && isIPv4(info.ipAddress)) {
        out.push({ name: prop === 'WIFI_NETWORK' ? 'wlan' : 'eth', address: info.ipAddress, netmask: isIPv4(info.subnetMask) ? info.subnetMask : netmaskFromPrefix(24) });
        break;
      }
    }
  }
  if (!out.length) {
    const ip = await webrtcLocalIp();
    if (ip) out.push({ name: 'webrtc', address: ip, netmask: '255.255.255.0' });
  }
  return out;
}

/* ---------------------------------- AVPlay ---------------------------------- */
class AvPlayer {
  constructor({ container, url, snapshotUrl, creds, onStats, onError, onPlaying }) {
    this.container = container;
    this.url = url;
    this.snapshotUrl = snapshotUrl;
    this.creds = creds;
    this.onStats = onStats;
    this.onError = onError;
    this.onPlaying = onPlaying;
    this.stats = { player: 'Samsung AVPlay (native RTSP)' };
    this.obj = null;
    this.timer = null;
    this.stopped = false;
  }

  get av() {
    return window.webapis && window.webapis.avplay;
  }

  start() {
    const av = this.av;
    if (!av) return Promise.reject(new Error('Samsung AVPlay is not available on this device'));
    document.body.classList.add('avplay-active');
    this.obj = document.createElement('object');
    this.obj.type = 'application/avplayer';
    this.obj.className = 'avplayer';
    this.container.appendChild(this.obj);
    try {
      av.stop();
      av.close();
    } catch (e) {
      /* no previous session */
    }
    return new Promise((resolve, reject) => {
      try {
        av.open(this.url);
        av.setListener({
          onbufferingstart: () => {},
          onbufferingcomplete: () => {
            if (this.onPlaying) this.onPlaying();
          },
          onstreamcompleted: () => this._fail(new Error('Stream ended')),
          onerror: (type) => this._fail(new Error(`Player error: ${type}`)),
          onevent: () => {},
          oncurrentplaytime: () => {},
        });
        try {
          av.setTimeoutForBuffering(10);
        } catch (e) {
          /* optional API */
        }
        av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
        this.resize();
        av.prepareAsync(
          () => {
            if (this.stopped) return;
            av.play();
            this._collectStats();
            this.timer = setInterval(() => this._collectStats(), 2000);
            this.playing = true;
            resolve(this);
          },
          (err) => reject(new Error(`Cannot open stream (${(err && err.name) || err})`)),
        );
      } catch (e) {
        reject(e);
      }
    });
  }

  resize() {
    if (!this.av || !this.container) return;
    const r = this.container.getBoundingClientRect();
    const scale = 1920 / (window.innerWidth || 1920);
    try {
      this.av.setDisplayRect(Math.round(r.left * scale), Math.round(r.top * scale), Math.round(r.width * scale), Math.round(r.height * scale));
    } catch (e) {
      /* invalid state while closing */
    }
  }

  _collectStats() {
    try {
      const tracks = this.av.getCurrentStreamInfo ? this.av.getCurrentStreamInfo() : this.av.getTotalTrackInfo();
      const video = (tracks || []).find((t) => t.type === 'VIDEO');
      if (video) {
        const info = JSON.parse(video.extra_info || '{}');
        this.stats.width = parseInt(info.Width, 10) || undefined;
        this.stats.height = parseInt(info.Height, 10) || undefined;
        this.stats.encoding = info.fourCC || '';
        this.stats.bitrateKbps = info.Bit_rate ? Math.round(parseInt(info.Bit_rate, 10) / 1000) : undefined;
        if (this.onStats) this.onStats(Object.assign({}, this.stats));
      }
    } catch (e) {
      /* stream info not ready */
    }
  }

  _fail(e) {
    if (!this.stopped && this.onError) this.onError(e);
  }

  async snapshot() {
    if (!this.snapshotUrl) throw new Error('This camera has no snapshot URL (ONVIF GetSnapshotUri)');
    const client = createHttpClient((o) => xhrTransport(Object.assign({}, o, { binary: true })));
    const res = await client.request({ url: this.snapshotUrl, timeout: 8000 }, this.creds);
    if (res.status !== 200) throw new Error(`Snapshot request failed (HTTP ${res.status})`);
    const type = String(res.headers['content-type'] || 'image/jpeg').split(';')[0];
    return `data:${type};base64,${base64Encode(res.data)}`;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    try {
      this.av.stop();
      this.av.close();
    } catch (e) {
      /* already closed */
    }
    if (this.obj && this.obj.parentNode) this.obj.parentNode.removeChild(this.obj);
    document.body.classList.remove('avplay-active');
  }
}

/* --------------------------------- adapter --------------------------------- */
const platform = { name: 'tizen', transport: xhrTransport, getInterfaces };
const finder = new CameraFinder(platform, { concurrency: 24, httpTimeout: 1800 });

function registerKeys() {
  try {
    const keys = ['MediaPlayPause', 'MediaPlay', 'MediaStop', 'ColorF0Red'];
    keys.forEach((k) => window.tizen.tvinputdevice.registerKey(k));
  } catch (e) {
    /* not on a TV */
  }
}

const adapter = {
  id: 'tizen',
  name: 'Samsung Tizen TV',
  hint: 'RETURN = previous screen.',
  backKeyCodes: [10009],

  async init() {
    registerKeys();
    const ifs = await getInterfaces();
    if (ifs.length) this.name = `Samsung Tizen TV · ${ifs.map((i) => i.address).join(', ')}`;
  },

  discover({ onCamera, onProgress }) {
    const signal = createAbort();
    const done = finder.discover({ signal, onCamera, onProgress });
    return { done, cancel: () => signal.abort() };
  },

  getDetails: (camera, creds) => finder.getDetails(camera, creds),
  addManual: (info) => finder.addManual(info),
  preferStream: (streams) => streams[0],

  startIpStream({ stream, creds, container, onStats, onError, onPlaying }) {
    const player = new AvPlayer({
      container,
      url: withCredentials(stream.url, creds.username, creds.password),
      snapshotUrl: stream.snapshotUrl,
      creds,
      onStats,
      onError,
      onPlaying,
    });
    return player.start().catch((e) => {
      player.stop();
      throw e;
    });
  },

  exit() {
    try {
      window.tizen.application.getCurrentApplication().exit();
    } catch (e) {
      window.close();
    }
  },
};

startApp(adapter);

module.exports = { xhrTransport, getInterfaces, AvPlayer };
