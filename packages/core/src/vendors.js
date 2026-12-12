'use strict';
/**
 * Vendor knowledge: well-known RTSP paths / snapshot paths and helpers to build
 * stream URLs with or without embedded credentials.
 */

const VENDORS = [
  { id: 'hikvision', name: 'Hikvision', match: /hikvision|hikv|ds-2c|hik-?connect|ezviz|hiwatch/i,
    rtsp: ['/Streaming/Channels/101', '/Streaming/Channels/102', '/h264/ch1/main/av_stream'],
    snapshot: ['/ISAPI/Streaming/channels/101/picture'] },
  { id: 'dahua', name: 'Dahua', match: /dahua|dh-|ipc-hfw|ipc-hdw|amcrest|lorex/i,
    rtsp: ['/cam/realmonitor?channel=1&subtype=0', '/cam/realmonitor?channel=1&subtype=1'],
    snapshot: ['/cgi-bin/snapshot.cgi'] },
  { id: 'axis', name: 'Axis', match: /axis/i, rtsp: ['/axis-media/media.amp'], snapshot: ['/axis-cgi/jpg/image.cgi'] },
  { id: 'reolink', name: 'Reolink', match: /reolink/i, rtsp: ['/h264Preview_01_main', '/h264Preview_01_sub', '/Preview_01_main'], snapshot: [] },
  { id: 'uniview', name: 'Uniview', match: /uniview|unv/i, rtsp: ['/unicast/c1/s0/live', '/unicast/c1/s1/live', '/media/video1'], snapshot: [] },
  { id: 'hanwha', name: 'Hanwha / Samsung Techwin', match: /hanwha|wisenet|samsung techwin/i, rtsp: ['/profile2/media.smp', '/profile1/media.smp'], snapshot: [] },
  { id: 'tplink', name: 'TP-Link Tapo', match: /tp-?link|tapo|vigi/i, rtsp: ['/stream1', '/stream2'], snapshot: [] },
  { id: 'foscam', name: 'Foscam', match: /foscam/i, rtsp: ['/videoMain', '/videoSub'], snapshot: ['/cgi-bin/CGIProxy.fcgi?cmd=snapPicture2'] },
  { id: 'vivotek', name: 'Vivotek', match: /vivotek/i, rtsp: ['/live.sdp', '/live1s1.sdp'], snapshot: ['/cgi-bin/viewer/video.jpg'] },
  { id: 'bosch', name: 'Bosch', match: /bosch/i, rtsp: ['/rtsp_tunnel', '/?h26x=4&line=1'], snapshot: ['/snap.jpg'] },
  { id: 'ubiquiti', name: 'Ubiquiti', match: /ubiquiti|unifi|ubnt/i, rtsp: ['/s0', '/s1', '/live/ch00_0'], snapshot: ['/snap.jpeg'] },
  { id: 'mobotix', name: 'Mobotix', match: /mobotix/i, rtsp: ['/mobotix.h264'], snapshot: ['/record/current.jpg'] },
  { id: 'wyze', name: 'Wyze', match: /wyze/i, rtsp: ['/live'], snapshot: [] },
  { id: 'mediamtx', name: 'Camera Finder Simulator', match: /simulator|mediamtx/i, rtsp: ['/live/main', '/live/sub'], snapshot: ['/snapshot.jpg'] },
];

const GENERIC_RTSP_PATHS = [
  '/',
  '/live',
  '/live/main',
  '/live/ch0',
  '/live.sdp',
  '/stream1',
  '/stream',
  '/h264',
  '/video1',
  '/media/video1',
  '/11',
  '/onvif1',
  '/ch0_0.h264',
  '/cam/realmonitor?channel=1&subtype=0',
  '/Streaming/Channels/101',
  '/h264Preview_01_main',
  '/axis-media/media.amp',
  '/unicast/c1/s0/live',
];

function guessVendor(...texts) {
  const hay = texts.filter(Boolean).join(' ');
  if (!hay) return null;
  return VENDORS.find((v) => v.match.test(hay)) || null;
}

/** Candidate RTSP paths: vendor-specific first, then generic, de-duplicated. */
function rtspPathCandidates(vendor) {
  const list = [];
  if (vendor) list.push(...vendor.rtsp);
  for (const p of GENERIC_RTSP_PATHS) if (!list.includes(p)) list.push(p);
  return list;
}

function buildUrl(scheme, host, port, path, username, password) {
  const defPort = scheme === 'rtsp' ? 554 : scheme === 'rtsps' ? 322 : scheme === 'https' ? 443 : 80;
  const auth = username ? `${encodeURIComponent(username)}${password ? ':' + encodeURIComponent(password) : ''}@` : '';
  const portPart = port && port !== defPort ? `:${port}` : '';
  const p = path ? (path[0] === '/' ? path : '/' + path) : '/';
  return `${scheme}://${auth}${host}${portPart}${p}`;
}

/** Parse rtsp://user:pass@host:port/path into parts (credentials decoded). */
function parseUrl(url) {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?([^#]*)?/i.exec(url || '');
  if (!m) return null;
  const dec = (s) => {
    try {
      return s ? decodeURIComponent(s) : '';
    } catch (e) {
      return s || '';
    }
  };
  const scheme = m[1].toLowerCase();
  const defPort = scheme === 'rtsp' ? 554 : scheme === 'rtsps' ? 322 : scheme === 'https' ? 443 : 80;
  return {
    scheme,
    username: dec(m[2]),
    password: dec(m[3]),
    host: m[4],
    port: m[5] ? parseInt(m[5], 10) : defPort,
    explicitPort: !!m[5],
    path: m[6] || '/',
  };
}

/** Insert credentials into a URL (replacing any existing ones). */
function withCredentials(url, username, password) {
  const p = parseUrl(url);
  if (!p) return url;
  return buildUrl(p.scheme, p.host, p.explicitPort ? p.port : null, p.path, username || '', password || '');
}

function stripCredentials(url) {
  const p = parseUrl(url);
  if (!p) return url;
  return buildUrl(p.scheme, p.host, p.explicitPort ? p.port : null, p.path, '', '');
}

/** URL safe to display: password replaced by asterisks. */
function maskUrl(url) {
  const p = parseUrl(url);
  if (!p || !p.username) return url;
  return buildUrl(p.scheme, p.host, p.explicitPort ? p.port : null, p.path, p.username, p.password ? '****' : '').replace('%2A%2A%2A%2A', '****');
}

/**
 * rtsp://host[:port]/path -> rtsps://host:port/path for a camera that serves RTSP over TLS on its
 * RTSP port. The port is kept explicit (rtsps defaults to 322, these cameras use 554).
 */
function toRtsps(url) {
  const p = parseUrl(url);
  if (!p || p.scheme !== 'rtsp') return url;
  return `rtsps://${p.username ? `${encodeURIComponent(p.username)}${p.password ? ':' + encodeURIComponent(p.password) : ''}@` : ''}${p.host}:${p.port}${p.path}`;
}

module.exports = { VENDORS, GENERIC_RTSP_PATHS, guessVendor, rtspPathCandidates, buildUrl, parseUrl, withCredentials, stripCredentials, maskUrl, toRtsps };
