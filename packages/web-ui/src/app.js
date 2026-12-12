'use strict';
/**
 * Camera Finder web UI shared by LG webOS, Samsung Tizen and Electron (Windows / macOS).
 *
 * Screen 1 – discovery: lists USB cameras and IP cameras (ONVIF / RTSP) as they are found.
 * Screen 2 – viewer, three grids:
 *    [ 1: camera options | 2: camera details | 3: live stream (half of the screen) ]
 *
 * Platform specifics live in an adapter (see README "Adapter contract").
 */
const { h, clear, $ } = require('./dom');
const nav = require('./spatial-nav');
const { UsbPlayer, MsePlayer, listUsbCameras } = require('./players');
const { ipCameraSections, usbCameraSections, fmtBitrate } = require('../../core/src/details');
const { maskUrl, withCredentials } = require('../../core/src/vendors');

const USB_RESOLUTIONS = [
  { label: 'Auto', width: 0, height: 0 },
  { label: '640×480', width: 640, height: 480 },
  { label: '1280×720', width: 1280, height: 720 },
  { label: '1920×1080', width: 1920, height: 1080 },
  { label: '3840×2160', width: 3840, height: 2160 },
];
const USB_FPS = [0, 15, 30, 60];

function storageGet(key, def) {
  try {
    const v = window.localStorage.getItem(key);
    return v ? JSON.parse(v) : def;
  } catch (e) {
    return def;
  }
}
function storageSet(key, val) {
  try {
    window.localStorage.setItem(key, JSON.stringify(val));
  } catch (e) {
    /* storage may be unavailable */
  }
}

/**
 * Run an MSE stream fed by a backend (Electron main process / webOS service).
 * start(sink) must begin streaming and resolve to a stop() function.
 */
function mseStream({ container, start, onStats, onError, onPlaying }) {
  const player = new MsePlayer(container);
  let stopBackend = null;
  let failed = false;
  const fail = (e) => {
    if (failed) return;
    failed = true;
    if (onError) onError(e);
  };
  player.onError = fail;
  player.onPlaying = onPlaying;
  const sink = {
    init(info) {
      try {
        player.init(info);
        Object.assign(player.stats, { encoding: info.encoding, codec: info.codec, profile: info.profile, width: info.width, height: info.height });
      } catch (e) {
        fail(e);
      }
    },
    segment(data) {
      player.append(data);
    },
    stats(s) {
      Object.assign(player.stats, { fps: s.fps, bitrateKbps: s.bitrateKbps, width: s.width || player.stats.width, height: s.height || player.stats.height });
      if (s.transport) Object.assign(player.stats, { tls: !!s.tls, transport: s.transport });
      if (onStats) onStats(Object.assign({}, player.stats));
    },
    error(e) {
      fail(Object.assign(new Error(e.message || String(e)), { code: e.code }));
    },
  };
  const handle = {
    stats: player.stats,
    snapshot: () => player.snapshot(),
    stop() {
      failed = true;
      if (stopBackend) {
        try {
          stopBackend();
        } catch (e) {
          /* ignore */
        }
      }
      player.stop();
    },
  };
  const ready = Promise.resolve()
    .then(() => start(sink))
    .then(
      (stopFn) => {
        stopBackend = stopFn;
        if (failed) stopFn();
        return handle;
      },
      (e) => {
        failed = true;
        player.stop();
        throw e;
      },
    );
  return { handle, ready };
}

class CameraFinderApp {
  constructor(root, adapter) {
    this.root = root;
    this.adapter = adapter;
    this.state = {
      screen: 'list',
      usb: [],
      usbError: '',
      ip: new Map(),
      scanning: false,
      progress: { done: 0, total: 0, message: '' },
      selected: null,
      details: null,
      detailsLoading: false,
      stream: null,
      creds: { username: 'admin', password: '' },
      showPassword: false,
      usbOptions: storageGet('cf.usbOptions', { width: 0, height: 0, frameRate: 0, mirror: false }),
      usbInfo: null,
      stats: null,
      status: '',
      statusKind: 'info',
      manualOpen: false,
      snapshot: null,
      fullscreen: false,
    };
    this.player = null;
    this.scan = null;
    this.toastTimer = null;
  }

  async start() {
    document.body.classList.add('platform-' + this.adapter.id);
    nav.install({ backKeyCodes: this.adapter.backKeyCodes || [], onBack: () => this.back() });
    window.addEventListener('resize', () => this.player && this.player.resize && this.player.resize());
    try {
      if (this.adapter.init) await this.adapter.init();
    } catch (e) {
      this.toast(`Platform initialisation failed: ${e.message}`, 'error');
    }
    this.renderList();
    this.refresh();
  }

  /* ------------------------------ discovery ------------------------------ */

  async refresh() {
    if (this.scan && this.scan.cancel) this.scan.cancel();
    this.state.scanning = true;
    this.state.progress = { done: 0, total: 0, message: 'Looking for cameras…' };
    this.state.ip = new Map();
    this.renderList();
    const usbTask = (this.adapter.listUsbCameras || listUsbCameras)()
      .then((r) => {
        this.state.usb = r.cameras;
        this.state.usbError = r.error || '';
      })
      .catch((e) => {
        this.state.usb = [];
        this.state.usbError = e.message;
      })
      .then(() => this.renderListBody());
    const scan = this.adapter.discover({
      onCamera: (cam) => {
        this.state.ip.set(cam.ip, cam);
        this.renderListBody();
      },
      onProgress: (p) => {
        if (p.phase === 'scan') this.state.progress = { done: p.done, total: p.total, message: p.message };
        else if (p.message) this.state.progress = Object.assign({}, this.state.progress, { message: p.message });
        this.renderProgress();
      },
    });
    this.scan = scan;
    try {
      const cams = await scan.done;
      if (this.scan !== scan) return;
      (cams || []).forEach((c) => this.state.ip.set(c.ip, c));
    } catch (e) {
      this.toast(`Network scan failed: ${e.message}`, 'error');
    }
    await usbTask;
    if (this.scan !== scan) return;
    this.state.scanning = false;
    const n = this.state.ip.size + this.state.usb.length;
    this.state.progress = Object.assign({}, this.state.progress, { message: `Scan complete — ${n} camera${n === 1 ? '' : 's'} found` });
    this.renderList();
  }

  allCameras() {
    return this.state.usb.concat(Array.from(this.state.ip.values()));
  }

  /* -------------------------------- render: list -------------------------------- */

  renderList() {
    if (this.state.screen !== 'list') return;
    const focusKey = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    clear(this.root);
    this.root.appendChild(
      h(
        'div',
        { class: 'screen list-screen' },
        h(
          'header',
          { class: 'topbar' },
          h('div', { class: 'brand' }, h('span', { class: 'logo' }, '◉'), h('div', null, h('h1', null, 'Camera Finder'), h('p', { class: 'sub' }, this.adapter.name))),
          h(
            'div',
            { class: 'actions' },
            h('button', { class: 'btn primary', dataset: { key: 'rescan' }, onclick: () => this.refresh() }, this.state.scanning ? 'Scanning…' : 'Rescan'),
            h('button', { class: 'btn', dataset: { key: 'add' }, onclick: () => this.openManual() }, '+ Add IP camera'),
            this.adapter.exit ? h('button', { class: 'btn ghost', dataset: { key: 'exit' }, onclick: () => this.adapter.exit() }, 'Exit') : null,
          ),
        ),
        h('div', { class: 'progress-wrap', id: 'progress' }),
        h('main', { class: 'list-body', id: 'list-body' }),
        h('footer', { class: 'hint' }, 'Select a camera with the arrow keys / mouse and press OK. ' + (this.adapter.hint || '')),
      ),
    );
    if (this.state.manualOpen) this.root.appendChild(this.manualDialog());
    this.renderProgress();
    this.renderListBody();
    const target = (focusKey && document.querySelector(`[data-key="${focusKey}"]`)) || document.querySelector('.camera-card') || document.querySelector('[data-key="rescan"]');
    nav.focus(target);
  }

  renderProgress() {
    const el = document.getElementById('progress');
    if (!el) return;
    const p = this.state.progress;
    const pct = p.total ? Math.round((p.done / p.total) * 100) : this.state.scanning ? 5 : 100;
    clear(el).appendChild(
      h(
        'div',
        { class: 'progress' + (this.state.scanning ? ' active' : '') },
        h('div', { class: 'bar' }, h('span', { style: { width: pct + '%' } })),
        h('div', { class: 'progress-text' }, p.message || ''),
      ),
    );
  }

  renderListBody() {
    const body = document.getElementById('list-body');
    if (!body || this.state.screen !== 'list') return;
    const focusKey = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const usb = this.state.usb;
    const ips = Array.from(this.state.ip.values()).sort((a, b) => (a.ip > b.ip ? 1 : -1));
    clear(body).appendChild(
      h(
        'div',
        null,
        h('h2', { class: 'section-title' }, `USB cameras (${usb.length})`),
        usb.length
          ? h('div', { class: 'card-grid' }, usb.map((c) => this.cameraCard(c)))
          : h('p', { class: 'empty' }, this.state.usbError || (this.state.scanning ? 'Checking USB ports…' : 'No USB camera connected.')),
        h('h2', { class: 'section-title' }, `IP cameras (${ips.length})`),
        ips.length
          ? h('div', { class: 'card-grid' }, ips.map((c) => this.cameraCard(c)))
          : h('p', { class: 'empty' }, this.state.scanning ? 'Searching the local network (ONVIF WS-Discovery + RTSP/ONVIF port scan)…' : 'No IP camera found. Make sure the camera is on the same network, or add it manually.'),
      ),
    );
    if (focusKey) {
      const el = document.querySelector(`[data-key="${focusKey}"]`);
      if (el) nav.focus(el);
    } else if (!document.activeElement || document.activeElement === document.body) {
      const first = document.querySelector('.camera-card');
      if (first) nav.focus(first);
    }
  }

  cameraCard(c) {
    const isUsb = c.type === 'usb';
    const tags = isUsb ? [c.kind || 'USB'] : [c.onvif ? 'ONVIF' : null, c.rtspPort ? `RTSP :${c.rtspPort}` : null].filter(Boolean);
    const subtitle = isUsb ? c.connection || 'USB' : [c.ip, c.manufacturer || c.vendor, c.model || c.hardware].filter(Boolean).join(' · ');
    return h(
      'div',
      {
        class: 'camera-card focusable' + (isUsb ? ' usb' : ' ip'),
        tabindex: 0,
        role: 'button',
        dataset: { key: 'cam-' + c.id },
        onclick: () => this.select(c),
      },
      h('div', { class: 'card-icon' }, isUsb ? '⌁' : '⌂'),
      h(
        'div',
        { class: 'card-text' },
        h('div', { class: 'card-title' }, c.displayName || c.name || c.ip),
        h('div', { class: 'card-sub' }, subtitle),
        h('div', { class: 'tags' }, tags.map((t) => h('span', { class: 'tag' }, t))),
      ),
    );
  }

  /* ------------------------------ manual add ------------------------------ */

  openManual() {
    this.state.manualOpen = true;
    this.renderList();
    nav.focus(document.getElementById('m-ip'));
  }

  manualDialog() {
    const close = () => {
      this.state.manualOpen = false;
      this.renderList();
    };
    const submit = () => {
      const ip = $('#m-ip').value.trim();
      const rtspUrl = $('#m-rtsp').value.trim();
      const httpPort = $('#m-port').value.trim();
      const name = $('#m-name').value.trim();
      try {
        const cam = this.adapter.addManual({ ip, rtspUrl, httpPort, name });
        Promise.resolve(cam).then((c) => {
          this.state.ip.set(c.ip, c);
          this.state.manualOpen = false;
          this.renderList();
          this.select(c);
        }, (e) => this.toast(e.message, 'error'));
      } catch (e) {
        this.toast(e.message, 'error');
      }
    };
    return h(
      'div',
      { class: 'modal-backdrop' },
      h(
        'div',
        { class: 'modal' },
        h('h2', null, 'Add IP camera'),
        h('p', { class: 'muted' }, 'Enter the camera IP address (ONVIF) or a full RTSP URL.'),
        h('label', null, 'IP address', h('input', { id: 'm-ip', type: 'text', placeholder: '192.168.1.64', dataset: { key: 'm-ip' } })),
        h('label', null, 'ONVIF / HTTP port (optional)', h('input', { id: 'm-port', type: 'text', placeholder: '80', dataset: { key: 'm-port' } })),
        h('label', null, 'RTSP URL (optional)', h('input', { id: 'm-rtsp', type: 'text', placeholder: 'rtsp://user:pass@192.168.1.64:554/stream1', dataset: { key: 'm-rtsp' } })),
        h('label', null, 'Name (optional)', h('input', { id: 'm-name', type: 'text', placeholder: 'Front door', dataset: { key: 'm-name' } })),
        h('div', { class: 'modal-actions' }, h('button', { class: 'btn primary', dataset: { key: 'm-add' }, onclick: submit }, 'Add camera'), h('button', { class: 'btn', dataset: { key: 'm-cancel' }, onclick: close }, 'Cancel')),
      ),
    );
  }

  /* ------------------------------ selection ------------------------------ */

  async select(cam) {
    this.stopPlayer();
    const st = this.state;
    st.screen = 'viewer';
    st.selected = cam;
    st.details = null;
    st.stream = null;
    st.stats = null;
    st.usbInfo = null;
    st.snapshot = null;
    st.status = '';
    st.showPassword = false;
    if (cam.type === 'ip') {
      st.creds = storageGet('cf.creds.' + cam.ip, { username: 'admin', password: '' });
    }
    this.renderViewer();
    if (cam.type === 'usb') await this.startUsb();
    else await this.loadIpDetails();
  }

  back() {
    if (this.state.snapshot) {
      this.state.snapshot = null;
      this.renderViewer();
      return;
    }
    if (this.state.fullscreen) {
      this.toggleFullscreen();
      return;
    }
    if (this.state.manualOpen) {
      this.state.manualOpen = false;
      this.renderList();
      return;
    }
    if (this.state.screen === 'viewer') {
      this.stopPlayer();
      this.state.screen = 'list';
      const key = this.state.selected ? 'cam-' + this.state.selected.id : null;
      this.renderList();
      if (key) nav.focus(document.querySelector(`[data-key="${key}"]`));
      return;
    }
    if (this.adapter.exit) this.adapter.exit();
  }

  stopPlayer() {
    if (this.player) {
      try {
        this.player.stop();
      } catch (e) {
        /* ignore */
      }
    }
    this.player = null;
  }

  setStatus(text, kind) {
    this.state.status = text;
    this.state.statusKind = kind || 'info';
    const el = document.getElementById('live-status');
    if (el) {
      el.textContent = text;
      el.className = 'live-status ' + (kind || 'info') + (text ? '' : ' hidden');
    }
  }

  /* -------------------------------- USB -------------------------------- */

  async startUsb() {
    this.stopPlayer();
    const cam = this.state.selected;
    const container = document.getElementById('live-container');
    if (!container) return;
    clear(container);
    this.setStatus('Opening camera…');
    const player = new UsbPlayer(container, cam, this.state.usbOptions);
    this.player = player;
    player.onStats = (s) => {
      this.state.stats = s;
      this.renderStatsBar();
      this.renderDetails();
    };
    try {
      const info = await player.start();
      if (this.player !== player) return;
      this.state.usbInfo = info;
      this.state.stats = player.stats;
      this.setStatus('');
    } catch (e) {
      if (this.player !== player) return;
      this.setStatus(`Cannot open camera: ${e.name === 'NotReadableError' ? 'the camera is in use by another application' : e.message || e.name}`, 'error');
    }
    this.renderOptions();
    this.renderDetails();
    this.renderStatsBar();
  }

  /* --------------------------------- IP --------------------------------- */

  async loadIpDetails() {
    const st = this.state;
    const cam = st.selected;
    st.detailsLoading = true;
    this.renderDetails();
    this.setStatus('Reading camera information…');
    let details;
    try {
      details = await this.adapter.getDetails(cam, st.creds);
    } catch (e) {
      details = { camera: cam, streams: [], errors: [e.message], authRequired: false };
    }
    if (st.selected !== cam) return;
    st.detailsLoading = false;
    st.details = details;
    if (details.camera) {
      st.selected = Object.assign({}, cam, details.camera);
      st.ip.set(cam.ip, st.selected);
      const title = document.getElementById('viewer-name');
      const sub = document.getElementById('viewer-sub');
      if (title) title.textContent = st.selected.displayName || st.selected.ip;
      if (sub) sub.textContent = `${st.selected.ip}${st.selected.manufacturer ? ' · ' + st.selected.manufacturer : ''}`;
    }
    if (details.username && !st.creds.password) st.creds = { username: details.username, password: details.password };
    if (details.authRequired) {
      this.setStatus(details.authError || 'Enter the camera username and password, then press Connect.', 'warn');
      this.renderOptions();
      this.renderDetails();
      nav.focus(document.getElementById('opt-user'));
      return;
    }
    storageSet('cf.creds.' + cam.ip, st.creds);
    const streams = details.streams || [];
    if (!streams.length) {
      this.setStatus('No stream URL found. Enter the RTSP URL in Camera Options.', 'warn');
      this.renderOptions();
      this.renderDetails();
      return;
    }
    const preferred = this.adapter.preferStream ? this.adapter.preferStream(streams) : null;
    st.stream = preferred || streams.find((s) => /264/.test(s.encoding || '')) || streams[0];
    this.renderOptions();
    this.renderDetails();
    await this.playIp();
  }

  async playIp() {
    this.stopPlayer();
    const st = this.state;
    const cam = st.selected;
    const stream = st.stream;
    const container = document.getElementById('live-container');
    if (!container || !stream) return;
    clear(container);
    st.stats = null;
    this.renderStatsBar();
    this.setStatus(`Connecting to ${maskUrl(withCredentials(stream.url, st.creds.username, st.creds.password))}…`);
    let player;
    // Unverified vendor defaults (platforms without sockets): try the next candidate automatically.
    const tryNextGuess = () => {
      if (stream.source !== 'guess' || st.stream !== stream) return false;
      const list = (st.details && st.details.streams) || [];
      const next = list[list.indexOf(stream) + 1];
      if (!next || next.source !== 'guess') return false;
      st.stream = next;
      this.renderOptions();
      this.renderDetails();
      this.playIp();
      return true;
    };
    try {
      player = await this.adapter.startIpStream({
        camera: cam,
        stream,
        creds: st.creds,
        container,
        onStats: (s) => {
          if (this.player !== player && player) return;
          st.stats = s;
          this.renderStatsBar();
          this.renderDetailsThrottled();
        },
        onPlaying: () => {
          if (this.player === player || !player) this.setStatus('');
        },
        onError: (e) => {
          if (this.player !== player && player) return;
          if (e.code !== 'AUTH' && tryNextGuess()) return;
          const msg = e.code === 'AUTH' ? 'Authentication failed: check the username / password.' : e.message;
          this.setStatus(msg, 'error');
        },
      });
      if (st.stream !== stream || st.selected !== cam) {
        player.stop();
        return;
      }
      this.player = player;
      if (player.playing) this.setStatus('');
    } catch (e) {
      if (st.stream !== stream) return;
      if (e.code !== 'AUTH' && tryNextGuess()) return;
      this.setStatus(e.code === 'AUTH' ? 'Authentication failed: check the username / password.' : `Cannot play stream: ${e.message}`, 'error');
    }
  }

  connectWithCredentials() {
    const user = document.getElementById('opt-user');
    const pass = document.getElementById('opt-pass');
    this.state.creds = { username: user ? user.value.trim() : '', password: pass ? pass.value : '' };
    this.stopPlayer();
    this.loadIpDetails();
  }

  playCustomUrl() {
    const input = document.getElementById('opt-url');
    const url = input ? input.value.trim() : '';
    if (!/^(rtsps?|https?):\/\//i.test(url)) {
      this.toast('Enter a valid rtsp:// or http:// URL', 'error');
      return;
    }
    const { parseUrl, stripCredentials } = require('../../core/src/vendors');
    const p = parseUrl(url);
    if (p && p.username) this.state.creds = { username: p.username, password: p.password };
    const stream = { id: 'custom:' + url, name: 'Custom URL', url: stripCredentials(url), source: 'manual', verified: false };
    const d = this.state.details || { streams: [] };
    d.streams = [stream].concat((d.streams || []).filter((s) => s.id.indexOf('custom:') !== 0));
    this.state.details = d;
    this.state.stream = stream;
    this.renderOptions();
    this.renderDetails();
    this.playIp();
  }

  /* ------------------------------- actions ------------------------------- */

  async takeSnapshot() {
    if (!this.player || !this.player.snapshot) {
      this.toast('Nothing is playing yet', 'error');
      return;
    }
    try {
      const dataUrl = await this.player.snapshot();
      this.state.snapshot = dataUrl;
      let saved = '';
      if (this.adapter.saveSnapshot) {
        const name = (this.state.selected.displayName || this.state.selected.ip || 'camera').replace(/[^\w.-]+/g, '_');
        saved = await this.adapter.saveSnapshot(dataUrl, name);
      }
      this.state.snapshotSaved = saved;
      this.renderViewer();
      nav.focus(document.querySelector('[data-key="snap-close"]'));
    } catch (e) {
      this.toast(`Snapshot failed: ${e.message}`, 'error');
    }
  }

  toggleFullscreen() {
    this.state.fullscreen = !this.state.fullscreen;
    const grid = document.querySelector('.viewer-grid');
    if (grid) grid.classList.toggle('fullscreen', this.state.fullscreen);
    if (this.player && this.player.resize) setTimeout(() => this.player.resize(), 50);
    const btn = document.querySelector('[data-key="act-full"]');
    if (btn) btn.textContent = this.state.fullscreen ? 'Exit full screen' : 'Full screen';
    nav.focus(this.state.fullscreen ? document.querySelector('[data-key="full-exit"]') : btn);
  }

  copy(text) {
    if (!this.adapter.copyText) return;
    Promise.resolve(this.adapter.copyText(text)).then(
      () => this.toast('Copied to clipboard'),
      (e) => this.toast(`Copy failed: ${e.message}`, 'error'),
    );
  }

  toast(text, kind) {
    let el = document.getElementById('toast');
    if (!el) {
      el = h('div', { id: 'toast' });
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.className = 'toast show ' + (kind || 'info');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (el.className = 'toast'), 3500);
  }

  /* ------------------------------ render: viewer ------------------------------ */

  renderViewer() {
    const st = this.state;
    const cam = st.selected;
    clear(this.root);
    this.root.appendChild(
      h(
        'div',
        { class: 'screen viewer-screen' },
        h(
          'header',
          { class: 'topbar' },
          h('button', { class: 'btn ghost', dataset: { key: 'back' }, onclick: () => this.back() }, '← Cameras'),
          h('div', { class: 'viewer-title' }, h('h1', { id: 'viewer-name' }, cam.displayName || cam.name || cam.ip), h('p', { class: 'sub', id: 'viewer-sub' }, cam.type === 'usb' ? cam.kind || 'USB camera' : `${cam.ip}${cam.manufacturer ? ' · ' + cam.manufacturer : ''}`)),
          h('div', { class: 'sub platform' }, this.adapter.name),
        ),
        h(
          'div',
          { class: 'viewer-grid' + (st.fullscreen ? ' fullscreen' : '') },
          h('section', { class: 'grid grid-options', id: 'grid-options' }, h('h2', null, '1 · Camera options'), h('div', { class: 'grid-body', id: 'options-body' })),
          h('section', { class: 'grid grid-details', id: 'grid-details' }, h('h2', null, '2 · Camera details'), h('div', { class: 'grid-body', id: 'details-body' })),
          h(
            'section',
            { class: 'grid grid-live', id: 'grid-live' },
            h('h2', null, '3 · Live stream'),
            h(
              'div',
              { class: 'live-wrap' },
              h('div', { class: 'live-container', id: 'live-container' }),
              h('div', { id: 'live-status', class: 'live-status ' + st.statusKind + (st.status ? '' : ' hidden') }, st.status),
              h('button', { class: 'btn full-exit', dataset: { key: 'full-exit' }, onclick: () => this.toggleFullscreen() }, 'Exit full screen'),
            ),
            h('div', { class: 'stats-bar', id: 'stats-bar' }),
          ),
        ),
      ),
    );
    if (st.snapshot) {
      this.root.appendChild(
        h(
          'div',
          { class: 'modal-backdrop' },
          h(
            'div',
            { class: 'modal snapshot-modal' },
            h('h2', null, 'Snapshot'),
            h('img', { src: st.snapshot, alt: 'snapshot' }),
            st.snapshotSaved ? h('p', { class: 'muted' }, 'Saved to ' + st.snapshotSaved) : null,
            h('div', { class: 'modal-actions' }, h('button', { class: 'btn primary', dataset: { key: 'snap-close' }, onclick: () => this.back() }, 'Close')),
          ),
        ),
      );
    }
    this.renderOptions();
    this.renderDetails();
    this.renderStatsBar();
    if (!st.snapshot) nav.focus(document.querySelector('#options-body .focusable, #options-body button, #options-body input'));
  }

  renderOptions() {
    const body = document.getElementById('options-body');
    if (!body) return;
    const focusKey = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const st = this.state;
    const cam = st.selected;
    const parts = [];

    // switch camera
    const others = this.allCameras();
    if (others.length > 1) {
      parts.push(
        h('div', { class: 'opt-group' }, h('h3', null, 'Switch camera'), h('div', { class: 'chip-list vertical' }, others.map((c) => h('button', { class: 'chip' + (c.id === cam.id ? ' active' : ''), dataset: { key: 'sw-' + c.id }, onclick: () => c.id !== cam.id && this.select(c) }, (c.type === 'usb' ? '⌁ ' : '⌂ ') + (c.displayName || c.name || c.ip))))),
      );
    }

    if (cam.type === 'ip') {
      const d = st.details;
      parts.push(
        h(
          'div',
          { class: 'opt-group' + (d && d.authRequired ? ' attention' : '') },
          h('h3', null, 'Credentials'),
          h('label', null, 'Username', h('input', { id: 'opt-user', type: 'text', value: st.creds.username || '', autocomplete: 'off', dataset: { key: 'opt-user' } })),
          h('label', null, 'Password', h('input', { id: 'opt-pass', type: st.showPassword ? 'text' : 'password', value: st.creds.password || '', autocomplete: 'off', dataset: { key: 'opt-pass' } })),
          h(
            'div',
            { class: 'row' },
            h('button', { class: 'btn primary', dataset: { key: 'opt-connect' }, onclick: () => this.connectWithCredentials() }, 'Connect'),
            h(
              'button',
              {
                class: 'btn',
                dataset: { key: 'opt-showpw' },
                onclick: () => {
                  const pass = document.getElementById('opt-pass');
                  if (pass) st.creds.password = pass.value;
                  st.showPassword = !st.showPassword;
                  this.renderOptions();
                  this.renderDetails();
                },
              },
              st.showPassword ? 'Hide password' : 'Show password',
            ),
          ),
          d && d.authError ? h('p', { class: 'error-text' }, d.authError) : null,
        ),
      );
      const streams = (d && d.streams) || [];
      parts.push(
        h(
          'div',
          { class: 'opt-group' },
          h('h3', null, 'Stream profile'),
          st.detailsLoading
            ? h('p', { class: 'muted' }, 'Loading profiles…')
            : streams.length
              ? h(
                  'div',
                  { class: 'chip-list vertical' },
                  streams.map((s) =>
                    h(
                      'button',
                      {
                        class: 'chip' + (st.stream && st.stream.id === s.id ? ' active' : ''),
                        dataset: { key: 'st-' + s.id },
                        onclick: () => {
                          st.stream = s;
                          this.renderOptions();
                          this.renderDetails();
                          this.playIp();
                        },
                      },
                      h('span', null, s.name),
                      h('small', null, [s.encoding, s.width && s.height ? `${s.width}×${s.height}` : '', s.fps ? `${s.fps}fps` : ''].filter(Boolean).join(' · ') || (s.verified ? 'verified' : 'unverified')),
                    ),
                  ),
                )
              : h('p', { class: 'muted' }, d && d.authRequired ? 'Connect with valid credentials to list profiles.' : 'No profiles found.'),
        ),
      );
      parts.push(
        h(
          'div',
          { class: 'opt-group' },
          h('h3', null, 'Custom stream URL'),
          h('input', { id: 'opt-url', type: 'text', placeholder: 'rtsp://user:pass@ip:554/path', dataset: { key: 'opt-url' } }),
          h('button', { class: 'btn', dataset: { key: 'opt-play-url' }, onclick: () => this.playCustomUrl() }, 'Play URL'),
        ),
      );
    } else {
      const o = st.usbOptions;
      const caps = (st.usbInfo && st.usbInfo.capabilities) || {};
      const maxW = caps.width && caps.width.max ? caps.width.max : Infinity;
      const maxF = caps.frameRate && caps.frameRate.max ? caps.frameRate.max : Infinity;
      const setOpt = (patch) => {
        st.usbOptions = Object.assign({}, st.usbOptions, patch);
        storageSet('cf.usbOptions', st.usbOptions);
        this.renderOptions();
        if (patch.mirror !== undefined && this.player && this.player.setMirror) this.player.setMirror(patch.mirror);
        else this.startUsb();
      };
      parts.push(
        h(
          'div',
          { class: 'opt-group' },
          h('h3', null, 'Resolution'),
          h(
            'div',
            { class: 'chip-list' },
            USB_RESOLUTIONS.filter((r) => !r.width || r.width <= maxW).map((r) =>
              h('button', { class: 'chip' + (o.width === r.width ? ' active' : ''), dataset: { key: 'res-' + r.width }, onclick: () => setOpt({ width: r.width, height: r.height }) }, r.label),
            ),
          ),
        ),
        h(
          'div',
          { class: 'opt-group' },
          h('h3', null, 'Frame rate'),
          h(
            'div',
            { class: 'chip-list' },
            USB_FPS.filter((f) => !f || f <= maxF).map((f) => h('button', { class: 'chip' + (o.frameRate === f ? ' active' : ''), dataset: { key: 'fps-' + f }, onclick: () => setOpt({ frameRate: f }) }, f ? f + ' fps' : 'Auto')),
          ),
        ),
        h('div', { class: 'opt-group' }, h('h3', null, 'Image'), h('button', { class: 'chip' + (o.mirror ? ' active' : ''), dataset: { key: 'mirror' }, onclick: () => setOpt({ mirror: !o.mirror }) }, o.mirror ? 'Mirror: on' : 'Mirror: off')),
      );
    }
    parts.push(
      h(
        'div',
        { class: 'opt-group' },
        h('h3', null, 'Actions'),
        h(
          'div',
          { class: 'chip-list' },
          h('button', { class: 'btn', dataset: { key: 'act-snap' }, onclick: () => this.takeSnapshot() }, 'Snapshot'),
          h('button', { class: 'btn', dataset: { key: 'act-full' }, onclick: () => this.toggleFullscreen() }, st.fullscreen ? 'Exit full screen' : 'Full screen'),
          h('button', { class: 'btn', dataset: { key: 'act-reconnect' }, onclick: () => (cam.type === 'usb' ? this.startUsb() : this.state.stream ? this.playIp() : this.loadIpDetails()) }, 'Reconnect'),
        ),
      ),
    );
    clear(body);
    parts.forEach((p) => body.appendChild(p));
    if (focusKey) {
      const el = body.querySelector(`[data-key="${focusKey}"]`);
      if (el) nav.focus(el);
    }
  }

  renderDetailsThrottled() {
    const now = Date.now();
    if (now - (this._lastDetails || 0) < 1500) return;
    this._lastDetails = now;
    this.renderDetails();
  }

  renderDetails() {
    const body = document.getElementById('details-body');
    if (!body) return;
    const focusKey = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const st = this.state;
    const cam = st.selected;
    let sections;
    if (cam.type === 'usb') {
      const info = st.usbInfo || {};
      const caps = info.capabilities || {};
      sections = usbCameraSections({
        camera: Object.assign({}, cam, { model: cam.usbVendorId ? `USB ${cam.usbVendorId}:${cam.usbProductId}` : '' }),
        settings: info.settings,
        capabilities: {
          width: caps.width,
          height: caps.height,
          frameRate: caps.frameRate,
          focusMode: caps.focusMode,
          exposureMode: caps.exposureMode,
          zoom: caps.zoom,
          torch: caps.torch,
          resolutions: caps.width ? USB_RESOLUTIONS.filter((r) => r.width && r.width <= caps.width.max && r.height <= caps.height.max).map((r) => r.label) : undefined,
        },
        stats: st.stats,
      });
    } else {
      if (st.detailsLoading && !st.details) {
        clear(body).appendChild(h('p', { class: 'muted' }, 'Reading camera information (ONVIF / RTSP)…'));
        return;
      }
      sections = ipCameraSections({ camera: cam, details: st.details || {}, stream: st.stream, stats: st.stats, username: st.creds.username, password: st.creds.password });
    }
    clear(body);
    sections.forEach((sec) => {
      body.appendChild(
        h(
          'div',
          { class: 'detail-section' },
          h('h3', null, sec.title),
          h(
            'dl',
            null,
            sec.rows.map((r) => {
              const shown = r.secret && !st.showPassword ? (r.masked || '••••••••') : r.value;
              return h(
                'div',
                { class: 'detail-row' },
                h('dt', null, r.label),
                h(
                  'dd',
                  null,
                  h('span', { class: 'value' + (r.secret && !st.showPassword ? ' secret' : '') }, shown),
                  r.copy && this.adapter.copyText ? h('button', { class: 'mini focusable', dataset: { key: 'copy-' + r.label }, onclick: () => this.copy(r.value) }, 'Copy') : null,
                ),
              );
            }),
          ),
        ),
      );
    });
    if (focusKey) {
      const el = body.querySelector(`[data-key="${focusKey}"]`);
      if (el) nav.focus(el);
    }
  }

  renderStatsBar() {
    const el = document.getElementById('stats-bar');
    if (!el) return;
    const s = this.state.stats || {};
    const items = [
      s.width && s.height ? `${s.width}×${s.height}` : null,
      s.encoding || null,
      s.fps ? `${s.fps} fps` : null,
      s.bitrateKbps ? fmtBitrate(s.bitrateKbps) : null,
      s.latency !== undefined ? `buffer ${s.latency} ms` : null,
      s.player || null,
    ].filter(Boolean);
    clear(el);
    items.forEach((t) => el.appendChild(h('span', null, t)));
  }
}

function startApp(adapter, root) {
  const app = new CameraFinderApp(root || document.getElementById('app'), adapter);
  window.cameraFinderApp = app;
  app.start();
  return app;
}

module.exports = { startApp, CameraFinderApp, mseStream };
