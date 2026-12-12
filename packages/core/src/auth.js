'use strict';
/**
 * HTTP / RTSP authentication helpers (RFC 7617 Basic, RFC 7616 / 2617 Digest).
 * Shared by the ONVIF SOAP client and the RTSP client.
 */
const { md5, sha256, base64Encode, toHex, randomBytes } = require('./hash');

/** Parse one or more WWW-Authenticate header values. Returns best challenge. */
function parseChallenges(headerValue) {
  const values = Array.isArray(headerValue) ? headerValue : headerValue ? [headerValue] : [];
  const challenges = [];
  for (const v of values) {
    // A single header may contain several challenges: "Digest ..., Basic realm=..."
    const re = /(Digest|Basic|Bearer)\s+/gi;
    let match;
    const starts = [];
    while ((match = re.exec(v))) starts.push({ idx: match.index, scheme: match[1] });
    starts.forEach((s, k) => {
      const end = k + 1 < starts.length ? starts[k + 1].idx : v.length;
      const params = parseAuthParams(v.slice(s.idx + s.scheme.length, end));
      challenges.push(Object.assign({ scheme: s.scheme.toLowerCase() }, params));
    });
  }
  return challenges;
}

function parseAuthParams(str) {
  const out = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let m;
  while ((m = re.exec(str))) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
  }
  return out;
}

function pickChallenge(challenges) {
  if (!challenges || !challenges.length) return null;
  const digests = challenges.filter((c) => c.scheme === 'digest');
  // Prefer SHA-256 if offered, then MD5
  const sha = digests.find((c) => /sha-256/i.test(c.algorithm || ''));
  return sha || digests[0] || challenges.find((c) => c.scheme === 'basic') || null;
}

function basicHeader(username, password) {
  return 'Basic ' + base64Encode(String(username || '') + ':' + String(password || ''));
}

/**
 * Build the Authorization header for a challenge.
 * state: { nc } object kept by caller to increase nonce count per nonce.
 */
function buildAuthorization(challenge, { username, password, method, uri, state }) {
  if (!challenge) return null;
  if (challenge.scheme === 'basic') return basicHeader(username, password);
  if (challenge.scheme !== 'digest') return null;
  const algorithm = (challenge.algorithm || 'MD5').toUpperCase();
  const sess = algorithm.endsWith('-SESS');
  const hash = algorithm.startsWith('SHA-256') ? sha256 : md5;
  const realm = challenge.realm || '';
  const nonce = challenge.nonce || '';
  const qopList = (challenge.qop || '').split(',').map((q) => q.trim()).filter(Boolean);
  const qop = qopList.includes('auth') ? 'auth' : qopList[0] || '';
  const st = state || {};
  if (st.nonce !== nonce) {
    st.nonce = nonce;
    st.nc = 0;
  }
  st.nc = (st.nc || 0) + 1;
  const nc = ('00000000' + st.nc.toString(16)).slice(-8);
  const cnonce = toHex(randomBytes(8));
  let ha1 = hash(`${username}:${realm}:${password}`);
  if (sess) ha1 = hash(`${ha1}:${nonce}:${cnonce}`);
  const ha2 = hash(`${method}:${uri}`);
  const response = qop ? hash(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : hash(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
  ];
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`);
  if (challenge.opaque !== undefined) parts.push(`opaque="${challenge.opaque}"`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  return 'Digest ' + parts.join(', ');
}

module.exports = { parseChallenges, parseAuthParams, pickChallenge, buildAuthorization, basicHeader };
