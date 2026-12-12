#!/usr/bin/env node
'use strict';
/**
 * Package the LG webOS TV app (.ipk = web app + JS service) with the official webOS CLI.
 *
 *   node scripts/package-webos.js                  -> apps/webos/release/com.camerafinder.app_<ver>_all.ipk
 *   node scripts/package-webos.js --install <tv>   package, install and launch on a TV registered with
 *                                                  `npx ares-setup-device` (Developer Mode app enabled on the TV)
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'node_modules', '.bin');
const RELEASE = path.join(ROOT, 'apps/webos/release');
const APP_ID = 'com.camerafinder.app';
const args = process.argv.slice(2);

function ares(tool, a) {
  const exe = path.join(BIN, tool + (process.platform === 'win32' ? '.cmd' : ''));
  if (!fs.existsSync(exe)) throw new Error(`${tool} not found - run "npm install" in the repository root`);
  console.log(`$ ${tool} ${a.join(' ')}`);
  execFileSync(exe, a, { stdio: 'inherit', shell: process.platform === 'win32' });
}

try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.js'), 'webos'], { stdio: 'inherit' });
  fs.rmSync(RELEASE, { recursive: true, force: true });
  fs.mkdirSync(RELEASE, { recursive: true });
  ares('ares-package', [path.join(ROOT, 'apps/webos/dist/app'), path.join(ROOT, 'apps/webos/dist/service'), '-o', RELEASE]);
  const ipk = fs.readdirSync(RELEASE).find((f) => f.endsWith('.ipk'));
  if (!ipk) throw new Error('ares-package did not produce an .ipk');
  console.log(`✔ package: ${path.relative(ROOT, path.join(RELEASE, ipk))}`);
  const i = args.indexOf('--install');
  if (i >= 0) {
    const device = args[i + 1];
    if (!device) throw new Error('--install needs a device name (see: npx ares-setup-device --list)');
    ares('ares-install', ['-d', device, path.join(RELEASE, ipk)]);
    ares('ares-launch', ['-d', device, APP_ID]);
  }
} catch (e) {
  console.error(`✘ ${e.message}`);
  process.exit(1);
}
