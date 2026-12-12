'use strict';
/**
 * RTSP 1.0 client (RFC 2326) with Basic/Digest auth and RTP-over-TCP (interleaved).
 *
 * Platform layers provide `connect(host, port, { timeout }) => Promise<socket>`
 * where socket = { write(Uint8Array|string), close(), onData(cb), onClose(cb) }.
 */
const { parseChallenges, pickChallenge, buildAuthorization } = require('../auth');
const { utf8Encode, utf8Decode, concatBytes } = require('../hash');
const { parseUrl, stripCredentials } = require('../vendors');
const { parseSdp, resolveControl } = require('./sdp');

const USER_AGENT = 'CameraFinder/1.0';

class RtspError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'RtspError';
    this.code = code || 'RTSP';
    this.status = status;
  }
}

function indexOfHeaderEnd(buf, from) {
  for (let i = from || 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

function parseRtpPacket(data) {
  if (data.length < 12) return null;
  const version = data[0] >> 6;
  if (version !== 2) return null;
  const padding = (data[0] >> 5) & 1;
  const extension = (data[0] >> 4) & 1;
  const csrcCount = data[0] & 0x0f;
  const marker = data[1] >> 7;
  const payloadType = data[1] & 0x7f;
  const seq = (data[2] << 8) | data[3];
  const timestamp = ((data[4] << 24) >>> 0) + (data[5] << 16) + (data[6] << 8) + data[7];
  const ssrc = ((data[8] << 24) >>> 0) + (data[9] << 16) + (data[10] << 8) + data[11];
  let offset = 12 + csrcCount * 4;
  if (extension) {
    if (offset + 4 > data.length) return null;
    const extLen = (data[offset + 2] << 8) | data[offset + 3];
    offset += 4 + extLen * 4;
  }
  let end = data.length;
  if (padding) end -= data[data.length - 1];
  if (offset > end) return null;
  return { marker: !!marker, payloadType, seq, timestamp, ssrc, payload: data.subarray(offset, end) };
}

class RtspClient {
  constructor({ url, username, password, connect, timeout }) {
    if (!connect) throw new Error('RtspClient requires a connect() implementation');
    const parsed = parseUrl(url);
    if (!parsed || !/^rtsps?$/.test(parsed.scheme)) throw new RtspError('Invalid RTSP URL', 'URL');
    this.connectImpl = connect;
    this.url = stripCredentials(url);
    this.host = parsed.host.replace(/^\[|\]$/g, '');
    this.port = parsed.port;
    this.username = username !== undefined && username !== null && username !== '' ? username : parsed.username;
    this.password = password !== undefined && password !== null && password !== '' ? password : parsed.password;
    this.timeout = timeout || 8000;
    this.cseq = 0;
    this.socket = null;
    this.buffer = new Uint8Array(0);
    this.pending = null;
    this.session = '';
    this.sessionTimeout = 60;
    this.challenge = null;
    this.digestState = {};
    this.onInterleaved = null;
    this.onClose = null;
    this.closed = false;
    this.keepAliveTimer = null;
    this.publicMethods = [];
    this.lastServer = '';
    // RTSP over TLS: rtsps:// URLs, or detected automatically when a camera with TLS enabled on its
    // RTSP port (e.g. CP PLUS / Dahua "RTSP over TLS") drops a plain-text request without answering.
    this.tls = parsed.scheme === 'rtsps';
    this.tlsDetected = false;
    this.bytesReceived = 0;
    this.playing = false;
  }

  /** The URL as it is actually used: rtsps:// when the session runs over TLS. */
  get effectiveUrl() {
    return this.tls ? this.url.replace(/^rtsp:/i, 'rtsps:') : this.url;
  }

  async connect() {
    if (this.socket) return;
    if (this.tls && !this.connectImpl.supportsTls) {
      throw new RtspError('This camera uses RTSP over TLS (rtsps), which this platform cannot open', 'TLS');
    }
    try {
      this.socket = await this.connectImpl(this.host, this.port, { timeout: this.timeout, tls: this.tls, servername: this.host });
    } catch (e) {
      throw new RtspError(`Cannot connect to ${this.host}:${this.port}${this.tls ? ' (TLS)' : ''} (${e.message})`, 'NETWORK');
    }
    const sock = this.socket;
    sock.onData((chunk) => {
      if (this.socket === sock) this._onData(chunk instanceof Uint8Array ? chunk : utf8Encode(String(chunk)));
    });
    sock.onClose((err) => {
      if (this.socket !== sock) return; // an abandoned connection (e.g. plain attempt before TLS)
      const wasClosed = this.closed;
      this.closed = true;
      this._stopKeepAlive();
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(new RtspError('Connection closed by camera' + (err ? `: ${err.message || err}` : ''), 'NETWORK'));
      }
      // Report drops of a playing session only; failures during setup reject the pending request
      // (and a plain-text attempt on a TLS port is retried over TLS).
      if (!wasClosed && this.playing && this.onClose) this.onClose(err);
    });
  }

  _onData(chunk) {
    this.bytesReceived += chunk.length;
    this.buffer = this.buffer.length ? concatBytes([this.buffer, chunk]) : chunk;
    for (;;) {
      const b = this.buffer;
      if (!b.length) return;
      if (b[0] === 0x24) {
        // '$' interleaved binary frame
        if (b.length < 4) return;
        const channel = b[1];
        const len = (b[2] << 8) | b[3];
        if (b.length < 4 + len) return;
        const payload = b.slice(4, 4 + len);
        this.buffer = b.subarray(4 + len);
        if (this.onInterleaved) this.onInterleaved(channel, payload);
        continue;
      }
      const headerEnd = indexOfHeaderEnd(b, 0);
      if (headerEnd === -1) {
        // resync: drop garbage before next '$' or 'RTSP'
        if (b.length > 65536) this.buffer = new Uint8Array(0);
        return;
      }
      const head = utf8Decode(b.subarray(0, headerEnd));
      const lines = head.split('\r\n');
      const headers = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx === -1) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (headers[k] === undefined) headers[k] = v;
        else headers[k] = [].concat(headers[k], v);
      }
      const contentLength = parseInt(headers['content-length'], 10) || 0;
      if (b.length < headerEnd + 4 + contentLength) return;
      const body = utf8Decode(b.subarray(headerEnd + 4, headerEnd + 4 + contentLength));
      this.buffer = b.subarray(headerEnd + 4 + contentLength);
      const first = lines[0];
      const m = /^RTSP\/\d\.\d\s+(\d{3})\s*(.*)$/.exec(first);
      if (m) {
        const res = { status: parseInt(m[1], 10), statusText: m[2], headers, body };
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.resolve(res);
        }
      } else if (/^[A-Z_]+\s+\S+\s+RTSP\/1\.0/.test(first)) {
        // server -> client request (e.g. GET_PARAMETER / OPTIONS keep-alive): acknowledge
        const cseq = headers.cseq || '0';
        this._write(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\nUser-Agent: ${USER_AGENT}\r\n\r\n`);
      } else {
        // unknown data; skip a byte to resynchronise
        this.buffer = b.subarray(1);
      }
    }
  }

  _write(data) {
    if (!this.socket || this.closed) throw new RtspError('Not connected', 'NETWORK');
    this.socket.write(typeof data === 'string' ? utf8Encode(data) : data);
  }

  _send(method, url, extraHeaders) {
    return new Promise((resolve, reject) => {
      if (this.pending) {
        reject(new RtspError('Concurrent RTSP request', 'STATE'));
        return;
      }
      this.cseq++;
      let req = `${method} ${url} RTSP/1.0\r\nCSeq: ${this.cseq}\r\nUser-Agent: ${USER_AGENT}\r\n`;
      if (this.challenge && this.username) {
        req += `Authorization: ${buildAuthorization(this.challenge, {
          username: this.username,
          password: this.password || '',
          method,
          uri: url,
          state: this.digestState,
        })}\r\n`;
      }
      if (this.session) req += `Session: ${this.session}\r\n`;
      for (const k of Object.keys(extraHeaders || {})) req += `${k}: ${extraHeaders[k]}\r\n`;
      req += '\r\n';
      const timer = setTimeout(() => {
        if (this.pending && this.pending.timer === timer) {
          this.pending = null;
          reject(new RtspError(`${method} timed out`, 'TIMEOUT'));
        }
      }, this.timeout);
      this.pending = {
        timer,
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      try {
        this._write(req);
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      }
    });
  }

  request(method, url, headers) {
    return this._withTlsFallback(() => this._request(method, url, headers));
  }

  async _withTlsFallback(fn) {
    try {
      return await fn();
    } catch (e) {
      // Plain-text request on a TLS port: the camera closes the connection without sending anything.
      if (e.code === 'NETWORK' && !this.tls && this.bytesReceived === 0 && this.connectImpl.supportsTls && /closed|reset|ended/i.test(e.message)) {
        this._resetConnection();
        this.tls = true;
        this.tlsDetected = true;
        return fn();
      }
      throw e;
    }
  }

  _resetConnection() {
    const s = this.socket;
    this.socket = null;
    this.closed = false;
    this.buffer = new Uint8Array(0);
    this.pending = null;
    this.challenge = null;
    this.digestState = {};
    this.session = '';
    if (s) {
      try {
        s.close();
      } catch (e) {
        /* already closed */
      }
    }
  }

  async _request(method, url, headers) {
    await this.connect();
    let res = await this._send(method, url || this.url, headers);
    if (res.headers.server) this.lastServer = String(res.headers.server);
    if (res.status === 401) {
      const challenge = pickChallenge(parseChallenges(res.headers['www-authenticate']));
      const already = !!this.challenge && challenge && challenge.nonce === this.challenge.nonce && !/stale=true/i.test(String(res.headers['www-authenticate']));
      if (!challenge || !this.username || already) {
        throw new RtspError(this.username ? 'Invalid username or password' : 'Camera requires a username and password', 'AUTH', 401);
      }
      this.challenge = challenge;
      this.digestState = {};
      res = await this._send(method, url || this.url, headers);
      if (res.status === 401) throw new RtspError('Invalid username or password', 'AUTH', 401);
    }
    return res;
  }

  async options() {
    const res = await this.request('OPTIONS', this.url);
    this.publicMethods = String(res.headers.public || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    return res;
  }

  async describe() {
    const res = await this.request('DESCRIBE', this.url, { Accept: 'application/sdp' });
    if (res.status !== 200) throw new RtspError(`DESCRIBE failed: ${res.status} ${res.statusText}`, res.status === 404 ? 'NOT_FOUND' : 'RTSP', res.status);
    const base = String(res.headers['content-base'] || res.headers['content-location'] || this.url);
    const sdp = parseSdp(res.body);
    const sessionControl = sdp.session.control;
    const baseUrl = sessionControl && /^rtsps?:/i.test(sessionControl) ? sessionControl : base;
    for (const m of sdp.media) m.controlUrl = resolveControl(baseUrl, m.control);
    return { sdp, base: baseUrl, raw: res.body, server: this.lastServer };
  }

  async setup(controlUrl, channel) {
    const res = await this.request('SETUP', controlUrl, { Transport: `RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1}` });
    if (res.status !== 200) throw new RtspError(`SETUP failed: ${res.status} ${res.statusText}`, 'RTSP', res.status);
    const sess = String(res.headers.session || '');
    const parts = sess.split(';');
    this.session = parts[0].trim();
    const to = /timeout=(\d+)/i.exec(sess);
    if (to) this.sessionTimeout = parseInt(to[1], 10) || 60;
    const tr = String(res.headers.transport || '');
    const il = /interleaved=(\d+)(?:-(\d+))?/i.exec(tr);
    return { channel: il ? parseInt(il[1], 10) : channel, transport: tr };
  }

  async play() {
    const res = await this.request('PLAY', this.url, { Range: 'npt=0.000-' });
    if (res.status !== 200) throw new RtspError(`PLAY failed: ${res.status} ${res.statusText}`, 'RTSP', res.status);
    this.playing = true;
    this._startKeepAlive();
    return res;
  }

  _startKeepAlive() {
    this._stopKeepAlive();
    const interval = Math.max(5, Math.min(30, Math.floor(this.sessionTimeout / 2))) * 1000;
    this.keepAliveTimer = setInterval(() => {
      if (this.closed || this.pending) return;
      const method = this.publicMethods.includes('GET_PARAMETER') ? 'GET_PARAMETER' : 'OPTIONS';
      this.request(method, this.url).catch(() => {});
    }, interval);
  }

  _stopKeepAlive() {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
  }

  async teardown() {
    this._stopKeepAlive();
    if (this.socket && !this.closed && this.session) {
      try {
        this.cseq++;
        this._write(`TEARDOWN ${this.url} RTSP/1.0\r\nCSeq: ${this.cseq}\r\nUser-Agent: ${USER_AGENT}\r\nSession: ${this.session}\r\n\r\n`);
      } catch (e) {
        /* ignore */
      }
    }
    this.close();
  }

  close() {
    this._stopKeepAlive();
    this.closed = true;
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(new RtspError('Connection closed', 'CLOSED'));
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch (e) {
        /* ignore */
      }
    }
    this.socket = null;
  }
}

/**
 * Check whether an RTSP URL serves a stream. Never throws: returns a result.
 * { ok, status, requiresAuth, authFailed, sdp, server, error }
 */
async function probeRtsp({ url, username, password, connect, timeout }) {
  let client;
  try {
    client = new RtspClient({ url, username, password, connect, timeout: timeout || 4000 });
    const d = await client.describe();
    return { ok: true, status: 200, sdp: d.sdp, server: d.server, url: client.url, tls: client.tls };
  } catch (e) {
    return {
      ok: false,
      status: e.status || 0,
      requiresAuth: e.code === 'AUTH',
      authFailed: e.code === 'AUTH' && !!(username || (client && client.username)),
      notFound: e.code === 'NOT_FOUND' || e.status === 404,
      server: client ? client.lastServer : '',
      error: e.message,
      code: e.code,
    };
  } finally {
    if (client) client.close();
  }
}

/** Lightweight "is this an RTSP server?" check (OPTIONS on '/'). */
async function isRtspServer({ host, port, connect, timeout }) {
  const client = new RtspClient({ url: `rtsp://${host}:${port || 554}/`, connect, timeout: timeout || 2500 });
  try {
    const r = await client._sendWithConnect();
    return { ok: true, server: String(r.headers.server || ''), status: r.status, public: String(r.headers.public || ''), tls: client.tls };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    client.close();
  }
}

RtspClient.prototype._sendWithConnect = function () {
  return this._withTlsFallback(async () => {
    await this.connect();
    return this._send('OPTIONS', this.url);
  });
};

module.exports = { RtspClient, RtspError, parseRtpPacket, probeRtsp, isRtspServer, USER_AGENT };
