#!/usr/bin/env node
'use strict';
/**
 * Builds the web-based apps with esbuild:
 *   node scripts/build.js electron | webos | tizen | all
 *
 * Output:
 *   apps/electron/dist        Electron main + preload + renderer
 *   apps/webos/dist/app       webOS web app (appinfo.json, index.html, app.js ...)
 *   apps/webos/dist/service   webOS JS service (Node.js, bundled)
 *   apps/tizen/dist           Tizen web app (config.xml, index.html, app.js ...)
 */
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const UI = path.join(ROOT, 'packages/web-ui/src');

function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function cp(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
function html(head) {
  return fs.readFileSync(path.join(UI, 'index.html'), 'utf8').replace('<!--PLATFORM_HEAD-->', head || '');
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const common = { bundle: true, minify: process.env.CF_DEBUG !== '1', sourcemap: process.env.CF_DEBUG === '1' ? 'inline' : false, legalComments: 'none', logLevel: 'warning' };

async function buildElectron() {
  const app = path.join(ROOT, 'apps/electron');
  const out = path.join(app, 'dist');
  rm(out);
  await esbuild.build({ ...common, entryPoints: [path.join(app, 'src/main.js')], outfile: path.join(out, 'main.js'), platform: 'node', target: 'node22', external: ['electron'] });
  await esbuild.build({ ...common, entryPoints: [path.join(app, 'src/preload.js')], outfile: path.join(out, 'preload.js'), platform: 'node', target: 'node22', external: ['electron'] });
  await esbuild.build({ ...common, entryPoints: [path.join(app, 'src/renderer.js')], outfile: path.join(out, 'app.js'), platform: 'browser', target: 'chrome120', format: 'iife' });
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'">`;
  write(path.join(out, 'index.html'), html(csp));
  cp(path.join(UI, 'styles.css'), path.join(out, 'styles.css'));
  cp(path.join(app, 'src/icon.png'), path.join(out, 'icon.png'));
  return out;
}

async function buildWebos() {
  const base = path.join(ROOT, 'apps/webos');
  const out = path.join(base, 'dist');
  rm(out);
  const appOut = path.join(out, 'app');
  const svcOut = path.join(out, 'service');
  // webOS TV 4.0+ ships Chromium 53 (web app) and Node.js 8 (JS service)
  await esbuild.build({ ...common, entryPoints: [path.join(base, 'src/main.js')], outfile: path.join(appOut, 'app.js'), platform: 'browser', target: 'chrome53', format: 'iife' });
  write(path.join(appOut, 'index.html'), html(''));
  cp(path.join(UI, 'styles.css'), path.join(appOut, 'styles.css'));
  for (const f of ['appinfo.json', 'icon.png', 'largeIcon.png']) cp(path.join(base, 'app', f), path.join(appOut, f));
  await esbuild.build({
    ...common,
    minify: false,
    entryPoints: [path.join(base, 'service/service.js')],
    outfile: path.join(svcOut, 'service.js'),
    platform: 'node',
    target: 'node8',
    external: ['webos-service', './package.json'],
  });
  for (const f of ['package.json', 'services.json']) cp(path.join(base, 'service', f), path.join(svcOut, f));
  return out;
}

async function buildTizen() {
  const base = path.join(ROOT, 'apps/tizen');
  const out = path.join(base, 'dist');
  rm(out);
  // Tizen 4.0 (2018 TVs) ships Chromium 56
  await esbuild.build({ ...common, entryPoints: [path.join(base, 'src/main.js')], outfile: path.join(out, 'app.js'), platform: 'browser', target: 'chrome56', format: 'iife' });
  write(path.join(out, 'index.html'), html('<script src="$WEBAPIS/webapis/webapis.js"></script>'));
  cp(path.join(UI, 'styles.css'), path.join(out, 'styles.css'));
  for (const f of ['config.xml', 'icon.png']) cp(path.join(base, 'app', f), path.join(out, f));
  return out;
}

const targets = { electron: buildElectron, webos: buildWebos, tizen: buildTizen };

async function main() {
  const which = process.argv[2] || 'all';
  const list = which === 'all' ? Object.keys(targets) : [which];
  for (const t of list) {
    if (!targets[t]) throw new Error(`Unknown target ${t}. Use: ${Object.keys(targets).join(' | ')} | all`);
    const out = await targets[t]();
    console.log(`✔ built ${t} -> ${path.relative(ROOT, out)}`);
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
