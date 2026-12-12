'use strict';
/**
 * Camera Finder – LG webOS JS service (runs on the TV's Node.js).
 *
 * Web apps on webOS cannot open UDP/TCP sockets, so discovery (WS-Discovery,
 * port scan, ONVIF) and RTSP -> fMP4 streaming run here and are exposed on the
 * Luna bus as luna://com.camerafinder.app.service/<method>.
 *
 * Methods:
 *   interfaces              -> { interfaces }
 *   discover   (subscribe)  -> { event: 'camera'|'progress'|'done', ... }
 *   getDetails {camera, creds} -> { details }
 *   addManual  {info}       -> { camera }
 *   stream     (subscribe) {url, username, password} -> { event: 'init'|'segment'|'stats'|'error'|'closed' }
 */
const pkgInfo = require('./package.json');
const Service = require('webos-service');
const { createNodePlatform, StreamManager } = require('../../../packages/core/node');
const { CameraFinder, createAbort } = require('../../../packages/core/src/finder');
const { base64Encode } = require('../../../packages/core/src/hash');

const CHUNK = 48 * 1024; // keep Luna messages small

const service = new Service(pkgInfo.name);
const platform = createNodePlatform();
const finder = new CameraFinder(platform, { wsDiscoveryTimeout: 4000, concurrency: 32 });
const streams = new StreamManager(platform);
const scans = {};
const streamTokens = {};

/* keep the service alive while scans / streams run */
let holds = 0;
let keepAlive = null;
function hold() {
  holds++;
  if (holds === 1 && service.activityManager) {
    service.activityManager.create('cameraFinderKeepAlive', (activity) => {
      keepAlive = activity;
      if (holds === 0) release(true);
    });
  }
}
function release(force) {
  if (!force) holds = Math.max(0, holds - 1);
  if (holds === 0 && keepAlive && service.activityManager) {
    const a = keepAlive;
    keepAlive = null;
    service.activityManager.complete(a, () => {});
  }
}

function fail(message, e) {
  message.respond({ returnValue: false, errorCode: -1, errorText: e && e.message ? e.message : String(e), code: (e && e.code) || 'ERROR' });
}

service.register('interfaces', (message) => {
  platform
    .getInterfaces()
    .then((interfaces) => message.respond({ returnValue: true, interfaces }))
    .catch((e) => fail(message, e));
});

service.register(
  'discover',
  (message) => {
    const token = message.uniqueToken;
    const signal = createAbort();
    scans[token] = signal;
    hold();
    message.respond({ returnValue: true, event: 'started' });
    finder
      .discover({
        signal,
        onCamera: (camera) => message.respond({ returnValue: true, event: 'camera', camera }),
        onProgress: (progress) => message.respond({ returnValue: true, event: 'progress', progress }),
      })
      .then((cameras) => message.respond({ returnValue: true, event: 'done', cameras }))
      .catch((e) => fail(message, e))
      .then(() => {
        delete scans[token];
        release();
      });
  },
  (message) => {
    const s = scans[message.uniqueToken];
    if (s) s.abort();
  },
);

service.register('getDetails', (message) => {
  const p = message.payload || {};
  if (!p.camera) {
    fail(message, new Error('camera is required'));
    return;
  }
  hold();
  finder
    .getDetails(p.camera, p.creds || {})
    .then((details) => message.respond({ returnValue: true, details }))
    .catch((e) => fail(message, e))
    .then(() => release());
});

service.register('addManual', (message) => {
  try {
    message.respond({ returnValue: true, camera: finder.addManual((message.payload || {}).info || {}) });
  } catch (e) {
    fail(message, e);
  }
});

function sendBytes(message, event, bytes, extra) {
  const parts = Math.max(1, Math.ceil(bytes.length / CHUNK));
  const seq = (sendBytes.seq = (sendBytes.seq || 0) + 1);
  for (let i = 0; i < parts; i++) {
    message.respond(
      Object.assign(
        { returnValue: true, event, seq, part: i, parts, data: base64Encode(bytes.subarray(i * CHUNK, Math.min(bytes.length, (i + 1) * CHUNK))) },
        i === 0 ? extra || {} : {},
      ),
    );
  }
}

service.register(
  'stream',
  (message) => {
    const p = message.payload || {};
    const token = message.uniqueToken;
    if (!p.url) {
      fail(message, new Error('url is required'));
      return;
    }
    const id = 'luna-' + token;
    streamTokens[token] = id;
    hold();
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      delete streamTokens[token];
      release();
    };
    streams
      .start(
        id,
        { url: p.url, username: p.username, password: p.password },
        {
          init: (info) => sendBytes(message, 'init', info.data, { info: { mime: info.mime, codec: info.codec, encoding: info.encoding, profile: info.profile, width: info.width, height: info.height, fps: info.fps } }),
          segment: (data) => sendBytes(message, 'segment', data),
          stats: (stats) => message.respond({ returnValue: true, event: 'stats', stats }),
          error: (error) => {
            message.respond({ returnValue: true, event: 'error', error });
            finish();
          },
          closed: () => {
            message.respond({ returnValue: true, event: 'closed' });
            finish();
          },
        },
      )
      .then((info) => message.respond({ returnValue: true, event: 'started', codec: info.codec, server: info.server }))
      .catch((e) => {
        message.respond({ returnValue: true, event: 'error', error: { message: e.message, code: e.code || 'STREAM' } });
        finish();
      });
  },
  (message) => {
    const id = streamTokens[message.uniqueToken];
    if (id) streams.stop(id);
  },
);

module.exports = { service, finder, streams };
