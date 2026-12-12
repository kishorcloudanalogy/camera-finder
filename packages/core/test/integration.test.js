'use strict';
/**
 * End-to-end tests against the Camera Finder simulator (real sockets):
 * ONVIF, WS-Discovery multicast, port scan, RTSP Digest auth and the
 * RTSP -> fMP4 pipeline (output decoded by ffmpeg to prove it is valid).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startSimulator, lanAddress } = require('../../../tools/simulator');
const { RtspServer } = require('../../../tools/simulator/rtsp-server');
const nodePlatform = require('../node');
const { OnvifClient, CameraFinder, RtspClient, RtspToFmp4, probeRtsp } = require('../src');
const { createHttpClient } = require('../src/http');

const FFMPEG = (() => {
  try {
    return require(path.join(__dirname, '../../../node_modules/ffmpeg-static'));
  } catch (e) {
    return null;
  }
})();

const LAN = lanAddress();
let sim;

test.before(async () => {
  sim = await startSimulator({ rtspPort: 0, httpPort: 0, publicHost: LAN, wsDiscovery: true });
});
test.after(async () => {
  if (sim) await sim.stop();
});

test('onvif: inspect() returns device info, profiles and stream URIs', async () => {
  const c = new OnvifClient({ xaddr: sim.xaddr, username: 'admin', password: 'camera123', transport: nodePlatform.nodeTransport });
  const info = await c.inspect();
  assert.strictEqual(info.deviceInfo.manufacturer, 'CameraFinder');
  assert.strictEqual(info.deviceInfo.model, 'SIM-CAM-1080');
  assert.strictEqual(info.network.mac, '02:CF:00:00:00:01');
  assert.strictEqual(info.rtspPort, sim.rtspPort);
  assert.strictEqual(info.profiles.length, 3);
  assert.strictEqual(info.profiles[0].streamUri, `rtsp://${LAN}:${sim.rtspPort}/live/main`);
  assert.strictEqual(info.profiles[1].video.width, 640);
  assert.strictEqual(info.profiles[2].video.encoding, 'H.265');
  assert.match(info.profiles[0].snapshotUri, /snapshot\.jpg$/);
  assert.strictEqual(info.scopes.name, 'Simulator Camera');
  assert.deepStrictEqual(info.errors, []);
});

test('onvif: wrong password and missing credentials raise AUTH', async () => {
  const bad = new OnvifClient({ xaddr: sim.xaddr, username: 'admin', password: 'nope', transport: nodePlatform.nodeTransport });
  await assert.rejects(() => bad.inspect(), (e) => e.code === 'AUTH');
  const none = new OnvifClient({ xaddr: sim.xaddr, transport: nodePlatform.nodeTransport });
  await assert.rejects(() => none.getDeviceInformation(), (e) => e.code === 'AUTH');
});

test('http: Digest authentication against the snapshot endpoint', async () => {
  const client = createHttpClient(nodePlatform.nodeBinaryTransport);
  const url = `http://${LAN}:${sim.httpPort}/snapshot.jpg`;
  const unauth = await client.request({ url }, null);
  assert.strictEqual(unauth.status, 401);
  const ok = await client.request({ url }, { username: 'admin', password: 'camera123' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.data[0], 0xff);
  assert.strictEqual(ok.data[1], 0xd8);
  // second request re-uses the cached challenge (nc increments)
  const again = await client.request({ url }, { username: 'admin', password: 'camera123' });
  assert.strictEqual(again.status, 200);
});

test('rtsp: DESCRIBE with digest auth, wrong password and unknown path', async () => {
  const url = `rtsp://${LAN}:${sim.rtspPort}/live/main`;
  const ok = await probeRtsp({ url, username: 'admin', password: 'camera123', connect: nodePlatform.connect });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.sdp.media[0].encoding, 'H264');
  const bad = await probeRtsp({ url, username: 'admin', password: 'x', connect: nodePlatform.connect });
  assert.strictEqual(bad.requiresAuth, true);
  assert.strictEqual(bad.authFailed, true);
  const noCreds = await probeRtsp({ url, connect: nodePlatform.connect });
  assert.strictEqual(noCreds.requiresAuth, true);
  const missing = await probeRtsp({ url: `rtsp://${LAN}:${sim.rtspPort}/nothing`, username: 'admin', password: 'camera123', connect: nodePlatform.connect });
  assert.strictEqual(missing.notFound, true);
  // credentials embedded in the URL are honoured
  const embedded = await probeRtsp({ url: `rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/sub`, connect: nodePlatform.connect });
  assert.strictEqual(embedded.ok, true);
});

async function captureFmp4(url, frames) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let initInfo = null;
    let count = 0;
    let stats = null;
    const timer = setTimeout(() => {
      p.stop();
      reject(new Error(`timeout after ${count} frames`));
    }, 20000);
    const p = new RtspToFmp4({
      url,
      username: 'admin',
      password: 'camera123',
      connect: nodePlatform.connect,
      onInit: (info) => {
        initInfo = info;
        chunks.push(Buffer.from(info.data));
      },
      onSegment: (seg) => {
        chunks.push(Buffer.from(seg));
        if (++count >= frames) {
          clearTimeout(timer);
          p.stop();
          resolve({ data: Buffer.concat(chunks), info: initInfo, stats: stats || p.stats });
        }
      },
      onStats: (s) => (stats = s),
      onError: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    p.start().catch((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function ffmpegDecode(buf, name) {
  const file = path.join(os.tmpdir(), `cf-${process.pid}-${name}.mp4`);
  fs.writeFileSync(file, buf);
  try {
    const out = execFileSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'null', '-', '-progress', 'pipe:1'], { encoding: 'utf8' });
    const frames = Math.max(...Array.from(out.matchAll(/frame=(\d+)/g)).map((m) => parseInt(m[1], 10)));
    const probe = execFileSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    return { frames, probe };
  } catch (e) {
    // ffmpeg -i without output exits 1 but prints stream info on stderr
    if (e.stderr && /Stream #0/.test(e.stderr)) {
      const out = execFileSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'null', '-', '-progress', 'pipe:1'], { encoding: 'utf8' });
      const frames = Math.max(...Array.from(out.matchAll(/frame=(\d+)/g)).map((m) => parseInt(m[1], 10)));
      return { frames, probe: e.stderr.toString() };
    }
    throw e;
  } finally {
    fs.unlinkSync(file);
  }
}

for (const [p, codec, w, h] of [
  ['/live/main', 'avc1.4d401f', 1280, 720],
  ['/live/sub', 'avc1.42c016', 640, 360],
  ['/live/hevc', 'hvc1.1.6.L93.90', 1280, 720],
]) {
  test(`pipeline: ${p} -> fragmented MP4 decodes with ffmpeg`, { skip: !FFMPEG && 'ffmpeg-static not installed' }, async () => {
    const res = await captureFmp4(`rtsp://${LAN}:${sim.rtspPort}${p}`, 60);
    assert.strictEqual(res.info.codec, codec);
    assert.strictEqual(res.info.width, w);
    assert.strictEqual(res.info.height, h);
    assert.match(res.info.mime, new RegExp(codec.replace(/\./g, '\\.')));
    const dec = ffmpegDecode(res.data, p.replace(/\W/g, '_'));
    assert.ok(dec.frames >= 59, `decoded ${dec.frames} frames`);
    assert.match(dec.probe, new RegExp(`${w}x${h}`));
  });
}

test('pipeline: wrong password surfaces AUTH error', async () => {
  const p = new RtspToFmp4({ url: `rtsp://${LAN}:${sim.rtspPort}/live/main`, username: 'admin', password: 'bad', connect: nodePlatform.connect });
  await assert.rejects(() => p.start(), (e) => e.code === 'AUTH');
});

test('rtsp client: UDP-only servers are not required (TCP interleaved works) and keep-alive', async () => {
  const c = new RtspClient({ url: `rtsp://${LAN}:${sim.rtspPort}/live/sub`, username: 'admin', password: 'camera123', connect: nodePlatform.connect });
  await c.options();
  assert.ok(c.publicMethods.includes('GET_PARAMETER'));
  const d = await c.describe();
  const s = await c.setup(d.sdp.media[0].controlUrl, 0);
  assert.strictEqual(s.channel, 0);
  let packets = 0;
  c.onInterleaved = () => packets++;
  await c.play();
  await new Promise((r) => setTimeout(r, 700));
  await c.teardown();
  assert.ok(packets > 5, `received ${packets} RTP packets`);
});

test('ws-discovery: multicast probe finds the simulator', async () => {
  const found = [];
  const ws = require('../src/wsdiscovery');
  await nodePlatform.wsDiscovery([ws.buildProbe('nvt')], {
    timeout: 2500,
    interfaces: await nodePlatform.getInterfaces(),
    onMessage: (xml, ip) => found.push(...ws.parseProbeMatches(xml, ip)),
  });
  const me = found.find((m) => m.xaddr === sim.xaddr);
  assert.ok(me, 'simulator answered WS-Discovery: ' + JSON.stringify(found.map((f) => f.xaddr)));
  assert.strictEqual(me.name, 'Simulator Camera');
});

test('finder: discover() via WS-Discovery + port scan, then getDetails()', async () => {
  const finder = new CameraFinder(
    nodePlatform.createNodePlatform({ getInterfaces: async () => [{ name: 'test', address: LAN, netmask: '255.255.255.255' }] }),
    { wsDiscoveryTimeout: 2500, rtspPorts: [sim.rtspPort], httpPorts: [sim.httpPort] },
  );
  const events = [];
  const cams = await finder.discover({ onCamera: (c) => events.push(c), onProgress: () => {} });
  const cam = cams.find((c) => c.ip === LAN);
  assert.ok(cam, 'simulator found: ' + JSON.stringify(cams));
  assert.ok(cam.sources.includes('ws-discovery'));
  assert.ok(cam.sources.includes('port-scan'));
  assert.strictEqual(cam.rtspPort, sim.rtspPort);
  assert.strictEqual(cam.onvif, true);
  assert.strictEqual(cam.xaddr, sim.xaddr);
  assert.strictEqual(cam.displayName, 'Simulator Camera');

  const noAuth = await finder.getDetails(cam, {});
  assert.strictEqual(noAuth.authRequired, true);

  const det = await finder.getDetails(cam, { username: 'admin', password: 'camera123' });
  assert.strictEqual(det.authRequired, false);
  assert.strictEqual(det.deviceInfo.serialNumber.startsWith('CF'), true);
  assert.strictEqual(det.mac, '02:CF:00:00:00:01');
  assert.strictEqual(det.streams.length, 3);
  assert.strictEqual(det.streams[0].url, `rtsp://${LAN}:${sim.rtspPort}/live/main`);
  assert.strictEqual(det.streams[0].source, 'onvif');
});

test('finder: port scan finds an RTSP-only camera and probes its stream path', async () => {
  const rtspOnly = new RtspServer({
    port: 0,
    host: '0.0.0.0',
    auth: { username: 'admin', password: 'pw', realm: 'r' },
    streams: { '/live/main': { file: path.join(__dirname, '../../../tools/simulator/media/sub.h264'), codec: 'h264', fps: 15 } },
  });
  const port = await rtspOnly.start();
  try {
    const finder = new CameraFinder(
      nodePlatform.createNodePlatform({ wsDiscovery: undefined, getInterfaces: async () => [{ name: 'test', address: LAN, netmask: '255.255.255.255' }] }),
      { rtspPorts: [port], httpPorts: [] },
    );
    const cams = await finder.discover({});
    const cam = cams.find((c) => c.ip === LAN);
    assert.ok(cam, 'found by port scan');
    assert.ok(cam.sources.includes('port-scan'));
    assert.strictEqual(cam.rtspPort, port);
    assert.match(cam.rtspServer, /Simulator/);
    const need = await finder.getDetails(cam, {});
    assert.strictEqual(need.authRequired, true);
    const det = await finder.getDetails(cam, { username: 'admin', password: 'pw' });
    const s = det.streams.find((x) => x.source === 'probe');
    assert.ok(s, JSON.stringify(det));
    assert.strictEqual(s.url, `rtsp://${LAN}:${port}/live/main`);
    assert.strictEqual(s.encoding, 'H.264');
  } finally {
    await rtspOnly.stop();
  }
});

test('finder: browser-only platform (no sockets) finds ONVIF over HTTP', async () => {
  const finder = new CameraFinder({ transport: nodePlatform.nodeTransport, getInterfaces: async () => [{ address: LAN, netmask: '255.255.255.255' }] }, { httpPorts: [9, sim.httpPort] });
  {
    const cams = await finder.discover({});
    const cam = cams.find((c) => c.ip === LAN);
    assert.ok(cam);
    assert.deepStrictEqual(cam.sources, ['http-scan']);
    assert.strictEqual(cam.xaddr, `http://${LAN}:${sim.httpPort}/onvif/device_service`);
    const det = await finder.getDetails(cam, { username: 'admin', password: 'camera123' });
    assert.strictEqual(det.streams.length, 3);
  }
});

test('finder: manual camera with RTSP URL', async () => {
  const finder = new CameraFinder(nodePlatform.createNodePlatform(), {});
  const cam = finder.addManual({ rtspUrl: `rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/sub`, name: 'Manual cam' });
  assert.strictEqual(cam.ip, LAN);
  assert.ok(cam.sources.includes('manual'));
  const det = await finder.getDetails(cam, {});
  assert.strictEqual(det.streams[0].source, 'manual');
  assert.strictEqual(det.username, 'admin');
  assert.strictEqual(det.streams[0].url, `rtsp://${LAN}:${sim.rtspPort}/live/sub`);
});

test('rtsp over TLS: rtsp:// URL on a TLS port is detected, streamed and discovered (CP PLUS / Dahua)', { skip: !FFMPEG && 'ffmpeg-static not installed' }, async () => {
  const tlsSim = await startSimulator({ rtspPort: 0, httpPort: 0, publicHost: LAN, wsDiscovery: false, rtspTls: true });
  try {
    const url = `rtsp://${LAN}:${tlsSim.rtspPort}/live/main`;
    // plain RTSP gets no answer from a TLS port; the client retries over TLS automatically
    const probe = await probeRtsp({ url, username: 'admin', password: 'camera123', connect: nodePlatform.connect });
    assert.strictEqual(probe.ok, true, probe.error);
    assert.strictEqual(probe.tls, true);
    // explicit rtsps:// works, and wrong passwords are still reported as AUTH over TLS
    const explicit = await probeRtsp({ url: `rtsps://${LAN}:${tlsSim.rtspPort}/live/sub`, username: 'admin', password: 'camera123', connect: nodePlatform.connect });
    assert.strictEqual(explicit.ok, true, explicit.error);
    const bad = await probeRtsp({ url, username: 'admin', password: 'nope', connect: nodePlatform.connect });
    assert.strictEqual(bad.authFailed, true);
    // a platform without TLS sockets fails cleanly instead of hanging
    const plainOnly = (h, p, o) => nodePlatform.connect(h, p, Object.assign({}, o, { tls: false }));
    const noTls = await probeRtsp({ url, username: 'admin', password: 'camera123', connect: plainOnly, timeout: 3000 });
    assert.strictEqual(noTls.ok, false);

    // full pipeline over TLS decodes
    const res = await captureFmp4(url, 40);
    assert.strictEqual(res.info.width, 1280);
    assert.strictEqual(res.stats.tls, true);
    assert.match(res.stats.transport, /TLS/);
    const dec = ffmpegDecode(res.data, 'tls_main');
    assert.ok(dec.frames >= 39, `decoded ${dec.frames} frames`);

    // discovery: port scan marks the camera as TLS and ONVIF stream URLs become rtsps://host:port
    const finder = new CameraFinder(
      nodePlatform.createNodePlatform({ wsDiscovery: undefined, getInterfaces: async () => [{ name: 'test', address: LAN, netmask: '255.255.255.255' }] }),
      { rtspPorts: [tlsSim.rtspPort], httpPorts: [tlsSim.httpPort] },
    );
    const cam = (await finder.discover({})).find((c) => c.ip === LAN);
    assert.ok(cam, 'camera found');
    assert.strictEqual(cam.rtspTls, true);
    const det = await finder.getDetails(cam, { username: 'admin', password: 'camera123' });
    const main = det.streams.find((s) => s.id === 'onvif:main');
    assert.ok(main, JSON.stringify(det.streams));
    assert.strictEqual(main.url, `rtsps://${LAN}:${tlsSim.rtspPort}/live/main`);
    const rows = require('../src/details').ipCameraSections({ camera: cam, details: det, stream: main, stats: res.stats, username: 'admin', password: 'camera123' });
    const flat = rows.flatMap((s) => s.rows);
    assert.match(flat.find((r) => r.label === 'Transport').value, /TLS/);
    assert.match(flat.find((r) => r.label === 'Stream URL (no credentials)').value, /^rtsps:\/\//);
  } finally {
    await tlsSim.stop();
  }
});

test('rtsp over TLS: local relay lets a plain-RTSP player (ffmpeg) play a TLS camera', { skip: !FFMPEG && 'ffmpeg-static not installed' }, async () => {
  const { startRtspTlsProxy } = require('../src');
  const tlsSim = await startSimulator({ rtspPort: 0, httpPort: 0, publicHost: LAN, wsDiscovery: false, rtspTls: true });
  const proxy = await startRtspTlsProxy({
    url: `rtsps://${LAN}:${tlsSim.rtspPort}/live/sub`,
    username: 'admin',
    password: 'camera123',
    connect: nodePlatform.connect,
    listen: nodePlatform.listenLocal,
  });
  try {
    assert.match(proxy.url, /^rtsp:\/\/127\.0\.0\.1:\d+\/live\/sub$/);
    // a third-party RTSP client with no credentials: the relay authenticates (Digest) on its behalf
    // async spawn: the relay runs in this process, so the event loop must stay free
    const r = await new Promise((resolve) => {
      const child = require('child_process').spawn(FFMPEG, ['-hide_banner', '-rtsp_transport', 'tcp', '-i', proxy.url, '-frames:v', '30', '-f', 'null', '-']);
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      const t = setTimeout(() => child.kill(), 30000);
      child.on('close', () => {
        clearTimeout(t);
        resolve({ stderr });
      });
    });
    assert.match(r.stderr, /Video: h264.*640x360/, r.stderr.slice(-800));
    const frames = Math.max(0, ...Array.from(r.stderr.matchAll(/frame=\s*(\d+)/g)).map((m) => parseInt(m[1], 10)));
    assert.ok(frames >= 30, `ffmpeg decoded ${frames} frames through the relay`);
    // our own plain client through the relay (SDP / Content-Base rewritten to the local URL)
    const probe = await probeRtsp({ url: proxy.url, connect: nodePlatform.connect });
    assert.strictEqual(probe.ok, true, probe.error);
    assert.strictEqual(probe.tls, false);
    // wrong camera password: the player sees the camera's 401
    const bad = await startRtspTlsProxy({ url: `rtsps://${LAN}:${tlsSim.rtspPort}/live/sub`, username: 'admin', password: 'nope', connect: nodePlatform.connect, listen: nodePlatform.listenLocal });
    const badProbe = await probeRtsp({ url: bad.url, connect: nodePlatform.connect });
    bad.close();
    assert.strictEqual(badProbe.ok, false);
    assert.strictEqual(badProbe.requiresAuth, true);
  } finally {
    proxy.close();
    await tlsSim.stop();
  }
});
