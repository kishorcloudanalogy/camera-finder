'use strict';
/** H.265 / HEVC helpers: SPS parsing, hvcC / codec string and RTP depacketization (RFC 7798). */
const { BitReader, unescapeRbsp } = require('./bits');

const NAL = { VPS: 32, SPS: 33, PPS: 34, AUD: 35, SEI_PREFIX: 39, SEI_SUFFIX: 40, AP: 48, FU: 49, PACI: 50 };

function nalType(nal) {
  return (nal[0] >> 1) & 0x3f;
}

function isKeyframeType(t) {
  return t >= 16 && t <= 21; // BLA / IDR / CRA (IRAP)
}

function parseProfileTierLevel(br, maxSubLayersMinus1) {
  const ptl = {};
  ptl.profileSpace = br.u(2);
  ptl.tierFlag = br.u1();
  ptl.profileIdc = br.u(5);
  ptl.compatFlags = br.u(32);
  ptl.constraintBytes = [];
  for (let i = 0; i < 6; i++) ptl.constraintBytes.push(br.u(8));
  ptl.levelIdc = br.u(8);
  const subProfile = [];
  const subLevel = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfile.push(br.u1());
    subLevel.push(br.u1());
  }
  if (maxSubLayersMinus1 > 0) for (let i = maxSubLayersMinus1; i < 8; i++) br.u(2);
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfile[i]) br.skip(88);
    if (subLevel[i]) br.skip(8);
  }
  return ptl;
}

function parseSps(sps) {
  const br = new BitReader(unescapeRbsp(sps));
  br.skip(16); // NAL header
  br.u(4); // vps id
  const maxSubLayersMinus1 = br.u(3);
  const temporalIdNesting = br.u1();
  const ptl = parseProfileTierLevel(br, maxSubLayersMinus1);
  br.ue(); // sps id
  const chromaFormatIdc = br.ue();
  if (chromaFormatIdc === 3) br.u1();
  let width = br.ue();
  let height = br.ue();
  if (br.u1()) {
    const l = br.ue(), r = br.ue(), t = br.ue(), b = br.ue();
    const subW = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subH = chromaFormatIdc === 1 ? 2 : 1;
    width -= subW * (l + r);
    height -= subH * (t + b);
  }
  const bitDepthLuma = br.ue() + 8;
  const bitDepthChroma = br.ue() + 8;
  return { ...ptl, maxSubLayersMinus1, temporalIdNesting, chromaFormatIdc, width, height, bitDepthLuma, bitDepthChroma, fps: null };
}

function reverseBits32(n) {
  let r = 0;
  for (let i = 0; i < 32; i++) {
    r = r * 2 + (n & 1);
    n = Math.floor(n / 2);
  }
  return r;
}

function codecString(sps) {
  const p = parseSps(sps);
  const space = ['', 'A', 'B', 'C'][p.profileSpace] || '';
  const compat = reverseBits32(p.compatFlags).toString(16);
  const tier = p.tierFlag ? 'H' : 'L';
  const cb = p.constraintBytes.slice();
  while (cb.length && cb[cb.length - 1] === 0) cb.pop();
  const constraints = cb.map((b) => b.toString(16).toUpperCase()).join('.');
  return `hvc1.${space}${p.profileIdc}.${compat}.${tier}${p.levelIdc}${constraints ? '.' + constraints : ''}`;
}

function profileName(idc) {
  return { 1: 'Main', 2: 'Main 10', 3: 'Main Still Picture', 4: 'Range Extensions' }[idc] || `Profile ${idc}`;
}

/** HEVCDecoderConfigurationRecord */
function hvcC(vpsList, spsList, ppsList) {
  const p = parseSps(spsList[0]);
  const out = [
    1,
    (p.profileSpace << 6) | (p.tierFlag << 5) | p.profileIdc,
    (p.compatFlags >>> 24) & 255, (p.compatFlags >>> 16) & 255, (p.compatFlags >>> 8) & 255, p.compatFlags & 255,
    ...p.constraintBytes,
    p.levelIdc,
    0xf0, 0x00, // min_spatial_segmentation_idc
    0xfc, // parallelismType
    0xfc | p.chromaFormatIdc,
    0xf8 | (p.bitDepthLuma - 8),
    0xf8 | (p.bitDepthChroma - 8),
    0, 0, // avgFrameRate
    ((p.maxSubLayersMinus1 + 1) << 3) | (p.temporalIdNesting << 2) | 3,
  ];
  const arrays = [
    [NAL.VPS, vpsList],
    [NAL.SPS, spsList],
    [NAL.PPS, ppsList],
  ].filter((a) => a[1].length);
  out.push(arrays.length);
  for (const [type, list] of arrays) {
    out.push(0x80 | type, (list.length >> 8) & 255, list.length & 255);
    for (const n of list) out.push((n.length >> 8) & 255, n.length & 255, ...n);
  }
  return new Uint8Array(out);
}

class H265Depacketizer {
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
      this.onAccessUnit({ nalus, timestamp: this.timestamp, keyframe: nalus.some((n) => isKeyframeType(nalType(n))) });
    }
  }
  push(pkt) {
    if (this.lastSeq !== null && ((this.lastSeq + 1) & 0xffff) !== pkt.seq) this.fu = null;
    this.lastSeq = pkt.seq;
    if (this.timestamp !== null && pkt.timestamp !== this.timestamp) this.flush();
    this.timestamp = pkt.timestamp;
    const p = pkt.payload;
    if (p.length < 3) return;
    const type = nalType(p);
    if (type < 48) {
      this.nalus.push(p);
    } else if (type === NAL.AP) {
      let off = 2;
      while (off + 2 <= p.length) {
        const size = (p[off] << 8) | p[off + 1];
        off += 2;
        if (size === 0 || off + size > p.length) break;
        this.nalus.push(p.subarray(off, off + size));
        off += size;
      }
    } else if (type === NAL.FU) {
      const fuHeader = p[2];
      const fuType = fuHeader & 0x3f;
      if (fuHeader & 0x80) {
        this.fu = [new Uint8Array([(p[0] & 0x81) | (fuType << 1), p[1]]), p.subarray(3)];
      } else if (this.fu) {
        this.fu.push(p.subarray(3));
      }
      if (fuHeader & 0x40 && this.fu) {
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

module.exports = { NAL, nalType, isKeyframeType, parseSps, codecString, profileName, hvcC, H265Depacketizer };
