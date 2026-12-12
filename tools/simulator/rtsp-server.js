'use strict';
/**
 * Minimal RTSP server that streams pre-encoded H.264 / H.265 elementary streams
 * in a loop (RTP over TCP-interleaved or UDP). Supports Digest + Basic auth.
 * Used by the camera simulator and by the automated tests.
 */
const net = require('net');
const tls = require('tls');
const dgram = require('dgram');
const fs = require('fs');
const crypto = require('crypto');

function splitAnnexB(buf) {
  const out = [];
  let i = 0;
  let start = -1;
  while (i + 2 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        if (buf[end - 1] === 0) end--;
        out.push(buf.subarray(start, end));
      }
      i += 3;
      start = i;
    } else i++;
  }
  if (start >= 0) out.push(buf.subarray(start));
  return out.filter((n) => n.length);
}

function loadStream(file, codec) {
  const nals = splitAnnexB(fs.readFileSync(file));
  const type = (n) => (codec === 'h265' ? (n[0] >> 1) & 0x3f : n[0] & 0x1f);
  const AUD = codec === 'h265' ? 35 : 9;
  const params = {};
  const aus = [];
  let cur = null;
  for (const n of nals) {
    const t = type(n);
    if (t === AUD) {
      if (cur && cur.length) aus.push(cur);
      cur = [];
      continue;
    }
    if (!cur) cur = [];
    if (codec === 'h264') {
      if (t === 7 && !params.sps) params.sps = n;
      if (t === 8 && !params.pps) params.pps = n;
    } else {
      if (t === 32 && !params.vps) params.vps = n;
      if (t === 33 && !params.sps) params.sps = n;
      if (t === 34 && !params.pps) params.pps = n;
    }
    cur.push(n);
  }
  if (cur && cur.length) aus.push(cur);
  return { aus, params, codec };
}

function sdpFor(stream, path) {
  const p = stream.params;
  const b64 = (b) => Buffer.from(b).toString('base64');
  let media;
  if (stream.codec === 'h264') {
    const pli = Buffer.from(p.sps.subarray(1, 4)).toString('hex');
    media =
      'm=video 0 RTP/AVP 96\r\n' +
      'a=rtpmap:96 H264/90000\r\n' +
      `a=fmtp:96 packetization-mode=1;profile-level-id=${pli};sprop-parameter-sets=${b64(p.sps)},${b64(p.pps)}\r\n`;
  } else {
    media = 'm=video 0 RTP/AVP 96\r\n' + 'a=rtpmap:96 H265/90000\r\n' + `a=fmtp:96 sprop-vps=${b64(p.vps)};sprop-sps=${b64(p.sps)};sprop-pps=${b64(p.pps)}\r\n`;
  }
  return (
    'v=0\r\n' +
    `o=- ${Date.now()} 1 IN IP4 0.0.0.0\r\n` +
    `s=Camera Finder Simulator ${path}\r\n` +
    't=0 0\r\n' +
    'a=control:*\r\n' +
    'a=range:npt=0-\r\n' +
    media +
    `a=framerate:${stream.fps}\r\n` +
    (stream.width ? `a=x-dimensions:${stream.width},${stream.height}\r\n` : '') +
    'a=control:trackID=1\r\n'
  );
}

function packetize(nal, codec, maxSize) {
  if (nal.length <= maxSize) return [nal];
  const out = [];
  if (codec === 'h264') {
    const indicator = (nal[0] & 0xe0) | 28;
    const type = nal[0] & 0x1f;
    let off = 1;
    while (off < nal.length) {
      const end = Math.min(off + maxSize - 2, nal.length);
      const h = (off === 1 ? 0x80 : 0) | (end === nal.length ? 0x40 : 0) | type;
      out.push(Buffer.concat([Buffer.from([indicator, h]), nal.subarray(off, end)]));
      off = end;
    }
  } else {
    const type = (nal[0] >> 1) & 0x3f;
    const ph0 = (nal[0] & 0x81) | (49 << 1);
    const ph1 = nal[1];
    let off = 2;
    while (off < nal.length) {
      const end = Math.min(off + maxSize - 3, nal.length);
      const h = (off === 2 ? 0x80 : 0) | (end === nal.length ? 0x40 : 0) | type;
      out.push(Buffer.concat([Buffer.from([ph0, ph1, h]), nal.subarray(off, end)]));
      off = end;
    }
  }
  return out;
}

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

class RtspServer {
  /**
   * streams: { '/live/main': { file, codec: 'h264'|'h265', fps, width, height } }
   * auth: { username, password, realm } | null
   */
  constructor({ port, streams, auth, host, tls: tlsOptions }) {
    this.port = port != null ? port : 8554;
    // { key, cert }: serve RTSP over TLS on the same port (like CP PLUS / Dahua "RTSP over TLS")
    this.tls = tlsOptions || null;
    this.host = host || '0.0.0.0';
    this.auth = auth || null;
    this.streams = {};
    for (const path of Object.keys(streams)) {
      const s = streams[path];
      this.streams[path] = Object.assign({}, s, loadStream(s.file, s.codec));
    }
    this.server = null;
    this.sessions = new Set();
    this.nonce = crypto.randomBytes(12).toString('hex');
    this.stats = { connections: 0, plays: 0 };
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = this.tls ? tls.createServer(this.tls, (sock) => this._handle(sock)) : net.createServer((sock) => this._handle(sock));
      if (this.tls) this.server.on('tlsClientError', () => {});
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    for (const s of this.sessions) s.stop();
    this.sessions.clear();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  _checkAuth(method, headers) {
    if (!this.auth) return true;
    const h = headers.authorization || '';
    if (/^Basic /i.test(h)) {
      const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
      return u === this.auth.username && p === this.auth.password;
    }
    if (/^Digest /i.test(h)) {
      const params = {};
      h.slice(7).replace(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g, (m, k, v1, v2) => {
        params[k.toLowerCase()] = v1 !== undefined ? v1 : v2;
      });
      if (params.username !== this.auth.username || params.nonce !== this.nonce) return false;
      const ha1 = md5(`${this.auth.username}:${this.auth.realm}:${this.auth.password}`);
      const ha2 = md5(`${method}:${params.uri}`);
      const expected = params.qop ? md5(`${ha1}:${params.nonce}:${params.nc}:${params.cnonce}:${params.qop}:${ha2}`) : md5(`${ha1}:${params.nonce}:${ha2}`);
      return expected === params.response;
    }
    return false;
  }

  _handle(sock) {
    this.stats.connections++;
    let buf = Buffer.alloc(0);
    const session = { id: crypto.randomBytes(6).toString('hex').toUpperCase(), sock, stream: null, path: '', transport: null, timer: null, stop: null };
    session.stop = () => {
      if (session.timer) clearTimeout(session.timer);
      session.timer = null;
      if (session.udp) {
        try {
          session.udp.close();
        } catch (e) {
          /* ignore */
        }
        session.udp = null;
      }
      this.sessions.delete(session);
    };
    sock.on('error', () => session.stop());
    sock.on('close', () => session.stop());
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length && buf[0] === 0x24) {
          if (buf.length < 4) return;
          const len = buf.readUInt16BE(2);
          if (buf.length < 4 + len) return;
          buf = buf.subarray(4 + len); // RTCP from client: ignore
          continue;
        }
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.subarray(0, end).toString();
        const lines = head.split('\r\n');
        const headers = {};
        lines.slice(1).forEach((l) => {
          const i = l.indexOf(':');
          if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
        });
        const cl = parseInt(headers['content-length'] || '0', 10);
        if (buf.length < end + 4 + cl) return;
        buf = buf.subarray(end + 4 + cl);
        const [method, url] = lines[0].split(' ');
        this._request(session, method, url, headers);
      }
    });
  }

  _reply(session, status, text, cseq, extra, body) {
    let r = `RTSP/1.0 ${status} ${text}\r\nCSeq: ${cseq}\r\nServer: CameraFinder-Simulator/1.0\r\nDate: ${new Date().toUTCString()}\r\n`;
    for (const k of Object.keys(extra || {})) r += `${k}: ${extra[k]}\r\n`;
    if (body) r += `Content-Length: ${Buffer.byteLength(body)}\r\n`;
    r += '\r\n';
    if (body) r += body;
    if (!session.sock.destroyed) session.sock.write(r);
  }

  _pathOf(url) {
    const m = /^rtsps?:\/\/[^/]+(\/[^?]*)?/.exec(url || '');
    let p = (m && m[1]) || '/';
    p = p.replace(/\/trackID=\d+$/, '').replace(/\/$/, '') || '/';
    return p;
  }

  _request(session, method, url, headers) {
    const cseq = headers.cseq || '0';
    if (method === 'OPTIONS') {
      this._reply(session, 200, 'OK', cseq, { Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN, GET_PARAMETER' });
      return;
    }
    if (!this._checkAuth(method, headers)) {
      this._reply(session, 401, 'Unauthorized', cseq, {
        'WWW-Authenticate': `Digest realm="${this.auth.realm}", nonce="${this.nonce}", algorithm=MD5, qop="auth"`,
      });
      return;
    }
    const path = this._pathOf(url);
    if (method === 'DESCRIBE') {
      const stream = this.streams[path];
      if (!stream) {
        this._reply(session, 404, 'Not Found', cseq);
        return;
      }
      const base = url.replace(/\/?$/, '/');
      this._reply(session, 200, 'OK', cseq, { 'Content-Type': 'application/sdp', 'Content-Base': base }, sdpFor(stream, path));
      return;
    }
    if (method === 'SETUP') {
      const stream = this.streams[path];
      if (!stream) {
        this._reply(session, 404, 'Not Found', cseq);
        return;
      }
      session.stream = stream;
      session.path = path;
      const tr = headers.transport || '';
      if (/TCP/i.test(tr)) {
        const m = /interleaved=(\d+)/.exec(tr);
        session.transport = { tcp: true, channel: m ? parseInt(m[1], 10) : 0 };
        this._reply(session, 200, 'OK', cseq, {
          Transport: `RTP/AVP/TCP;unicast;interleaved=${session.transport.channel}-${session.transport.channel + 1}`,
          Session: `${session.id};timeout=60`,
        });
      } else {
        const m = /client_port=(\d+)(?:-(\d+))?/.exec(tr);
        if (!m) {
          this._reply(session, 461, 'Unsupported Transport', cseq);
          return;
        }
        const udp = dgram.createSocket('udp4');
        udp.on('error', () => {});
        udp.bind(0);
        session.udp = udp;
        session.transport = { tcp: false, port: parseInt(m[1], 10), host: session.sock.remoteAddress.replace(/^::ffff:/, '') };
        udp.once('listening', () => {
          const sp = udp.address().port;
          this._reply(session, 200, 'OK', cseq, {
            Transport: `RTP/AVP;unicast;client_port=${m[1]}-${m[2] || parseInt(m[1], 10) + 1};server_port=${sp}-${sp + 1}`,
            Session: `${session.id};timeout=60`,
          });
        });
      }
      return;
    }
    if (method === 'PLAY') {
      if (!session.stream) {
        this._reply(session, 455, 'Method Not Valid In This State', cseq);
        return;
      }
      this._reply(session, 200, 'OK', cseq, { Session: session.id, Range: 'npt=0.000-', 'RTP-Info': `url=${url.replace(/\/?$/, '/')}trackID=1;seq=1;rtptime=0` });
      this.stats.plays++;
      this.sessions.add(session);
      this._startStreaming(session);
      return;
    }
    if (method === 'GET_PARAMETER' || method === 'PAUSE') {
      this._reply(session, 200, 'OK', cseq, { Session: session.id });
      return;
    }
    if (method === 'TEARDOWN') {
      this._reply(session, 200, 'OK', cseq, { Session: session.id });
      session.stop();
      return;
    }
    this._reply(session, 405, 'Method Not Allowed', cseq);
  }

  _startStreaming(session) {
    const stream = session.stream;
    const ssrc = crypto.randomBytes(4).readUInt32BE(0);
    let seq = crypto.randomBytes(2).readUInt16BE(0);
    let ts = crypto.randomBytes(4).readUInt32BE(0);
    const step = Math.round(90000 / stream.fps);
    let frame = 0;
    const start = Date.now();
    const sendPacket = (payload, marker) => {
      const hdr = Buffer.alloc(12);
      hdr[0] = 0x80;
      hdr[1] = (marker ? 0x80 : 0) | 96;
      hdr.writeUInt16BE(seq, 2);
      hdr.writeUInt32BE(ts >>> 0, 4);
      hdr.writeUInt32BE(ssrc, 8);
      seq = (seq + 1) & 0xffff;
      const pkt = Buffer.concat([hdr, payload]);
      if (session.transport.tcp) {
        if (session.sock.destroyed) return;
        const ilv = Buffer.alloc(4);
        ilv[0] = 0x24;
        ilv[1] = session.transport.channel;
        ilv.writeUInt16BE(pkt.length, 2);
        session.sock.write(Buffer.concat([ilv, pkt]));
      } else if (session.udp) {
        session.udp.send(pkt, session.transport.port, session.transport.host);
      }
    };
    const tick = () => {
      if (!this.sessions.has(session)) return;
      const au = stream.aus[frame % stream.aus.length];
      const nals = [];
      // re-send parameter sets in front of every loop restart (keyframe)
      for (const n of au) nals.push(...packetize(n, stream.codec, 1400));
      nals.forEach((p, i) => sendPacket(p, i === nals.length - 1));
      frame++;
      ts = (ts + step) >>> 0;
      const next = start + (frame * 1000) / stream.fps;
      session.timer = setTimeout(tick, Math.max(0, next - Date.now()));
    };
    tick();
  }
}

module.exports = { RtspServer, loadStream, splitAnnexB, sdpFor };
