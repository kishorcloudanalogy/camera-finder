#!/usr/bin/env node
'use strict';
/**
 * Generates the Camera Finder app icon (PNG) at every size each platform needs.
 * Pure Node (zlib) – no image libraries required.
 *   node tools/make-icons.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = Array.from({ length: 256 }, (_, n) => {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  }));
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function png(width, height, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// signed distance helpers (unit square coordinates 0..1)
const sdRoundRect = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
};
const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;

function shade(x, y, opts) {
  // returns [r,g,b,a] 0..1, layers painted back to front
  let col = [0, 0, 0, 0];
  const over = (c, a) => {
    const oa = a + col[3] * (1 - a);
    if (oa <= 0) return;
    col = [0, 1, 2].map((i) => (c[i] * a + col[i] * col[3] * (1 - a)) / oa).concat([oa]);
  };
  const bgMask = opts.fullBleed ? 1 : sdRoundRect(x, y, 0.5, 0.5, 0.5, 0.5, 0.22) <= 0 ? 1 : 0;
  if (bgMask) {
    const t = y;
    over([0.05 + 0.1 * (1 - t), 0.2 + 0.2 * (1 - t), 0.45 + 0.4 * (1 - t)], 1);
  }
  const s = opts.fullBleed ? 0.78 : 1; // keep content inside adaptive-icon safe zone
  const X = 0.5 + (x - 0.5) / s;
  const Y = 0.5 + (y - 0.5) / s;
  if (sdRoundRect(X, Y, 0.5, 0.56, 0.32, 0.2, 0.06) <= 0) over([0.95, 0.97, 1], 1); // body
  if (sdRoundRect(X, Y, 0.38, 0.34, 0.08, 0.05, 0.02) <= 0) over([0.95, 0.97, 1], 1); // top bump
  if (sdCircle(X, Y, 0.5, 0.56, 0.15) <= 0) over([0.08, 0.12, 0.2], 1); // lens ring
  if (sdCircle(X, Y, 0.5, 0.56, 0.095) <= 0) over([0.18, 0.5, 0.97], 1); // lens
  if (sdCircle(X, Y, 0.47, 0.53, 0.03) <= 0) over([0.85, 0.93, 1], 1); // glint
  // wifi-ish arcs top right (network camera)
  const d = Math.hypot(X - 0.78, Y - 0.3);
  const ang = Math.atan2(Y - 0.3, X - 0.78);
  if (ang < -Math.PI / 2 + 0.25 && ang > -Math.PI + 0.25) {
    if (Math.abs(d - 0.08) < 0.018 || Math.abs(d - 0.14) < 0.018) over([0.36, 0.9, 0.52], 1);
  }
  if (sdCircle(X, Y, 0.78, 0.3, 0.025) <= 0) over([0.36, 0.9, 0.52], 1);
  return col;
}

function renderRgba(size, opts) {
  const o = opts || {};
  const ss = 4;
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size, o);
          acc[0] += c[0] * c[3];
          acc[1] += c[1] * c[3];
          acc[2] += c[2] * c[3];
          acc[3] += c[3];
        }
      }
      const a = acc[3] / (ss * ss);
      const i = (py * size + px) * 4;
      buf[i] = acc[3] ? Math.round((acc[0] / acc[3]) * 255) : 0;
      buf[i + 1] = acc[3] ? Math.round((acc[1] / acc[3]) * 255) : 0;
      buf[i + 2] = acc[3] ? Math.round((acc[2] / acc[3]) * 255) : 0;
      buf[i + 3] = Math.round(a * 255);
    }
  }
  return buf;
}

function render(size, opts) {
  return png(size, size, renderRgba(size, opts));
}

/** Android TV launcher banner (320x180): gradient background with the icon centred. */
function renderBanner(w, h) {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const t = y / h;
      buf[i] = Math.round((0.05 + 0.1 * (1 - t)) * 255);
      buf[i + 1] = Math.round((0.2 + 0.2 * (1 - t)) * 255);
      buf[i + 2] = Math.round((0.45 + 0.4 * (1 - t)) * 255);
      buf[i + 3] = 255;
    }
  }
  const size = Math.round(h * 0.9);
  const icon = renderRgba(size, { fullBleed: true });
  const ox = Math.round((w - size) / 2);
  const oy = Math.round((h - size) / 2);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4;
      const d = ((y + oy) * w + (x + ox)) * 4;
      const a = icon[s + 3] / 255;
      for (let k = 0; k < 3; k++) buf[d + k] = Math.round(icon[s + k] * a + buf[d + k] * (1 - a));
    }
  }
  return png(w, h, buf);
}

function write(rel, size, opts) {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, render(size, opts));
  return file;
}

function main() {
  const out = [];
  // Electron (electron-builder converts to .icns / .ico)
  out.push(write('apps/electron/build/icon.png', 1024));
  out.push(write('apps/electron/src/icon.png', 256));
  // LG webOS
  out.push(write('apps/webos/app/icon.png', 80));
  out.push(write('apps/webos/app/largeIcon.png', 130));
  // Samsung Tizen
  out.push(write('apps/tizen/app/icon.png', 117));
  // Android launcher icons (legacy + round)
  const dens = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  for (const [d, s] of Object.entries(dens)) {
    out.push(write(`apps/mobile/android/app/src/main/res/mipmap-${d}/ic_launcher.png`, s));
    out.push(write(`apps/mobile/android/app/src/main/res/mipmap-${d}/ic_launcher_round.png`, s, { fullBleed: false }));
  }
  // Android TV launcher banner
  const banner = path.join(ROOT, 'apps/mobile/android/app/src/main/res/drawable-xhdpi/tv_banner.png');
  fs.mkdirSync(path.dirname(banner), { recursive: true });
  fs.writeFileSync(banner, renderBanner(320, 180));
  out.push(banner);
  // iOS app icon (single 1024 universal icon, opaque)
  out.push(write('apps/mobile/ios/CameraFinder/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png', 1024, { fullBleed: true }));
  console.log(out.map((f) => path.relative(ROOT, f)).join('\n'));
}

if (require.main === module) main();
module.exports = { render, renderBanner, png };
