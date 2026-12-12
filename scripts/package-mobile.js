#!/usr/bin/env node
'use strict';
/**
 * Build installable packages of the React Native CLI app (apps/mobile).
 *
 *   node scripts/package-mobile.js apk         -> apps/mobile/release/CameraFinder-<ver>.apk        (side-load on phones / Android TV)
 *   node scripts/package-mobile.js aab         -> apps/mobile/release/CameraFinder-<ver>.aab        (Google Play upload)
 *   node scripts/package-mobile.js ipa         -> apps/mobile/release/CameraFinder-<ver>.ipa        (macOS + Xcode + Apple signing)
 *   node scripts/package-mobile.js apk --install   also installs + launches on the connected device (adb)
 *
 * Requirements
 *   Android: Node >= 22.11, JDK 17 (JAVA_HOME or auto-detected), Android SDK (ANDROID_HOME or ~/Library/Android/sdk,
 *            %LOCALAPPDATA%\Android\Sdk, ~/Android/Sdk). Release key: CF_RELEASE_STORE_FILE / _STORE_PASSWORD /
 *            _KEY_ALIAS / _KEY_PASSWORD (otherwise the debug key signs the APK, fine for side-loading).
 *   iOS:     macOS, Xcode, CocoaPods; IOS_TEAM_ID (Apple developer team) and optionally
 *            IOS_EXPORT_METHOD (release-testing | app-store-connect | enterprise | debugging).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'apps/mobile');
const RELEASE = path.join(APP, 'release');
const PACKAGE_ID = 'com.camerafinder';
const VERSION = require(path.join(ROOT, 'package.json')).version;
const [target, ...rest] = process.argv.slice(2);
const isWin = process.platform === 'win32';

function run(cmd, args, opts) {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit', shell: isWin }, opts));
  if (r.status !== 0) throw new Error(`${cmd} failed (exit ${r.status})`);
}

function checkNode() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 11)) throw new Error(`React Native 0.88 needs Node >= 22.11 (current ${process.version}). Use "nvm use 22".`);
}

function ensureDeps() {
  if (!fs.existsSync(path.join(APP, 'node_modules/react-native'))) run('npm', ['install'], { cwd: APP });
}

function findJavaHome() {
  const ok = (h) => h && fs.existsSync(path.join(h, 'bin', isWin ? 'java.exe' : 'java'));
  const version = (h) => {
    try {
      const out = execFileSync(path.join(h, 'bin', 'java'), ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return out;
    } catch (e) {
      return String(e.stderr || '');
    }
  };
  const candidates = [process.env.JAVA_HOME];
  if (process.platform === 'darwin') {
    try {
      candidates.push(execFileSync('/usr/libexec/java_home', ['-v', '17'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    } catch {
      /* no JDK 17 registered */
    }
    candidates.push('/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home', '/Applications/Android Studio.app/Contents/jbr/Contents/Home');
  } else if (isWin) {
    candidates.push('C:\\Program Files\\Android\\Android Studio\\jbr');
  } else {
    candidates.push('/usr/lib/jvm/java-17-openjdk-amd64', '/usr/lib/jvm/java-17-openjdk', '/opt/android-studio/jbr');
  }
  for (const h of candidates) {
    if (ok(h) && /version "(17|21)\./.test(version(h))) return h;
  }
  const any = candidates.find(ok);
  if (any) return any;
  throw new Error('JDK 17 not found. Install Temurin 17 (https://adoptium.net) or set JAVA_HOME.');
}

function findAndroidHome() {
  const c = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Library/Android/sdk'), path.join(os.homedir(), 'Android/Sdk'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')];
  const h = c.find((p) => p && fs.existsSync(path.join(p, 'platform-tools')));
  if (!h) throw new Error('Android SDK not found. Install Android Studio or set ANDROID_HOME.');
  return h;
}

function androidEnv() {
  const JAVA_HOME = findJavaHome();
  const ANDROID_HOME = findAndroidHome();
  const PATH = [path.join(JAVA_HOME, 'bin'), path.join(ANDROID_HOME, 'platform-tools'), process.env.PATH].join(path.delimiter);
  return Object.assign({}, process.env, { JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT: ANDROID_HOME, PATH });
}

function gradle(task, env) {
  const exe = isWin ? 'gradlew.bat' : './gradlew';
  run(exe, [task, '--no-daemon'], { cwd: path.join(APP, 'android'), env });
}

function copyOut(src, name) {
  if (!fs.existsSync(src)) throw new Error(`expected build output missing: ${src}`);
  fs.mkdirSync(RELEASE, { recursive: true });
  const dest = path.join(RELEASE, name);
  fs.copyFileSync(src, dest);
  console.log(`✔ package: ${path.relative(ROOT, dest)} (${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`);
  return dest;
}

function buildApk() {
  const env = androidEnv();
  gradle('assembleRelease', env);
  const apk = copyOut(path.join(APP, 'android/app/build/outputs/apk/release/app-release.apk'), `CameraFinder-${VERSION}.apk`);
  if (rest.includes('--install')) {
    const adb = path.join(env.ANDROID_HOME, 'platform-tools', isWin ? 'adb.exe' : 'adb');
    run(adb, ['install', '-r', apk], { env });
    run(adb, ['shell', 'am', 'start', '-n', `${PACKAGE_ID}/.MainActivity`], { env });
  }
}

function buildAab() {
  const env = androidEnv();
  gradle('bundleRelease', env);
  copyOut(path.join(APP, 'android/app/build/outputs/bundle/release/app-release.aab'), `CameraFinder-${VERSION}.aab`);
  if (!process.env.CF_RELEASE_STORE_FILE) console.warn('⚠ signed with the debug key: set CF_RELEASE_* variables before uploading to Google Play (see README).');
}

function buildIpa() {
  if (process.platform !== 'darwin') throw new Error('iOS builds need macOS with Xcode.');
  try {
    execFileSync('xcodebuild', ['-version'], { stdio: 'ignore' });
  } catch {
    throw new Error('Xcode is not installed (xcodebuild unavailable). Install Xcode from the App Store, then run "sudo xcode-select -s /Applications/Xcode.app".');
  }
  const team = process.env.IOS_TEAM_ID;
  if (!team) throw new Error('Set IOS_TEAM_ID to your Apple Developer Team ID (Xcode > Settings > Accounts).');
  const ios = path.join(APP, 'ios');
  run('pod', ['install'], { cwd: ios });
  const archive = path.join(ios, 'build', 'CameraFinder.xcarchive');
  run('xcodebuild', [
    '-workspace', 'CameraFinder.xcworkspace', '-scheme', 'CameraFinder', '-configuration', 'Release',
    '-destination', 'generic/platform=iOS', '-archivePath', archive, '-allowProvisioningUpdates',
    `DEVELOPMENT_TEAM=${team}`, 'archive',
  ], { cwd: ios });
  const opts = fs.readFileSync(path.join(ios, 'ExportOptions.plist'), 'utf8')
    .replace(/(<key>method<\/key>\s*<string>)[^<]*/, `$1${process.env.IOS_EXPORT_METHOD || 'release-testing'}`)
    .replace('</dict>', `\t<key>teamID</key>\n\t<string>${team}</string>\n</dict>`);
  const optsFile = path.join(ios, 'build', 'ExportOptions.generated.plist');
  fs.writeFileSync(optsFile, opts);
  const out = path.join(ios, 'build', 'export');
  run('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportPath', out, '-exportOptionsPlist', optsFile, '-allowProvisioningUpdates'], { cwd: ios });
  const ipa = fs.readdirSync(out).find((f) => f.endsWith('.ipa'));
  copyOut(path.join(out, ipa || 'missing.ipa'), `CameraFinder-${VERSION}.ipa`);
}

try {
  checkNode();
  ensureDeps();
  if (target === 'apk') buildApk();
  else if (target === 'aab') buildAab();
  else if (target === 'ipa') buildIpa();
  else throw new Error('usage: node scripts/package-mobile.js apk|aab|ipa [--install]');
} catch (e) {
  console.error(`✘ ${e.message}`);
  process.exit(1);
}
