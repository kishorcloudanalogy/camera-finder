'use strict';
/**
 * TV harness: runs the *built* webOS / Tizen packages in Chromium (Electron) with
 * the TV platform APIs emulated, so the TV apps can be previewed and tested
 * end-to-end on a development machine.
 *
 *   electron tools/tv-harness/main.js --platform webos|tizen [--self-test] [--ip 192.168.1.10]
 *
 * webOS: PalmServiceBridge -> the real bundled JS service (dist/service/service.js),
 *        loaded with an in-process implementation of the 'webos-service' module.
 * Tizen: webapis.network / tizen.* shims; webapis.avplay is emulated with the
 *        core RTSP->fMP4 pipeline and a <video> layer at the AVPlay display rect.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const { app, BrowserWindow, ipcMain } = require('electron');

const ROOT = path.join(__dirname, '../..');
const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const PLATFORM = arg('--platform', 'webos');
const SELF_TEST = args.includes('--self-test');
const EXPECT_IP = arg('--ip', '');
const OUT = arg('--out', path.join(os.tmpdir(), `cf-tv-${PLATFORM}.json`));
const SHOTS = arg('--screenshots', '');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');

let win;

/* ------------------------- webOS: luna service bus ------------------------- */
function setupWebos() {
  const methods = {};
  const live = {};
  class Service {
    constructor(name) {
      this.name = name;
      this.activityManager = {
        create: (n, cb) => setImmediate(() => cb({ activityId: Date.now(), name: n })),
        complete: (a, cb) => cb && setImmediate(cb),
      };
    }
    register(name, onRequest, onCancel) {
      methods[name] = { onRequest, onCancel };
      return { on() {} };
    }
  }
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'webos-service') return Service;
    return origLoad.call(this, request, parent, isMain);
  };
  require(path.join(ROOT, 'apps/webos/dist/service/service.js'));

  ipcMain.on('luna:call', (event, { token, uri, params }) => {
    const m = /^luna:\/\/com\.camerafinder\.app\.service\/(.+)$/.exec(uri);
    const wc = event.sender;
    const reply = (payload) => !wc.isDestroyed() && wc.send('luna:response', { token, payload: JSON.stringify(payload) });
    if (!m || !methods[m[1]]) {
      reply({ returnValue: false, errorText: `Unknown method ${uri}` });
      return;
    }
    const message = {
      uniqueToken: token,
      payload: params || {},
      isSubscription: !!(params && params.subscribe),
      method: m[1],
      respond: reply,
    };
    live[token] = { message, method: methods[m[1]] };
    methods[m[1]].onRequest(message);
  });
  ipcMain.on('luna:cancel', (event, { token }) => {
    const l = live[token];
    delete live[token];
    if (l && l.method.onCancel) l.method.onCancel(l.message);
  });
}

/* ------------------------------ Tizen: avplay ------------------------------ */
function setupTizen() {
  const { createNodePlatform, StreamManager } = require(path.join(ROOT, 'packages/core/node'));
  const platform = createNodePlatform();
  const streams = new StreamManager(platform);
  ipcMain.handle('avplay:open', async (event, id, url) => {
    const wc = event.sender;
    const send = (type, payload) => !wc.isDestroyed() && wc.send('avplay:event', { id, type, payload });
    try {
      await streams.start(id, { url }, {
        init: (info) => send('init', info),
        segment: (data) => send('segment', data),
        stats: (s) => send('stats', s),
        error: (e) => send('error', e),
        closed: () => send('closed'),
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e.message, code: e.code };
    }
  });
  ipcMain.handle('avplay:close', (event, id) => streams.stop(id));
  ipcMain.handle('harness:interfaces', () => platform.getInterfaces());
}

/* -------------------------------- self test -------------------------------- */
async function selfTest() {
  const wc = win.webContents;
  const result = { platform: PLATFORM, ok: false, steps: [] };
  const step = (name, ok, info) => result.steps.push({ name, ok, info });
  const evalJs = (code) => wc.executeJavaScript(code, true);
  const shot = async (name) => {
    if (!SHOTS) return;
    await new Promise((r) => setTimeout(r, 600));
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, `${PLATFORM}-${name}.png`), (await wc.capturePage()).toPNG());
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
  const key = (code) => evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: ${code}, bubbles: true })); true`);
  try {
    await waitFor(`!!document.querySelector('.list-screen')`, 15000, 'list screen');
    step('app boots on emulated ' + PLATFORM, true, await evalJs(`document.querySelector('.topbar .sub').textContent`));
    const usb = await waitFor(`window.cameraFinderApp.state.usb.length && window.cameraFinderApp.state.usb[0].displayName`, 20000, 'USB camera');
    step('USB camera listed (getUserMedia)', true, usb);
    await waitFor(`window.cameraFinderApp.state.ip.has(${JSON.stringify(EXPECT_IP)})`, 150000, 'IP camera');
    step('IP camera discovered', true, EXPECT_IP);
    await shot('list');
    // D-pad navigation: focus moves between cards with arrow keys
    const before = await evalJs(`document.activeElement && document.activeElement.dataset.key`);
    await key(39);
    await key(40);
    const after = await evalJs(`document.activeElement && document.activeElement.dataset.key`);
    step('remote D-pad moves focus', !!after && after !== before, { before, after });
    await evalJs(`(() => { localStorage.setItem('cf.creds.${EXPECT_IP}', JSON.stringify({username:'admin', password:'camera123'})); document.querySelector('[data-key="cam-ip:${EXPECT_IP}"]').focus(); return true; })()`);
    await key(13); // OK button on the remote
    await waitFor(`document.querySelectorAll('.viewer-grid .grid').length === 3`, 8000, 'viewer');
    const widths = await evalJs(`Array.from(document.querySelectorAll('.viewer-grid .grid')).map(g => Math.round(g.getBoundingClientRect().width))`);
    step('3 grids, live view = half screen', widths[2] >= (widths[0] + widths[1]) * 0.9, widths);
    await waitFor(`/Live stream URL/.test(document.getElementById('details-body').innerText) && /SIM-CAM-1080/.test(document.getElementById('details-body').innerText)`, 30000, 'details');
    step('camera details shown', true);
    const playing = await waitFor(
      `(() => { const v = document.querySelector('video.live-video, video.avplay-emu'); return v && v.currentTime > 1 && v.videoWidth > 0 && {w: v.videoWidth, h: v.videoHeight}; })()`,
      30000,
      'live video',
    );
    step('live stream playing', true, playing);
    if (PLATFORM === 'tizen') {
      // AVPlay renders beneath the web page: every layer above the video area must be transparent
      const opaque = await evalJs(`(() => { const c = document.getElementById('live-container'); const out = []; for (let el = c; el && el !== document.documentElement; el = el.parentElement) { const bg = getComputedStyle(el).backgroundColor; if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') out.push(el.className || el.tagName + ':' + bg); } return out; })()`);
      step('AVPlay area transparent (video layer visible)', opaque.length === 0, opaque);
    }
    await shot('viewer');
    await key(PLATFORM === 'webos' ? 461 : 10009);
    await waitFor(`!!document.querySelector('.list-screen')`, 5000, 'back to list');
    step('BACK key returns to camera list', true);
    result.ok = result.steps.every((s) => s.ok);
  } catch (e) {
    step('error', false, e.message);
  }
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  app.exit(result.ok ? 0 : 1);
}

app.whenReady().then(() => {
  if (PLATFORM === 'webos') setupWebos();
  else setupTizen();
  const entry = PLATFORM === 'webos' ? path.join(ROOT, 'apps/webos/dist/app/index.html') : path.join(ROOT, 'apps/tizen/dist/index.html');
  if (!fs.existsSync(entry)) {
    console.error(`Build first: node scripts/build.js ${PLATFORM}`);
    app.exit(1);
    return;
  }
  win = new BrowserWindow({
    width: 1920,
    height: 1080,
    useContentSize: true,
    show: !SELF_TEST || !!SHOTS,
    backgroundColor: '#000000',
    title: `Camera Finder – ${PLATFORM} TV harness`,
    webPreferences: {
      preload: path.join(__dirname, `preload-${PLATFORM}.js`),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      // Tizen grants cross-origin access via <access origin="*">; webOS app runs from file://
      webSecurity: PLATFORM !== 'tizen',
    },
  });
  win.webContents.session.setPermissionRequestHandler((wc, p, cb) => cb(true));
  win.loadFile(entry);
  if (SELF_TEST) win.webContents.once('did-finish-load', selfTest);
});

app.on('window-all-closed', () => app.quit());
