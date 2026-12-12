#!/usr/bin/env node
'use strict';
/**
 * End-to-end test of the Electron app:
 *  1. starts the ONVIF/RTSP camera simulator
 *  2. launches the real app (CF_SELF_TEST=1) with a fake USB camera
 *  3. the app discovers the simulator, opens the 3-grid viewer, plays H.264 / H.265
 *     over MSE, switches profiles, then opens the USB camera
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const { startSimulator, lanAddress } = require('../../../tools/simulator');

async function main() {
  const lan = lanAddress();
  let sim;
  try {
    sim = await startSimulator({ publicHost: lan });
  } catch (e) {
    sim = await startSimulator({ publicHost: lan, rtspPort: 0, httpPort: 0 });
  }
  console.log(`simulator: ${sim.xaddr} rtsp port ${sim.rtspPort}`);
  const out = path.join(os.tmpdir(), `cf-electron-selftest-${process.pid}.json`);
  const electron = require('electron');
  const code = await new Promise((resolve) => {
    const child = spawn(electron, [path.join(__dirname, '..')], {
      env: Object.assign({}, process.env, { CF_SELF_TEST: '1', CF_SELF_TEST_IP: lan, CF_SELF_TEST_OUT: out, ELECTRON_ENABLE_LOGGING: '0' }),
      stdio: 'inherit',
    });
    const timer = setTimeout(() => child.kill(), 180000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  await sim.stop();
  if (!fs.existsSync(out)) {
    console.error('Self-test produced no result (exit code ' + code + ')');
    process.exit(1);
  }
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.unlinkSync(out);
  for (const s of result.steps) console.log(`${s.ok ? '✔' : '✘'} ${s.name}${s.info !== undefined ? '  ' + JSON.stringify(s.info).slice(0, 160) : ''}`);
  console.log(result.ok ? '\nElectron self-test PASSED' : '\nElectron self-test FAILED');
  process.exit(result.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
