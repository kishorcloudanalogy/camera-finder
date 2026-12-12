'use strict';
/**
 * Minimal fragmented-MP4 (ISO BMFF) muxer for one H.264 / H.265 video track.
 * Output is consumable by Media Source Extensions (Chromium, webOS, Electron).
 */

const TIMESCALE = 90000;

function u8(n) {
  return [n & 255];
}
function u16(n) {
  return [(n >> 8) & 255, n & 255];
}
function u32(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}
function u64(n) {
  const hi = Math.floor(n / 4294967296);
  const lo = n >>> 0;
  return u32(hi).concat(u32(lo));
}
function str4(s) {
  return [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)];
}

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function box(type, ...payload) {
  const parts = payload.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  let size = 8;
  for (const p of parts) size += p.length;
  return concat([new Uint8Array(u32(size).concat(str4(type))), ...parts]);
}

function fullBox(type, version, flags, ...payload) {
  return box(type, [version & 255, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...payload);
}

const MATRIX = [].concat(u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000));

function ftyp() {
  return box('ftyp', str4('isom'), u32(0x200), str4('isom'), str4('iso6'), str4('mp41'), str4('avc1'));
}

function mvhd() {
  return fullBox(
    'mvhd', 0, 0,
    [].concat(u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), MATRIX,
      u32(0), u32(0), u32(0), u32(0), u32(0), u32(0), u32(2)),
  );
}

function tkhd(width, height) {
  return fullBox(
    'tkhd', 0, 0x000003,
    [].concat(u32(0), u32(0), u32(1), u32(0), u32(0), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), MATRIX,
      u32(width << 16), u32(height << 16)),
  );
}

function mdhd() {
  return fullBox('mdhd', 0, 0, [].concat(u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0)));
}

function hdlr() {
  const name = 'VideoHandler';
  return fullBox('hdlr', 0, 0, [].concat(u32(0), str4('vide'), u32(0), u32(0), u32(0), name.split('').map((c) => c.charCodeAt(0)), [0]));
}

function sampleEntry(codecType, width, height, configBox) {
  const compressor = new Array(32).fill(0);
  const body = [].concat(
    [0, 0, 0, 0, 0, 0], u16(1), // reserved + data_reference_index
    u16(0), u16(0), u32(0), u32(0), u32(0),
    u16(width), u16(height),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    compressor, u16(0x0018), u16(0xffff),
  );
  return box(codecType, body, configBox);
}

function stbl(entry) {
  return box(
    'stbl',
    fullBox('stsd', 0, 0, u32(1), entry),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0)),
  );
}

/**
 * Build init segment.
 * track: { codec: 'h264' | 'h265', width, height, config (avcC / hvcC payload bytes) }
 */
function initSegment(track) {
  const isHevc = track.codec === 'h265';
  const cfg = box(isHevc ? 'hvcC' : 'avcC', track.config);
  const entry = sampleEntry(isHevc ? 'hvc1' : 'avc1', track.width, track.height, cfg);
  const minf = box(
    'minf',
    fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
    box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
    stbl(entry),
  );
  const trak = box('trak', tkhd(track.width, track.height), box('mdia', mdhd(), hdlr(), minf));
  const mvex = box('mvex', fullBox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
  return concat([ftyp(), box('moov', mvhd(), trak, mvex)]);
}

/**
 * Build a media fragment containing one or more samples.
 * samples: [{ data (length-prefixed NAL units), duration, keyframe, cts }]
 */
function mediaSegment(sequence, baseDecodeTime, samples) {
  const flagsFor = (s) => (s.keyframe ? 0x02000000 : 0x01010000);
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800;
  const trunBody = [].concat(u32(samples.length), u32(0));
  for (const s of samples) trunBody.push(...u32(s.duration), ...u32(s.data.length), ...u32(flagsFor(s)), ...u32(s.cts || 0));
  const build = (dataOffset) => {
    const body = trunBody.slice();
    const off = u32(dataOffset);
    for (let i = 0; i < 4; i++) body[4 + i] = off[i];
    return box(
      'moof',
      fullBox('mfhd', 0, 0, u32(sequence)),
      box('traf', fullBox('tfhd', 0, 0x020000, u32(1)), fullBox('tfdt', 1, 0, u64(baseDecodeTime)), fullBox('trun', 0, trunFlags, body)),
    );
  };
  const moofSize = build(0).length;
  const moof = build(moofSize + 8);
  const mdat = box('mdat', ...samples.map((s) => s.data));
  return concat([moof, mdat]);
}

/** Convert a list of NAL units to AVCC/HVCC length-prefixed sample data. */
function toLengthPrefixed(nalus) {
  let len = 0;
  for (const n of nalus) len += 4 + n.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const n of nalus) {
    out[o] = (n.length >>> 24) & 255;
    out[o + 1] = (n.length >>> 16) & 255;
    out[o + 2] = (n.length >>> 8) & 255;
    out[o + 3] = n.length & 255;
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}

module.exports = { TIMESCALE, box, fullBox, initSegment, mediaSegment, toLengthPrefixed, concat, u8 };
