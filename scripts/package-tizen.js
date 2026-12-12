#!/usr/bin/env node
'use strict';
/**
 * Package the Samsung Tizen TV app (.wgt).
 *
 *   node scripts/package-tizen.js                 signed .wgt via Tizen Studio CLI (required for TVs)
 *   node scripts/package-tizen.js --unsigned      unsigned .wgt archive (inspection / re-signing only)
 *   node scripts/package-tizen.js --install <tv>  package, then install + launch on a TV (sdb device / ip:26101)
 *
 * Environment:
 *   TIZEN_CLI               path to the `tizen` CLI (default: PATH, ~/tizen-studio, C:\tizen-studio)
 *   TIZEN_SECURITY_PROFILE  certificate profile name from Tizen Studio Certificate Manager
 *                           (default: the active profile)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'apps/tizen/dist');
const RELEASE = path.join(ROOT, 'apps/tizen/release');
const NAME = 'CameraFinder';
const APP_ID = 'CamFindr01.CameraFinder';
const args = process.argv.slice(2);

function build() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.js'), 'tizen'], { stdio: 'inherit' });
  fs.mkdirSync(RELEASE, { recursive: true });
}

function findTizenCli() {
  const exe = process.platform === 'win32' ? 'tizen.bat' : 'tizen';
  const candidates = [
    process.env.TIZEN_CLI,
    path.join(os.homedir(), 'tizen-studio', 'tools', 'ide', 'bin', exe),
    path.join('C:\\', 'tizen-studio', 'tools', 'ide', 'bin', exe),
    path.join(os.homedir(), 'tizen-studio-data', '..', 'tizen-studio', 'tools', 'ide', 'bin', exe),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', [exe], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim().split(/\r?\n/)[0];
  return null;
}

function run(cli, a) {
  console.log(`$ ${path.basename(cli)} ${a.join(' ')}`);
  const r = spawnSync(cli, a, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`${path.basename(cli)} ${a[0]} failed (exit ${r.status})`);
}

/* ---------------- minimal ZIP writer (for --unsigned) ---------------- */
function crc32(buf) {
  let c;
  const table = crc32.t || (crc32.t = Array.from({ length: 256 }, (_, n) => {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  }));
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDir(dir, outFile) {
  const files = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else files.push({ name: r, data: fs.readFileSync(p) });
    }
  })(dir, '');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const comp = zlib.deflateRawSync(f.data, { level: 9 });
    const name = Buffer.from(f.name);
    const crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 10);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 12);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(outFile, Buffer.concat([...locals, ...centrals, end]));
  return files.length;
}

function main() {
  build();
  if (args.includes('--unsigned')) {
    const out = path.join(RELEASE, `${NAME}-unsigned.wgt`);
    const n = zipDir(DIST, out);
    console.log(`✔ unsigned package (${n} files): ${path.relative(ROOT, out)}`);
    console.log('  Not installable on a TV until signed: run `npm run package:tizen` with Tizen Studio installed.');
    return;
  }
  const cli = findTizenCli();
  if (!cli) {
    console.error(
      [
        '✘ Tizen Studio CLI not found.',
        '  1. Install Tizen Studio (or the CLI-only installer) from https://developer.tizen.org/development/tizen-studio/download',
        '  2. In Package Manager install "Samsung Certificate Extension" (Extension SDK tab).',
        '  3. Certificate Manager -> create a Samsung certificate profile for your TV (needs the TV DUID).',
        '  4. Re-run with TIZEN_CLI=/path/to/tizen-studio/tools/ide/bin/tizen if it is not in ~/tizen-studio.',
      ].join('\n'),
    );
    process.exit(1);
  }
  const profile = process.env.TIZEN_SECURITY_PROFILE;
  for (const f of fs.readdirSync(DIST)) if (f.endsWith('.wgt')) fs.unlinkSync(path.join(DIST, f));
  const pkgArgs = ['package', '-t', 'wgt'];
  if (profile) pkgArgs.push('-s', profile);
  pkgArgs.push('--', DIST);
  run(cli, pkgArgs);
  const wgt = fs.readdirSync(DIST).find((f) => f.endsWith('.wgt'));
  if (!wgt) throw new Error('tizen package did not produce a .wgt');
  const out = path.join(RELEASE, `${NAME}.wgt`);
  fs.renameSync(path.join(DIST, wgt), out);
  console.log(`✔ signed package: ${path.relative(ROOT, out)}`);

  const i = args.indexOf('--install');
  if (i >= 0) {
    const target = args[i + 1];
    if (!target) throw new Error('--install needs a TV serial or ip[:port]');
    const sdb = path.join(path.dirname(cli), '..', '..', 'sdb' + (process.platform === 'win32' ? '.exe' : ''));
    if (/^\d+\.\d+\.\d+\.\d+/.test(target) && fs.existsSync(sdb)) run(sdb, ['connect', target]);
    const serial = /:\d+$/.test(target) || !/^\d+\.\d+\.\d+\.\d+$/.test(target) ? target : `${target}:26101`;
    run(cli, ['install', '-n', out, '-t', serial]);
    run(cli, ['run', '-p', APP_ID, '-t', serial]);
  }
}

try {
  main();
} catch (e) {
  console.error(`✘ ${e.message}`);
  process.exit(1);
}
