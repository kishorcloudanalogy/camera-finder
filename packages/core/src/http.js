'use strict';
/**
 * Transport-agnostic HTTP helper with automatic Basic/Digest retry.
 *
 * A "transport" is a function:
 *   ({ url, method, headers, body, timeout }) => Promise<{ status, headers, body }>
 * where response header names are lower-case and body is a string.
 * Platform packages supply transports (Node http, XHR, RN fetch).
 */
const { parseChallenges, pickChallenge, buildAuthorization } = require('./auth');

function pathAndQuery(url) {
  const m = /^[a-z]+:\/\/[^/]+(\/[^#]*)?/i.exec(url);
  return (m && m[1]) || '/';
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : v;
}

function createHttpClient(transport) {
  const digestState = {};
  const challengeCache = {};

  async function request(opts, creds) {
    const method = opts.method || 'GET';
    const headers = Object.assign({}, opts.headers || {});
    const hostKey = (/^[a-z]+:\/\/([^/]+)/i.exec(opts.url) || [])[1] || opts.url;
    const hasCreds = creds && (creds.username || creds.password);
    // pre-emptively reuse a known challenge for this host (saves a round trip)
    if (hasCreds && challengeCache[hostKey]) {
      const auth = buildAuthorization(challengeCache[hostKey], {
        username: creds.username || '',
        password: creds.password || '',
        method,
        uri: pathAndQuery(opts.url),
        state: digestState[hostKey] || (digestState[hostKey] = {}),
      });
      if (auth) headers.Authorization = auth;
    }
    let res = await transport({ url: opts.url, method, headers, body: opts.body, timeout: opts.timeout });
    if (res.status === 401 && hasCreds) {
      const raw = res.headers && res.headers['www-authenticate'];
      const challenge = pickChallenge(parseChallenges(raw));
      if (challenge) {
        challengeCache[hostKey] = challenge;
        const st = (digestState[hostKey] = {});
        headers.Authorization = buildAuthorization(challenge, {
          username: creds.username || '',
          password: creds.password || '',
          method,
          uri: pathAndQuery(opts.url),
          state: st,
        });
        res = await transport({ url: opts.url, method, headers, body: opts.body, timeout: opts.timeout });
      }
    }
    return res;
  }

  return { request };
}

module.exports = { createHttpClient, pathAndQuery, headerValue };
