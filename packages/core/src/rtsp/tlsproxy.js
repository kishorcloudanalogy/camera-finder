'use strict';
/**
 * Local RTSP -> RTSP-over-TLS relay.
 *
 * Players without RTSP-over-TLS support (libVLC on Android / iOS) connect to
 * rtsp://127.0.0.1:<port>/<path> in plain text; every connection is relayed to the
 * camera over TLS. The relay rewrites URLs both ways (request lines, Content-Base,
 * SDP control URLs) and answers the camera's Digest / Basic challenges itself, because
 * a digest computed by the player covers the local URL, not the camera's.
 * Interleaved RTP / RTCP frames ('$') pass through untouched.
 *
 * Platform-independent: `listen(onConnection)` and `connect(host, port, { tls })` are
 * injected; sockets are { write(Uint8Array|string), close(), onData(cb), onClose(cb) }.
 */
const { parseChallenges, pickChallenge, buildAuthorization } = require('../auth');
const { parseUrl } = require('../vendors');
const { utf8Encode, utf8Decode, concatBytes } = require('../hash');

function headerEnd(buf) {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

/** Takes one RTSP message or one interleaved frame off the front of buf. */
function takeMessage(buf) {
  if (!buf.length) return null;
  if (buf[0] === 0x24) {
    if (buf.length < 4) return null;
    const len = (buf[2] << 8) | buf[3];
    if (buf.length < 4 + len) return null;
    return { frame: buf.subarray(0, 4 + len), rest: buf.subarray(4 + len) };
  }
  const end = headerEnd(buf);
  if (end === -1) return null;
  const lines = utf8Decode(buf.subarray(0, end)).split('\r\n');
  const headers = [];
  let contentLength = 0;
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    const name = lines[i].slice(0, idx).trim();
    const value = lines[i].slice(idx + 1).trim();
    if (/^content-length$/i.test(name)) contentLength = parseInt(value, 10) || 0;
    headers.push([name, value]);
  }
  if (buf.length < end + 4 + contentLength) return null;
  const body = utf8Decode(buf.subarray(end + 4, end + 4 + contentLength));
  return { start: lines[0], headers, body, rest: buf.subarray(end + 4 + contentLength) };
}

function header(msg, name) {
  const h = msg.headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
  return h ? h[1] : '';
}

function serialize(start, headers, body) {
  let out = start + '\r\n';
  for (const [k, v] of headers) {
    if (/^content-length$/i.test(k)) continue;
    out += `${k}: ${v}\r\n`;
  }
  const b = body ? utf8Encode(body) : null;
  if (b && b.length) out += `Content-Length: ${b.length}\r\n`;
  out += '\r\n';
  return b && b.length ? concatBytes([utf8Encode(out), b]) : utf8Encode(out);
}

/**
 * @param {object} o
 * @param {string} o.url            camera URL (rtsps:// or rtsp:// of a TLS port), credentials optional
 * @param {string} [o.username]
 * @param {string} [o.password]
 * @param {Function} o.connect      (host, port, { tls, timeout }) => Promise<socket>
 * @param {Function} o.listen       (onConnection(socket)) => Promise<{ port, close() }>
 * @param {boolean} [o.tls=true]    connect to the camera over TLS
 * @returns {Promise<{ url: string, port: number, close(): void }>}
 */
async function startRtspTlsProxy(o) {
  const cam = parseUrl(o.url);
  if (!cam) throw new Error('Invalid camera URL');
  const username = o.username || cam.username || '';
  const password = o.password || cam.password || '';
  const useTls = o.tls !== false;
  const camBase = `rtsp://${cam.host}:${cam.port}`;
  const camHostRe = new RegExp(`rtsps?://${cam.host.replace(/[.[\]]/g, '\\$&')}(?::\\d+)?`, 'gi');
  const open = new Set();
  let localBase = '';

  const toCamera = (s) => s.split(localBase).join(camBase);
  const toLocal = (s) => s.replace(camHostRe, localBase);

  function relay(client) {
    let upstream = null;
    let cliBuf = new Uint8Array(0);
    let upBuf = new Uint8Array(0);
    let challenge = null;
    let state = {};
    const pending = new Map(); // CSeq -> request (for transparent re-send after 401)
    let closed = false;
    const shut = () => {
      if (closed) return;
      closed = true;
      open.delete(shut);
      try {
        client.close();
      } catch (e) {
        /* closed */
      }
      if (upstream) {
        try {
          upstream.close();
        } catch (e) {
          /* closed */
        }
      }
    };
    open.add(shut);

    const sendRequest = (req) => {
      const headers = req.headers.filter(([k]) => !/^authorization$/i.test(k));
      if (challenge && username) {
        headers.push(['Authorization', buildAuthorization(challenge, { username, password, method: req.method, uri: req.uri, state })]);
      }
      upstream.write(serialize(`${req.method} ${req.uri} RTSP/1.0`, headers, req.body));
    };

    const fromClient = () => {
      for (;;) {
        const m = takeMessage(cliBuf);
        if (!m) return;
        cliBuf = m.rest;
        if (m.frame) {
          upstream.write(m.frame);
          continue;
        }
        const parts = m.start.split(' ');
        if (parts.length < 3) {
          // a response from the player to a camera-initiated request
          upstream.write(serialize(m.start, m.headers, m.body));
          continue;
        }
        const req = {
          method: parts[0],
          uri: toCamera(parts[1]),
          headers: m.headers.map(([k, v]) => [k, toCamera(v)]),
          body: m.body,
          retried: false,
        };
        pending.set(header(m, 'CSeq'), req);
        sendRequest(req);
      }
    };

    const fromCamera = () => {
      for (;;) {
        const m = takeMessage(upBuf);
        if (!m) return;
        upBuf = m.rest;
        if (m.frame) {
          client.write(m.frame);
          continue;
        }
        const cseq = header(m, 'CSeq');
        const req = pending.get(cseq);
        const status = /^RTSP\/\d\.\d\s+(\d{3})/.exec(m.start);
        if (status && status[1] === '401' && req && !req.retried && username) {
          const ch = pickChallenge(parseChallenges(m.headers.filter(([k]) => /^www-authenticate$/i.test(k)).map(([, v]) => v)));
          if (ch) {
            challenge = ch;
            state = {};
            req.retried = true;
            sendRequest(req);
            continue;
          }
        }
        if (status) pending.delete(cseq);
        client.write(serialize(m.start, m.headers.map(([k, v]) => [k, toLocal(v)]), toLocal(m.body)));
      }
    };

    // Hold player data until the camera connection is up.
    const queue = [];
    client.onData((d) => {
      if (closed) return;
      if (!upstream) {
        queue.push(d);
        return;
      }
      cliBuf = cliBuf.length ? concatBytes([cliBuf, d]) : d;
      fromClient();
    });
    client.onClose(shut);
    o.connect(cam.host, cam.port, { tls: useTls, servername: cam.host, timeout: o.timeout || 8000 }).then(
      (s) => {
        if (closed) {
          s.close();
          return;
        }
        upstream = s;
        s.onData((d) => {
          if (closed) return;
          upBuf = upBuf.length ? concatBytes([upBuf, d]) : d;
          fromCamera();
        });
        s.onClose(shut);
        if (queue.length) {
          cliBuf = concatBytes([cliBuf].concat(queue.splice(0)));
          fromClient();
        }
      },
      () => shut(),
    );
  }

  const server = await o.listen((sock) => relay(sock));
  localBase = `rtsp://127.0.0.1:${server.port}`;
  return {
    port: server.port,
    url: localBase + cam.path,
    close() {
      for (const shut of Array.from(open)) shut();
      server.close();
    },
  };
}

module.exports = { startRtspTlsProxy, takeMessage };
