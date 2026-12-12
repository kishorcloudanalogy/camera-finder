#!/usr/bin/env node
'use strict';
/**
 * node tools/tv-harness/run.js webos|tizen [--preview] [--screenshots dir]
 * Builds the TV app, starts the camera simulator and runs the TV harness.
 * Without --preview it runs the automated end-to-end self-test.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { startSimulator, lanAddress } = require('../simulator');

const ROOT = path.join(__dirname, '../..');
const platform = process.argv[2];
const preview = process.argv.includes('--preview');
const si = process.argv.indexOf('--screenshots');
const shots = si > 0 ? process.argv[si + 1] : '';
if (!['webos', 'tizen'].includes(platform)) {
  console.error('usage: run.js webos|tizen [--preview]');
  process.exit(2);
}

function electronBin() {
  try {
    return require(path.join(ROOT, 'apps/electron/node_modules/electron'));
  } catch (e) {
    console.error('Install the desktop app dependencies first: npm --prefix apps/electron install');
    process.exit(1);
  }
}

async function main() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.js'), platform], { stdio: 'inherit' });
  const lan = lanAddress();
  let sim;
  try {
    sim = await startSimulator({ publicHost: lan });
  } catch (e) {
    if (platform === 'tizen') throw new Error('Tizen test needs the simulator on its standard port 8080 (HTTP scan): ' + e.message);
    sim = await startSimulator({ publicHost: lan, rtspPort: 0, httpPort: 0 });
  }
  console.log(`simulator: ${sim.xaddr}  (admin / camera123)`);
  const out = path.join(os.tmpdir(), `cf-tv-${platform}-${process.pid}.json`);
  const a = [path.join(__dirname, 'main.js'), '--platform', platform, '--ip', lan, '--out', out];
  if (!preview) a.push('--self-test');
  if (shots) a.push('--screenshots', shots);
  const code = await new Promise((resolve) => {
    const child = spawn(electronBin(), a, { stdio: 'inherit' });
    child.on('exit', resolve);
  });
  await sim.stop();
  if (preview) return;
  if (!fs.existsSync(out)) {
    console.error(`${platform} harness produced no result (exit ${code})`);
    process.exit(1);
  }
  const r = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.unlinkSync(out);
  for (const s of r.steps) console.log(`${s.ok ? '✔' : '✘'} ${s.name}${s.info !== undefined ? '  ' + JSON.stringify(s.info).slice(0, 140) : ''}`);
  console.log(r.ok ? `\n${platform} TV harness test PASSED` : `\n${platform} TV harness test FAILED`);
  process.exit(r.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
