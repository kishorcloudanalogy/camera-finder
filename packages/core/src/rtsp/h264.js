'use strict';
/** H.264 helpers: SPS parsing, avcC / codec string and RTP depacketization (RFC 6184). */
const { BitReader, unescapeRbsp } = require('./bits');

const NAL = { SLICE: 1, IDR: 5, SEI: 6, SPS: 7, PPS: 8, AUD: 9, STAP_A: 24, FU_A: 28 };
const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

function nalType(nal) {
  return nal[0] & 0x1f;
}

function skipScalingList(br, size) {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) {
      const delta = br.se();
      next = (last + delta + 256) % 256;
    }
    last = next === 0 ? last : next;
  }
}

function parseSps(sps) {
  const br = new BitReader(unescapeRbsp(sps));
  br.skip(8); // nal header
  const profileIdc = br.u(8);
  const constraints = br.u(8);
  const levelIdc = br.u(8);
  br.ue(); // seq_parameter_set_id
  let chromaFormatIdc = 1;
  let bitDepthLuma = 8;
  let bitDepthChroma = 8;
  if (HIGH_PROFILES.includes(profileIdc)) {
    chromaFormatIdc = br.ue();
    if (chromaFormatIdc === 3) br.u1();
    bitDepthLuma = br.ue() + 8;
    bitDepthChroma = br.ue() + 8;
    br.u1();
    if (br.u1()) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) if (br.u1()) skipScalingList(br, i < 6 ? 16 : 64);
    }
  }
  br.ue(); // log2_max_frame_num_minus4
  const pocType = br.ue();
  if (pocType === 0) br.ue();
  else if (pocType === 1) {
    br.u1();
    br.se();
    br.se();
    const n = br.ue();
    for (let i = 0; i < n; i++) br.se();
  }
  br.ue(); // max_num_ref_frames
  br.u1();
  const widthMbs = br.ue() + 1;
  const heightMapUnits = br.ue() + 1;
  const frameMbsOnly = br.u1();
  if (!frameMbsOnly) br.u1();
  br.u1();
  let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
  if (br.u1()) {
    cropL = br.ue();
    cropR = br.ue();
    cropT = br.ue();
    cropB = br.ue();
  }
  const subW = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subH = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = chromaFormatIdc === 0 ? 1 : subW;
  const cropUnitY = (chromaFormatIdc === 0 ? 1 : subH) * (2 - frameMbsOnly);
  const width = widthMbs * 16 - cropUnitX * (cropL + cropR);
  const height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (cropT + cropB);

  let fps = null;
  let sarW = 1, sarH = 1;
  try {
    if (br.u1()) {
      // VUI
      if (br.u1()) {
        const idc = br.u(8);
        const table = [[1, 1], [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11], [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1]];
        if (idc === 255) {
          sarW = br.u(16);
          sarH = br.u(16);
        } else if (table[idc]) {
          sarW = table[idc][0];
          sarH = table[idc][1];
        }
      }
      if (br.u1()) br.u1(); // overscan
      if (br.u1()) {
        br.u(3);
        br.u1();
        if (br.u1()) br.u(24);
      }
      if (br.u1()) {
        br.ue();
        br.ue();
      }
      if (br.u1()) {
        const units = br.u(32);
        const scale = br.u(32);
        if (units > 0) fps = Math.round((scale / (2 * units)) * 100) / 100;
      }
    }
  } catch (e) {
    /* truncated VUI: ignore */
  }
  return { profileIdc, constraints, levelIdc, chromaFormatIdc, bitDepthLuma, bitDepthChroma, width, height, fps, sarW, sarH };
}

function hex2(n) {
  return (n < 16 ? '0' : '') + n.toString(16);
}

function codecString(sps) {
  return 'avc1.' + hex2(sps[1]) + hex2(sps[2]) + hex2(sps[3]);
}

function profileName(idc) {
  return { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4' }[idc] || `Profile ${idc}`;
}

/** AVCDecoderConfigurationRecord */
function avcC(spsList, ppsList) {
  const sps = spsList[0];
  const info = parseSps(sps);
  const parts = [1, sps[1], sps[2], sps[3], 0xff, 0xe0 | spsList.length];
  for (const s of spsList) parts.push((s.length >> 8) & 255, s.length & 255, ...s);
  parts.push(ppsList.length);
  for (const p of ppsList) parts.push((p.length >> 8) & 255, p.length & 255, ...p);
  if ([100, 110, 122, 144].includes(info.profileIdc)) {
    parts.push(0xfc | info.chromaFormatIdc, 0xf8 | (info.bitDepthLuma - 8), 0xf8 | (info.bitDepthChroma - 8), 0);
  }
  return new Uint8Array(parts);
}

/**
 * RTP -> access units. Calls onAccessUnit({ nalus, timestamp, keyframe }).
 */
class H264Depacketizer {
  constructor(onAccessUnit) {
    this.onAccessUnit = onAccessUnit;
    this.nalus = [];
    this.timestamp = null;
    this.fu = null;
    this.lastSeq = null;
  }
  reset() {
    this.nalus = [];
    this.fu = null;
    this.timestamp = null;
  }
  flush() {
    if (this.nalus.length) {
      const nalus = this.nalus;
      this.nalus = [];
      this.onAccessUnit({ nalus, timestamp: this.timestamp, keyframe: nalus.some((n) => nalType(n) === NAL.IDR) });
    }
  }
  push(pkt) {
    // pkt: { payload, timestamp, marker, seq }
    if (this.lastSeq !== null && ((this.lastSeq + 1) & 0xffff) !== pkt.seq) {
      this.fu = null; // lost packet inside a fragmented NAL: drop it
    }
    this.lastSeq = pkt.seq;
    if (this.timestamp !== null && pkt.timestamp !== this.timestamp) this.flush();
    this.timestamp = pkt.timestamp;
    const p = pkt.payload;
    if (!p.length) return;
    const type = p[0] & 0x1f;
    if (type >= 1 && type <= 23) {
      this.nalus.push(p);
    } else if (type === NAL.STAP_A) {
      let off = 1;
      while (off + 2 <= p.length) {
        const size = (p[off] << 8) | p[off + 1];
        off += 2;
        if (size === 0 || off + size > p.length) break;
        this.nalus.push(p.subarray(off, off + size));
        off += size;
      }
    } else if (type === NAL.FU_A) {
      if (p.length < 2) return;
      const fuHeader = p[1];
      const start = fuHeader & 0x80;
      const end = fuHeader & 0x40;
      if (start) {
        this.fu = [new Uint8Array([(p[0] & 0xe0) | (fuHeader & 0x1f)]), p.subarray(2)];
      } else if (this.fu) {
        this.fu.push(p.subarray(2));
      }
      if (end && this.fu) {
        let len = 0;
        for (const c of this.fu) len += c.length;
        const nal = new Uint8Array(len);
        let o = 0;
        for (const c of this.fu) {
          nal.set(c, o);
          o += c.length;
        }
        this.nalus.push(nal);
        this.fu = null;
      }
    }
    if (pkt.marker) this.flush();
  }
}

module.exports = { NAL, nalType, parseSps, codecString, profileName, avcC, H264Depacketizer };
