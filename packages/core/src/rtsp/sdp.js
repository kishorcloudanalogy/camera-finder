'use strict';
/** Session Description Protocol (RFC 4566) parser, focused on RTSP camera streams. */

function parseFmtp(str) {
  const out = {};
  for (const part of String(str).split(';')) {
    const i = part.indexOf('=');
    if (i === -1) {
      if (part.trim()) out[part.trim().toLowerCase()] = '';
      continue;
    }
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

function parseSdp(text) {
  const session = { name: '', info: '', control: '', range: '', tool: '', attributes: {} };
  const media = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length < 2 || line[1] !== '=') continue;
    const type = line[0];
    const value = line.slice(2);
    if (type === 'm') {
      const [mtype, port, proto, ...fmts] = value.split(/\s+/);
      cur = { type: mtype, port: parseInt(port, 10) || 0, proto, formats: fmts.map((f) => parseInt(f, 10)), rtpmap: {}, fmtp: {}, control: '', attributes: {} };
      media.push(cur);
      continue;
    }
    const target = cur || session;
    if (type === 's' && !cur) session.name = value;
    else if (type === 'i') target.info = value;
    else if (type === 'a') {
      const idx = value.indexOf(':');
      const key = idx === -1 ? value : value.slice(0, idx);
      const val = idx === -1 ? '' : value.slice(idx + 1);
      if (key === 'control') target.control = val.trim();
      else if (key === 'range' && !cur) session.range = val;
      else if (key === 'tool' && !cur) session.tool = val;
      else if (key === 'rtpmap' && cur) {
        const m = /^(\d+)\s+([^/]+)\/(\d+)(?:\/(.+))?/.exec(val);
        if (m) cur.rtpmap[m[1]] = { encoding: m[2].toUpperCase(), clockRate: parseInt(m[3], 10), params: m[4] || '' };
      } else if (key === 'fmtp' && cur) {
        const m = /^(\d+)\s+(.*)$/.exec(val);
        if (m) cur.fmtp[m[1]] = parseFmtp(m[2]);
      } else if (key === 'framerate' && cur) cur.framerate = parseFloat(val);
      else if (key === 'x-dimensions' && cur) {
        const d = val.split(',').map((x) => parseInt(x, 10));
        if (d.length === 2) cur.dimensions = { width: d[0], height: d[1] };
      } else target.attributes[key] = val;
    }
  }
  for (const m of media) {
    const pt = m.formats[0];
    const map = m.rtpmap[pt] || {};
    m.payloadType = pt;
    m.encoding = map.encoding || (pt === 26 ? 'JPEG' : pt === 0 ? 'PCMU' : pt === 8 ? 'PCMA' : '');
    m.clockRate = map.clockRate || (m.type === 'video' ? 90000 : 8000);
    m.parameters = m.fmtp[pt] || {};
  }
  return { session, media };
}

/** Resolve a media control attribute against the RTSP base URL. */
function resolveControl(base, control) {
  if (!control || control === '*') return base;
  if (/^rtsps?:\/\//i.test(control)) return control;
  const b = base.endsWith('/') ? base : base + '/';
  return b + control.replace(/^\//, '');
}

module.exports = { parseSdp, parseFmtp, resolveControl };
