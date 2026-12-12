'use strict';
/**
 * Builds the rows shown in the "Camera details" grid. Shared by every UI
 * (web for webOS / Tizen / Electron and React Native for Android / iOS).
 */
const { withCredentials, maskUrl } = require('./vendors');

function fmtResolution(w, h) {
  return w && h ? `${w} × ${h}` : '';
}
function fmtFps(f) {
  return f ? `${Math.round(f * 100) / 100} fps` : '';
}
function fmtBitrate(kbps) {
  if (!kbps) return '';
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`;
}

function row(label, value, extra) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return null;
  return Object.assign({ label, value: Array.isArray(value) ? value.join(', ') : String(value) }, extra || {});
}

function section(title, rows) {
  const r = rows.filter(Boolean);
  return r.length ? { title, rows: r } : null;
}

const SOURCE_LABEL = { 'ws-discovery': 'ONVIF WS-Discovery', 'port-scan': 'Network port scan', 'http-scan': 'ONVIF HTTP scan', manual: 'Added manually' };

function ipCameraSections({ camera, details, stream, stats, username, password }) {
  const d = details || {};
  const cam = camera || {};
  const info = d.deviceInfo || {};
  const net = d.network || {};
  const user = username !== undefined ? username : d.username || '';
  const pass = password !== undefined ? password : d.password || '';
  const vid = stream || {};
  // The camera may serve the ONVIF-reported rtsp:// URL over TLS: show the URL actually in use.
  const streamUrl = vid.url && stats && stats.tls ? vid.url.replace(/^rtsp:/i, 'rtsps:') : vid.url;
  const liveUrl = streamUrl ? withCredentials(streamUrl, user, pass) : '';
  return [
    section('Camera', [
      row('Name', cam.displayName || cam.name),
      row('Type', cam.onvif || (d.onvif && d.onvif.onvif) ? 'IP camera (ONVIF)' : 'IP camera (RTSP)'),
      row('Manufacturer', info.manufacturer || cam.manufacturer || cam.vendor),
      row('Model', info.model || cam.model),
      row('Firmware', info.firmwareVersion),
      row('Serial number', info.serialNumber),
      row('Hardware ID', info.hardwareId || cam.hardware),
      row('Hostname', d.hostname),
      row('Location', cam.location),
      row('RTSP server', cam.rtspServer),
    ]),
    section('Network', [
      row('IP address', cam.ip, { copy: true }),
      row('MAC address', d.mac || cam.mac || net.mac, { copy: true }),
      row('Subnet prefix', net.prefixLength ? `/${net.prefixLength}` : ''),
      row('Addressing', net.ipv4 ? (net.dhcp ? 'DHCP' : 'Static') : ''),
      row('HTTP / ONVIF port', d.httpPort || cam.httpPort),
      row('RTSP port', d.rtspPort || cam.rtspPort),
      row('Open ports', cam.openPorts),
      row('Discovered by', (cam.sources || []).map((s) => SOURCE_LABEL[s] || s)),
    ]),
    section('Access', [
      row('Username', user || '(none)'),
      row('Password', pass || '(none)', pass ? { secret: true } : null),
      row('Live stream URL', liveUrl, { secret: !!pass, masked: maskUrl(liveUrl), copy: true }),
      row('Stream URL (no credentials)', streamUrl, { copy: true }),
      row('Snapshot URL', vid.snapshotUrl, { copy: true }),
      row('ONVIF service URL', d.onvifUrl || cam.xaddr, { copy: true }),
      row('ONVIF endpoint', cam.endpoint),
    ]),
    section('Stream', [
      row('Profile', vid.name),
      row('Encoding', (stats && stats.encoding) || vid.encoding),
      row('Codec string', stats && stats.codec),
      row('Codec profile', stats && stats.profile),
      row('Resolution', stats && stats.width ? fmtResolution(stats.width, stats.height) : fmtResolution(vid.width, vid.height)),
      row('Frame rate (configured)', fmtFps(vid.fps)),
      row('Frame rate (measured)', stats && stats.fps ? fmtFps(stats.fps) : ''),
      row('Bitrate limit', vid.bitrate ? fmtBitrate(vid.bitrate) : ''),
      row('Bitrate (measured)', stats && stats.bitrateKbps ? fmtBitrate(stats.bitrateKbps) : ''),
      row('Audio', vid.audio),
      row('PTZ', vid.ptz === undefined ? '' : vid.ptz ? 'Supported' : 'Not supported'),
      row('Transport', stats && stats.transport),
      row('Player', stats && stats.player),
      row('Stream source', vid.source ? { onvif: 'ONVIF GetStreamUri', probe: 'RTSP path probe', manual: 'Manual', guess: 'Vendor default (unverified)' }[vid.source] : ''),
    ]),
    section('Device clock', [row('Camera time (UTC)', d.time && d.time.utc), row('Time zone', d.time && d.time.timeZone)]),
    section('Notes', (d.errors || []).slice(0, 6).map((e, i) => row(`#${i + 1}`, e))),
  ].filter(Boolean);
}

function usbCameraSections({ camera, settings, capabilities, stats }) {
  const cam = camera || {};
  const s = settings || {};
  const c = capabilities || {};
  const range = (r) => (r && (r.min !== undefined || r.max !== undefined) ? `${r.min} – ${r.max}` : '');
  return [
    section('Camera', [
      row('Name', cam.displayName || cam.name || cam.label),
      row('Type', cam.kind || 'USB camera'),
      row('Connection', cam.connection || 'USB / local device'),
      row('Manufacturer', cam.manufacturer),
      row('Model', cam.model),
      row('Facing / position', s.facingMode || cam.position),
      row('Device ID', cam.deviceId, { copy: true }),
      row('Group ID', cam.groupId),
    ]),
    section('Stream', [
      row('Live stream URL', cam.streamUrl || 'Local capture stream (no network URL)'),
      row('Resolution', fmtResolution(s.width, s.height)),
      row('Frame rate', fmtFps(s.frameRate)),
      row('Aspect ratio', s.aspectRatio ? Number(s.aspectRatio).toFixed(3) : ''),
      row('Resize mode', s.resizeMode),
      row('Measured frame rate', stats && stats.fps ? fmtFps(stats.fps) : ''),
      row('Player', stats && stats.player),
    ]),
    section('Capabilities', [
      row('Width range', range(c.width)),
      row('Height range', range(c.height)),
      row('Frame-rate range', range(c.frameRate)),
      row('Supported resolutions', c.resolutions),
      row('Formats', c.formats),
      row('Focus modes', c.focusMode),
      row('Exposure modes', c.exposureMode),
      row('Zoom range', range(c.zoom)),
      row('Torch', c.torch === undefined ? '' : c.torch ? 'Yes' : 'No'),
    ]),
  ].filter(Boolean);
}

module.exports = { ipCameraSections, usbCameraSections, fmtResolution, fmtFps, fmtBitrate };
