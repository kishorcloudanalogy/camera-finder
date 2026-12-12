'use strict';
/**
 * Node.js platform implementation (Electron main process, webOS JS service, CLI tests).
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');
const { URL } = require('url');
const { CameraFinder } = require('../src/finder');
const { RtspToFmp4 } = require('../src/rtsp/pipeline');
const ws = require('../src/wsdiscovery');

/* ----------------------------- HTTP transport ----------------------------- */
function nodeTransport({ url, method, headers, body, timeout }) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(new Error('Invalid URL ' + url));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : Buffer.from(String(body), 'utf8');
    const h = Object.assign({}, headers || {});
    if (payload) h['Content-Length'] = payload.length;
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: method || 'GET',
        headers: h,
        rejectUnauthorized: false, // cameras use self-signed certificates
        agent: false,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 4 * 1024 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      },
    );
    const timer = setTimeout(() => {
      const err = new Error('Request timed out');
      err.code = 'TIMEOUT';
      req.destroy(err);
    }, timeout || 5000);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/** Fetch binary (snapshots). Supports Digest auth via core http client. */
function nodeBinaryTransport({ url, method, headers, timeout }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      { hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: method || 'GET', headers, rejectUnauthorized: false, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode, headers: res.headers, body: '', data: Buffer.concat(chunks) });
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('Request timed out')), timeout || 8000);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

/* ------------------------------ TCP / RTSP ------------------------------ */
function tcpCheck(host, port, timeout) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeout || 1000);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
    s.connect(port, host);
  });
}

/**
 * TCP (or TLS, opts.tls) socket for the RTSP client. Cameras use self-signed certificates for
 * RTSP over TLS, so the certificate is not verified (the same trust model as their HTTPS web UI).
 */
function connect(host, port, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const s = o.tls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : o.servername || host, rejectUnauthorized: false })
      : net.connect({ host, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('connection timed out'));
    }, o.timeout || 8000);
    s.once(o.tls ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      s.setNoDelay(true);
      const dataCbs = [];
      const closeCbs = [];
      let lastErr = null;
      s.on('data', (d) => dataCbs.forEach((cb) => cb(new Uint8Array(d.buffer, d.byteOffset, d.length))));
      s.on('error', (e) => {
        lastErr = e;
      });
      s.on('close', () => closeCbs.forEach((cb) => cb(lastErr)));
      resolve({
        write: (data) => s.write(typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.length)),
        close: () => s.destroy(),
        onData: (cb) => dataCbs.push(cb),
        onClose: (cb) => closeCbs.push(cb),
      });
    });
    s.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/* ------------------------------ Interfaces ------------------------------ */
async function getInterfaces() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      const fam = a.family === 4 ? 'IPv4' : a.family;
      if (fam !== 'IPv4' || a.internal) continue;
      if (/^(utun|awdl|llw|bridge|vmnet|vboxnet|docker|veth|br-)/i.test(name)) continue;
      if (a.address.startsWith('169.254.')) continue;
      out.push({ name, address: a.address, netmask: a.netmask, mac: a.mac });
    }
  }
  return out;
}

/* ---------------------------- WS-Discovery ---------------------------- */
function wsDiscovery(probes, { timeout, interfaces, onMessage, signal }) {
  return new Promise((resolve) => {
    const sockets = [];
    const seen = new Set();
    const bindTargets = (interfaces && interfaces.length ? interfaces.map((i) => i.address) : [null]).concat([null]);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      sockets.forEach((s) => {
        try {
          s.close();
        } catch (e) {
          /* already closed */
        }
      });
      resolve();
    };
    const timer = setTimeout(finish, timeout || 4000);
    if (signal && signal.onAbort) signal.onAbort(finish);
    const unique = Array.from(new Set(bindTargets));
    unique.forEach((addr) => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(s);
      s.on('error', () => {
        try {
          s.close();
        } catch (e) {
          /* ignore */
        }
      });
      s.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8');
        if (ws.isProbe(text)) return; // our own probe looped back
        const key = rinfo.address + '|' + ws.messageIdOf(text);
        if (seen.has(key)) return;
        seen.add(key);
        onMessage(text, rinfo.address);
      });
      s.bind({ port: 0, address: addr || undefined }, () => {
        try {
          if (addr) s.setMulticastInterface(addr);
          s.setMulticastTTL(4);
        } catch (e) {
          /* not all platforms allow it */
        }
        const send = () =>
          probes.forEach((p) => {
            const buf = Buffer.from(p, 'utf8');
            s.send(buf, 0, buf.length, ws.PORT, ws.MULTICAST_ADDRESS, () => {});
          });
        send();
        setTimeout(() => !finished && send(), 600); // UDP is lossy: send twice
      });
    });
  });
}

/* -------------------------------- MAC -------------------------------- */
function getMac(ip) {
  return new Promise((resolve) => {
    try {
      if (fs.existsSync('/proc/net/arp')) {
        const rows = fs.readFileSync('/proc/net/arp', 'utf8').split('\n');
        for (const r of rows) {
          const cols = r.trim().split(/\s+/);
          if (cols[0] === ip && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(cols[3]) && cols[3] !== '00:00:00:00:00:00') {
            resolve(cols[3].toUpperCase());
            return;
          }
        }
      }
    } catch (e) {
      /* fall through */
    }
    const args = process.platform === 'win32' ? ['-a', ip] : ['-n', ip];
    execFile('arp', args, { timeout: 3000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve('');
        return;
      }
      const m = /(([0-9a-f]{1,2}[:-]){5}[0-9a-f]{1,2})/i.exec(stdout);
      if (!m) {
        resolve('');
        return;
      }
      const mac = m[1]
        .split(/[:-]/)
        .map((x) => (x.length === 1 ? '0' + x : x))
        .join(':')
        .toUpperCase();
      resolve(mac);
    });
  });
}

connect.supportsTls = true;

/** Local TCP server on 127.0.0.1 (random port) with the same socket interface as connect(). */
function listenLocal(onConnection) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => {
      s.setNoDelay(true);
      const dataCbs = [];
      const closeCbs = [];
      s.on('data', (d) => dataCbs.forEach((cb) => cb(new Uint8Array(d.buffer, d.byteOffset, d.length))));
      s.on('error', () => {});
      s.on('close', () => closeCbs.forEach((cb) => cb()));
      onConnection({
        write: (data) => s.write(typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.length)),
        close: () => s.destroy(),
        onData: (cb) => dataCbs.push(cb),
        onClose: (cb) => closeCbs.push(cb),
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

function createNodePlatform(overrides) {
  return Object.assign({ name: 'node', transport: nodeTransport, getInterfaces, tcpCheck, connect, wsDiscovery, getMac }, overrides || {});
}

function createFinder(options, overrides) {
  return new CameraFinder(createNodePlatform(overrides), options);
}

/* ------------------------------ Streams ------------------------------ */
/**
 * Manages concurrent RTSP -> fMP4 pipelines keyed by id.
 * sink: { init(info), segment(bytes), stats(stats), error(err), closed() }
 */
class StreamManager {
  constructor(platform) {
    this.platform = platform || createNodePlatform();
    this.streams = new Map();
  }
  async start(id, { url, username, password }, sink) {
    this.stop(id);
    const pipeline = new RtspToFmp4({
      url,
      username,
      password,
      connect: this.platform.connect,
      timeout: 8000,
      onInit: (info) => sink.init(info),
      onSegment: (seg) => sink.segment(seg),
      onStats: (s) => sink.stats && sink.stats(s),
      onError: (e) => {
        this.streams.delete(id);
        sink.error({ message: e.message, code: e.code || 'STREAM' });
      },
      onClose: () => sink.closed && sink.closed(),
    });
    this.streams.set(id, pipeline);
    try {
      await pipeline.start();
    } catch (e) {
      this.streams.delete(id);
      throw e;
    }
    return { id, codec: pipeline.codec, server: pipeline.info && pipeline.info.server };
  }
  stop(id) {
    const p = this.streams.get(id);
    if (p) {
      this.streams.delete(id);
      p.stop();
    }
  }
  stopAll() {
    for (const id of Array.from(this.streams.keys())) this.stop(id);
  }
}

module.exports = { nodeTransport, nodeBinaryTransport, tcpCheck, connect, listenLocal, getInterfaces, wsDiscovery, getMac, createNodePlatform, createFinder, StreamManager };
