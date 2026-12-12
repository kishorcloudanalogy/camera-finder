'use strict';
/**
 * Camera Finder – Electron main process (Windows / macOS).
 * Runs network discovery (WS-Discovery, port scan, ONVIF) and RTSP -> fMP4
 * streaming in Node.js and talks to the renderer through IPC.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, ipcMain, clipboard, systemPreferences, session, shell } = require('electron');
const { createNodePlatform, StreamManager } = require('../../../packages/core/node');
const { CameraFinder, createAbort } = require('../../../packages/core/src/finder');

const SELF_TEST = process.env.CF_SELF_TEST === '1';
if (SELF_TEST) {
  // Fake media devices so the USB path can be exercised headlessly.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');

const platform = createNodePlatform();
const finder = new CameraFinder(platform, { wsDiscoveryTimeout: 4000 });
const streams = new StreamManager(platform);
const scans = new Map();
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 940,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0d1117',
    title: 'Camera Finder',
    show: !SELF_TEST || process.env.CF_SELF_TEST_SHOW === '1',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => {
    streams.stopAll();
    mainWindow = null;
  });
}

function send(wc, channel, payload) {
  if (wc && !wc.isDestroyed()) wc.send(channel, payload);
}

function registerIpc() {
  ipcMain.handle('cf:platform', async () => ({
    os: process.platform,
    arch: process.arch,
    version: app.getVersion(),
    electron: process.versions.electron,
    interfaces: await platform.getInterfaces(),
  }));

  ipcMain.handle('cf:discover', async (event, scanId) => {
    const signal = createAbort();
    scans.set(scanId, signal);
    try {
      const list = await finder.discover({
        signal,
        onCamera: (camera) => send(event.sender, 'cf:scan-event', { scanId, type: 'camera', camera }),
        onProgress: (progress) => send(event.sender, 'cf:scan-event', { scanId, type: 'progress', progress }),
      });
      return list;
    } finally {
      scans.delete(scanId);
    }
  });

  ipcMain.handle('cf:cancel-scan', (event, scanId) => {
    const s = scans.get(scanId);
    if (s) s.abort();
    return true;
  });

  ipcMain.handle('cf:details', (event, camera, creds) => finder.getDetails(camera, creds));
  ipcMain.handle('cf:add-manual', (event, info) => finder.addManual(info));

  ipcMain.handle('cf:stream-start', async (event, id, opts) => {
    const wc = event.sender;
    return streams.start(id, opts, {
      init: (info) => send(wc, 'cf:stream', { id, type: 'init', info }),
      segment: (data) => send(wc, 'cf:stream', { id, type: 'segment', data }),
      stats: (stats) => send(wc, 'cf:stream', { id, type: 'stats', stats }),
      error: (error) => send(wc, 'cf:stream', { id, type: 'error', error }),
      closed: () => send(wc, 'cf:stream', { id, type: 'closed' }),
    }).catch((e) => {
      // propagate code (AUTH / NETWORK / CODEC) to the renderer
      return { error: { message: e.message, code: e.code || 'STREAM' } };
    });
  });
  ipcMain.handle('cf:stream-stop', (event, id) => {
    streams.stop(id);
    return true;
  });

  ipcMain.handle('cf:save-snapshot', async (event, dataUrl, name) => {
    const m = /^data:image\/(\w+);base64,(.+)$/.exec(dataUrl || '');
    if (!m) throw new Error('Invalid image data');
    const dir = path.join(app.getPath('pictures'), 'Camera Finder');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${name || 'camera'}-${stamp}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    fs.writeFileSync(file, Buffer.from(m[2], 'base64'));
    return file;
  });

  ipcMain.handle('cf:copy', (event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

async function requestCameraAccess() {
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus) {
    const status = systemPreferences.getMediaAccessStatus('camera');
    if (status === 'not-determined') {
      try {
        await systemPreferences.askForMediaAccess('camera');
      } catch (e) {
        /* user can grant later in System Settings */
      }
    }
  }
}

/* ------------------------------ self test ------------------------------ */
async function runSelfTest() {
  const wc = mainWindow.webContents;
  const out = process.env.CF_SELF_TEST_OUT || path.join(os.tmpdir(), 'camera-finder-selftest.json');
  const result = { ok: false, steps: [] };
  const step = (name, ok, info) => result.steps.push({ name, ok, info });
  const evalJs = (code) => wc.executeJavaScript(code, true);
  const shotDir = process.env.CF_SELF_TEST_SCREENSHOTS;
  const shot = async (name) => {
    if (!shotDir) return;
    await new Promise((r) => setTimeout(r, 600));
    const img = await wc.capturePage();
    fs.mkdirSync(shotDir, { recursive: true });
    fs.writeFileSync(path.join(shotDir, name + '.png'), img.toPNG());
  };
  const waitFor = async (code, timeout, label) => {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try {
        last = await evalJs(code);
        if (last) return last;
      } catch (e) {
        last = e.message;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)})`);
  };
  try {
    await waitFor(`document.querySelector('.list-screen') !== null`, 15000, 'list screen');
    step('list screen rendered', true);
    const usb = await waitFor(`(window.cameraFinderApp.state.usb.length && window.cameraFinderApp.state.usb.map(c => c.displayName)) || false`, 20000, 'USB camera');
    step('USB camera listed', true, usb);
    const expectIp = process.env.CF_SELF_TEST_IP;
    if (expectIp) {
      await waitFor(`window.cameraFinderApp.state.ip.has(${JSON.stringify(expectIp)})`, 40000, 'IP camera ' + expectIp);
      step('IP camera discovered', true, expectIp);
      await shot('list');
      await evalJs(`(() => { const a = window.cameraFinderApp; a.state.creds = {username:'admin', password:'camera123'}; localStorage.setItem('cf.creds.${expectIp}', JSON.stringify(a.state.creds)); document.querySelector('[data-key="cam-ip:${expectIp}"]').click(); return true; })()`);
      await waitFor(`document.querySelectorAll('.viewer-grid .grid').length === 3`, 5000, 'three grids');
      const widths = await evalJs(`Array.from(document.querySelectorAll('.viewer-grid .grid')).map(g => Math.round(g.getBoundingClientRect().width))`);
      step('viewer shows 3 grids (live = half width)', widths[2] >= (widths[0] + widths[1]) * 0.9, widths);
      const det = await waitFor(`(() => { const t = document.getElementById('details-body').innerText; return /Live stream URL/.test(t) && /IP address/.test(t) && /Password/.test(t) && t; })()`, 20000, 'IP details');
      step('IP details shown', true, det.slice(0, 400));
      const vid = await waitFor(`(() => { const v = document.querySelector('#live-container video'); return v && v.currentTime > 1 && v.videoWidth > 0 && {w: v.videoWidth, h: v.videoHeight, t: v.currentTime}; })()`, 25000, 'IP video playing');
      step('IP live stream playing (MSE)', true, vid);
      await shot('viewer-ip');
      await evalJs(`document.querySelector('[data-key="st-onvif:sub"]').click()`);
      const sub = await waitFor(`(() => { const v = document.querySelector('#live-container video'); return v && v.currentTime > 1 && v.videoWidth === 640 && {w: v.videoWidth, h: v.videoHeight}; })()`, 25000, 'sub stream');
      step('switch profile to sub stream', true, sub);
      const hevcSupported = await evalJs(`MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.90"')`);
      await evalJs(`document.querySelector('[data-key="st-onvif:hevc"]').click()`);
      if (hevcSupported) {
        const hv = await waitFor(`(() => { const v = document.querySelector('#live-container video'); return v && v.currentTime > 1 && v.videoWidth === 1280 && {w: v.videoWidth}; })()`, 25000, 'hevc stream');
        step('H.265 stream playing', true, hv);
      } else {
        const msg = await waitFor(`(() => { const s = document.getElementById('live-status'); return s && /cannot decode/i.test(s.textContent) && s.textContent; })()`, 25000, 'hevc unsupported message');
        step('H.265 unsupported on this machine -> clear message', true, msg);
      }
      const snap = await evalJs(`(async () => { document.querySelector('[data-key="st-onvif:main"]').click(); return true; })()`);
      await waitFor(`(() => { const v = document.querySelector('#live-container video'); return v && v.currentTime > 1 && v.videoWidth === 1280; })()`, 25000, 'main again');
      await evalJs(`window.cameraFinderApp.back()`);
      step('back to list', !!snap, true);
    }
    const usbKey = await evalJs(`window.cameraFinderApp.state.usb[0].id`);
    await evalJs(`(() => { window.cameraFinderApp.select(window.cameraFinderApp.state.usb[0]); return true; })()`);
    const uv = await waitFor(`(() => { const v = document.querySelector('#live-container video'); return v && v.videoWidth > 0 && v.currentTime > 0.5 && {w: v.videoWidth, h: v.videoHeight}; })()`, 15000, 'USB video');
    step('USB live stream playing', true, Object.assign({ id: usbKey }, uv));
    await shot('viewer-usb');
    const usbDet = await evalJs(`document.getElementById('details-body').innerText`);
    step('USB details shown', /Resolution/.test(usbDet) && /Device ID/.test(usbDet), usbDet.slice(0, 300));
    result.ok = result.steps.every((s) => s.ok);
  } catch (e) {
    step('error', false, e.message);
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  app.exit(result.ok ? 0 : 1);
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(permission === 'media' || permission === 'clipboard-sanitized-write'));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media' || permission === 'clipboard-sanitized-write');
  registerIpc();
  if (!SELF_TEST) await requestCameraAccess();
  createWindow();
  if (SELF_TEST) mainWindow.webContents.once('did-finish-load', () => runSelfTest());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  streams.stopAll();
  app.quit();
});
