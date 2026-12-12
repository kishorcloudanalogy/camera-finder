#!/usr/bin/env node
'use strict';
/**
 * Camera Finder simulator: a virtual ONVIF / RTSP IP camera for development and tests.
 *
 *   node tools/simulator            # listen on all interfaces
 *   node tools/simulator --rtsp-port 8554 --http-port 8080 --user admin --pass camera123
 *   node tools/simulator --no-auth
 *   node tools/simulator --rtsp-tls      RTSP over TLS on the RTSP port (ONVIF still reports rtsp://)
 *
 * It answers ONVIF WS-Discovery probes (UDP 3702), serves the ONVIF device/media
 * services, a JPEG snapshot and three RTSP streams (H.264 main/sub and H.265).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const crypto = require('crypto');
const { RtspServer } = require('./rtsp-server');
const { OnvifServer } = require('./onvif-server');
const ws = require('../../packages/core/src/wsdiscovery');

const MEDIA = path.join(__dirname, 'media');

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
  }
  return '127.0.0.1';
}

function startWsResponder(onvif, endpoint, { port }) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (e) => console.warn('[ws-discovery] ' + e.message));
  sock.on('message', (msg, rinfo) => {
    const text = msg.toString();
    if (!ws.isProbe(text)) return;
    const reply = Buffer.from(
      ws.buildProbeMatch({ relatesTo: ws.messageIdOf(text), endpoint, xaddrs: [onvif.xaddr], scopes: onvif.scopes() }),
    );
    sock.send(reply, rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => {
    sock.bind(port || ws.PORT, () => {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) {
          if (a.family === 'IPv4' || a.family === 4) {
            try {
              sock.addMembership(ws.MULTICAST_ADDRESS, a.address);
            } catch (e) {
              /* interface may not support multicast */
            }
          }
        }
      }
      resolve(sock);
    });
  });
}

async function startSimulator(opts) {
  const o = Object.assign(
    { rtspPort: 8554, httpPort: 8080, username: 'admin', password: 'camera123', auth: true, host: '0.0.0.0', publicHost: lanAddress(), wsDiscovery: true, wsPort: ws.PORT },
    opts || {},
  );
  const auth = o.auth ? { username: o.username, password: o.password, realm: 'CameraFinderSimulator' } : null;
  const rtsp = new RtspServer({
    port: o.rtspPort,
    host: o.host,
    auth,
    // RTSP over TLS while ONVIF still reports rtsp:// URLs (reproduces CP PLUS / Dahua cameras)
    tls: o.rtspTls ? { key: fs.readFileSync(path.join(MEDIA, 'sim-tls.key')), cert: fs.readFileSync(path.join(MEDIA, 'sim-tls.crt')) } : null,
    streams: {
      '/live/main': { file: path.join(MEDIA, 'main.h264'), codec: 'h264', fps: 25, width: 1280, height: 720 },
      '/live/sub': { file: path.join(MEDIA, 'sub.h264'), codec: 'h264', fps: 15, width: 640, height: 360 },
      '/live/hevc': { file: path.join(MEDIA, 'hevc.h265'), codec: 'h265', fps: 25, width: 1280, height: 720 },
    },
  });
  const rtspPort = await rtsp.start();
  const onvif = new OnvifServer({
    port: o.httpPort,
    host: o.host,
    publicHost: o.publicHost,
    rtspPort,
    auth,
    snapshotFile: path.join(MEDIA, 'snapshot.jpg'),
    device: {
      name: 'Simulator Camera',
      manufacturer: 'CameraFinder',
      model: 'SIM-CAM-1080',
      firmware: '1.0.0 build 2026',
      serial: 'CF' + crypto.createHash('md5').update(o.publicHost).digest('hex').slice(0, 10).toUpperCase(),
      hardwareId: 'SIM-HW-01',
      hostname: 'sim-camera',
      location: 'Lab',
      mac: '02:CF:00:00:00:01',
    },
    profiles: [
      { token: 'main', name: 'MainStream', path: '/live/main', encoding: 'H264', width: 1280, height: 720, fps: 25, bitrate: 1200, profile: 'Main' },
      { token: 'sub', name: 'SubStream', path: '/live/sub', encoding: 'H264', width: 640, height: 360, fps: 15, bitrate: 400, profile: 'Baseline' },
      { token: 'hevc', name: 'H265Stream', path: '/live/hevc', encoding: 'H265', width: 1280, height: 720, fps: 25, bitrate: 800 },
    ],
  });
  await onvif.start();
  let wsSock = null;
  if (o.wsDiscovery) {
    try {
      wsSock = await startWsResponder(onvif, 'urn:uuid:' + crypto.randomUUID(), { port: o.wsPort });
    } catch (e) {
      console.warn('WS-Discovery responder disabled: ' + e.message);
    }
  }
  return {
    rtsp,
    onvif,
    rtspPort,
    httpPort: onvif.port,
    publicHost: o.publicHost,
    username: o.username,
    password: o.password,
    xaddr: onvif.xaddr,
    async stop() {
      if (wsSock) wsSock.close();
      await rtsp.stop();
      await onvif.stop();
    },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  startSimulator({
    rtspPort: parseInt(get('--rtsp-port', '8554'), 10),
    httpPort: parseInt(get('--http-port', '8080'), 10),
    username: get('--user', 'admin'),
    password: get('--pass', 'camera123'),
    publicHost: get('--host-ip', lanAddress()),
    auth: !args.includes('--no-auth'),
    rtspTls: args.includes('--rtsp-tls'),
  })
    .then((s) => {
      console.log('Camera Finder simulator running');
      console.log(`  ONVIF device service : ${s.xaddr}`);
      console.log(`  RTSP main (H.264)    : rtsp://${s.publicHost}:${s.rtspPort}/live/main`);
      console.log(`  RTSP sub  (H.264)    : rtsp://${s.publicHost}:${s.rtspPort}/live/sub`);
      console.log(`  RTSP hevc (H.265)    : rtsp://${s.publicHost}:${s.rtspPort}/live/hevc`);
      console.log(`  Snapshot             : http://${s.publicHost}:${s.httpPort}/snapshot.jpg`);
      if (args.includes('--rtsp-tls')) console.log('  RTSP transport       : TLS (rtsps) on the RTSP port; ONVIF reports rtsp:// like CP PLUS cameras');
      console.log(`  Credentials          : ${args.includes('--no-auth') ? '(none)' : `${s.username} / ${s.password}`}`);
      console.log('Press Ctrl+C to stop.');
    })
    .catch((e) => {
      console.error('Simulator failed: ' + e.message);
      process.exit(1);
    });
}

module.exports = { startSimulator, lanAddress };
