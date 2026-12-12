'use strict';
/** Bit-level reader for H.264 / H.265 parameter sets (Exp-Golomb aware). */

/** Remove emulation-prevention bytes (00 00 03 -> 00 00). */
function unescapeRbsp(nal) {
  const out = new Uint8Array(nal.length);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, o);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0; // bit position
  }
  get bitsLeft() {
    return this.bytes.length * 8 - this.pos;
  }
  u1() {
    if (this.pos >= this.bytes.length * 8) throw new Error('BitReader overflow');
    const v = (this.bytes[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.u1();
    return v;
  }
  skip(n) {
    this.pos += n;
    if (this.pos > this.bytes.length * 8) throw new Error('BitReader overflow');
  }
  ue() {
    let zeros = 0;
    while (this.u1() === 0) {
      zeros++;
      if (zeros > 31) throw new Error('Invalid Exp-Golomb code');
    }
    return zeros === 0 ? 0 : Math.pow(2, zeros) - 1 + this.u(zeros);
  }
  se() {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -(k / 2);
  }
}

/** Split Annex-B byte stream (00 00 01 / 00 00 00 01 start codes) into NAL units. */
function splitAnnexB(bytes) {
  const out = [];
  let i = 0;
  let start = -1;
  const n = bytes.length;
  while (i + 2 < n) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        if (end > start && bytes[end - 1] === 0) end--;
        out.push(bytes.subarray(start, end));
      }
      i += 3;
      start = i;
    } else i++;
  }
  if (start >= 0 && start < n) out.push(bytes.subarray(start, n));
  return out.filter((x) => x.length > 0);
}

module.exports = { unescapeRbsp, BitReader, splitAnnexB };
