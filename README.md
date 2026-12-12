# Camera Finder

Camera Finder finds the cameras connected to a device, **USB** and **IP** (ONVIF / RTSP), and lists them.
Pick a camera and the screen splits into three grids:

| Grid 1: Camera options | Grid 2: Camera details | Grid 3: Live stream (half the screen) |
|---|---|---|
| switch camera, username / password, stream profile, custom RTSP URL, resolution / fps (USB), snapshot, full screen, reconnect | live stream URL, username, password (masked, can be revealed), IP / MAC / ports, manufacturer, model, firmware, serial, codec, resolution, fps, bitrate, ONVIF profiles, network settings, capabilities | the camera's live video |

| Platform | Technology | Folder | Installer |
|---|---|---|---|
| LG webOS TVs / monitors | JavaScript web app + JS service | `apps/webos` | `.ipk` |
| Samsung Tizen TVs / monitors | JavaScript web app (AVPlay) | `apps/tizen` | `.wgt` |
| Windows and macOS | Electron | `apps/electron` | `.exe` (NSIS installer and portable), `.dmg`, `.zip` |
| Android phones / tablets / Android TV, iOS / iPadOS | React Native **CLI** (no Expo) | `apps/mobile` | `.apk`, `.aab`, `.ipa` |

All platforms share one discovery and streaming core, `packages/core`, written in plain JavaScript with no dependencies:

- WS-Discovery and ONVIF Profile S (WS-Security digest, HTTP Digest).
- A /24 subnet port scan (RTSP 554/8554, ONVIF 80/8080/8000/8899).
- An RTSP client and RTP → H.264 / H.265 → fragmented MP4 conversion.

## How IP cameras are found

1. **ONVIF WS-Discovery:** a UDP multicast probe to 239.255.255.250:3702. Platforms without UDP (Tizen) use an ONVIF HTTP probe instead.
2. **Subnet scan:** every host of the local /24 network is checked on the RTSP and ONVIF ports.
3. **Manual add:** an IP address and/or full RTSP URL, using **+ Add IP camera**.

After you select a camera, the app reads its details over ONVIF (device information, network, profiles, stream URIs). If the camera has no ONVIF, the app probes the common RTSP paths of 14 vendors. Credentials are remembered per camera IP, on the device only.

How each platform plays the live stream:

| Platform | Live stream |
|---|---|
| Electron and webOS | RTSP over TCP is converted to fMP4 in Node and played with Media Source Extensions. |
| Tizen | Native Samsung AVPlay (RTSP). |
| Android / iOS | libVLC (react-native-vlc-media-player). |

USB cameras use `getUserMedia` on the web platforms and VisionCamera on Android and iOS.

### RTSP over TLS (CP PLUS, Dahua and similar cameras)

Some cameras have **RTSP over TLS** turned on. Port 554 then accepts only TLS connections, while ONVIF still reports plain `rtsp://` stream URLs. A plain RTSP player gets its connection reset by the camera (`read ECONNRESET`), even though the camera's web page works.

The app handles this automatically:

- If the camera closes a plain RTSP connection before sending any data, the app retries over TLS. If that works, it marks the camera as TLS and shows `rtsps://` stream URLs. The details grid shows the **Transport** used.
- Camera certificates are self-signed, so the app does not verify them. The connection is encrypted but the camera's identity is not checked, the same as a browser after you accept its certificate warning.
- Electron and webOS read the TLS stream directly. On Android and iOS, libVLC cannot open `rtsps://`, so the app runs a small RTSP relay on `127.0.0.1`. The relay handles the TLS connection and Digest login to the camera; VLC plays the relay's plain local URL.
- Tizen web apps have no raw sockets, so Tizen cannot detect or relay TLS. On a Samsung TV, turn off "RTSP over TLS" in the camera's web settings (on CP PLUS / Dahua cameras it is in the network settings, next to HTTPS).

## Requirements

| For | Needs |
|---|---|
| Everything | Node.js 20+ (`npm run setup`) |
| Android / iOS | Node.js **22.11+**, JDK 17, Android SDK (Android Studio); for iOS: macOS, Xcode 16+, CocoaPods, an Apple Developer account |
| Tizen installer | [Tizen Studio](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) with the TV extension and a Samsung certificate profile |
| webOS installer | nothing extra: the webOS CLI (`@webos-tools/cli`) is installed by `npm install` |

```bash
npm run setup        # installs root, desktop and mobile dependencies
```

## Commands

### Build installers

| Command | Output |
|---|---|
| `npm run package:webos` | `apps/webos/release/com.camerafinder.app_1.0.0_all.ipk` |
| `npm run package:tizen` | `apps/tizen/release/CameraFinder.wgt` (signed, needs Tizen Studio) |
| `npm run package:tizen:unsigned` | `apps/tizen/release/CameraFinder-unsigned.wgt` (for inspection or signing elsewhere) |
| `npm run package:mac` | `apps/electron/release/CameraFinder-1.0.0-mac-{arm64,x64}.{dmg,zip}` |
| `npm run package:win` | `apps/electron/release/CameraFinder-Setup-1.0.0[-x64/-arm64].exe`, `CameraFinder-Portable-1.0.0-x64.exe` |
| `npm run package:desktop` | the mac and Windows packages together |
| `npm run package:android` | `apps/mobile/release/CameraFinder-1.0.0.apk` |
| `npm run package:android:aab` | `apps/mobile/release/CameraFinder-1.0.0.aab` (Google Play) |
| `npm run package:ios` | `apps/mobile/release/CameraFinder-1.0.0.ipa` (needs Xcode and `IOS_TEAM_ID`) |
| `npm run package:all` | webOS, Tizen, desktop and Android |

The Windows installers can be built on macOS, Windows or Linux. The macOS `.dmg` needs a Mac. The `.ipa` needs a Mac with Xcode.

### Install on a device

| Command | What it does |
|---|---|
| `npm run install:webos -- <device>` | packages, installs and launches on an LG TV registered with `npx ares-setup-device` |
| `npm run install:tizen -- <tv-ip>` | packages, then `sdb connect`, installs and launches on a Samsung TV |
| `npm run install:android` | builds the APK, then installs and launches it on the device or emulator connected over `adb` |
| `npm run start:android` / `npm run start:ios` | development build with Metro (`react-native run-android` / `run-ios`) |
| `npm run start:desktop` | runs the Electron app from source |

### Test

| Command | What it tests |
|---|---|
| `npm test` | all of the below |
| `npm run test:core` | 32 unit and integration tests: hashing, XML, auth, ONVIF, WS-Discovery, subnet scan, RTSP, H.264/H.265, fMP4 (decoded by ffmpeg), the discovery flow against the simulator, RTSP over TLS detection, and the local TLS relay played by ffmpeg |
| `npm run test:desktop` | starts the Electron app against the simulator plus a fake USB camera, then checks discovery, the 3 grids, details, H.264 and H.265 live video, profile switching, USB video and BACK |
| `npm run test:webos` | runs the built webOS app and Luna service in an emulated webOS runtime: D-pad navigation, BACK key 461, the 3 grids, the live stream |
| `npm run test:tizen` | runs the built Tizen app with emulated `webapis` and AVPlay: D-pad, BACK key 10009, the 3 grids, AVPlay video showing through |
| `npm run test:mobile` | React Native type check, lint and Jest UI tests (real discovery core against the simulator) |

`npm run preview:webos` and `npm run preview:tizen` open the TV builds in a 1920×1080 window that you can drive with the arrow keys, Enter and Esc.

### Camera simulator (no real camera needed)

```bash
npm run simulator                 # ONVIF on :8080, RTSP on :8554, user admin / camera123
npm run simulator -- --no-auth --rtsp-port 554 --http-port 80
npm run simulator -- --rtsp-tls --rtsp-port 554   # RTSP over TLS only, like a CP PLUS camera
```

The simulator is a complete virtual IP camera: WS-Discovery responder, ONVIF device and media services, Digest auth, and RTSP streams `/live/main` (H.264 720p), `/live/sub` (H.264 360p) and `/live/hevc` (H.265 720p). Any copy of the app on the same network finds it.

## Platform notes

### LG webOS

- Turn on **Developer Mode** on the TV (Developer Mode app from the LG Content Store), then register it: `npx ares-setup-device`.
- The `.ipk` contains the web app and a JS service (`com.camerafinder.app.service`). The service does discovery (UDP and TCP sockets), talks ONVIF and RTSP, and streams fMP4 segments to the app over the Luna bus.
- Supports webOS 4+ (Chromium 53+). Back key: 461.

### Samsung Tizen

- `npm run package:tizen` looks for the Tizen CLI in `TIZEN_CLI`, `~/tizen-studio`, `C:\tizen-studio` and on `PATH`. It signs with the active certificate profile, or with the one named in `TIZEN_SECURITY_PROFILE`.
- Create the certificate in Tizen Studio → Tools → Certificate Manager (Samsung type, TV). Add the TV's DUID to the distributor certificate for development devices.
- On the TV, turn on Developer Mode (Apps → type 12345 → enter your PC's IP), then run `npm run install:tizen -- <tv-ip>`.
- Tizen web apps cannot open UDP or raw TCP sockets. Discovery therefore uses the ONVIF HTTP scan, and playback uses the TV's native RTSP player (AVPlay). Tizen 4+ (2018 TVs and later). Back key: 10009.

### Windows / macOS (Electron)

- The installers are unsigned. On Windows, SmartScreen asks you to confirm ("More info → Run anyway"). On macOS, the app is ad-hoc signed: right-click → Open the first time. Downloaded copies may need `xattr -dr com.apple.quarantine "/Applications/Camera Finder.app"`.
- To sign, set `CSC_LINK` / `CSC_KEY_PASSWORD` (Windows `.pfx` or macOS Developer ID `.p12`) before `npm run package:*`. For macOS notarization, also set `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`.
- macOS asks for camera access (USB cameras) and local-network access (IP discovery) on first use.

### Android (phones, tablets, Android TV / Google TV)

- React Native 0.88 with the **React Native CLI** (no Expo). Android 8.0+ (API 26).
- The APK appears in the Android TV launcher (leanback banner) and works with a D-pad remote.
- **Release signing:** without a release key the APK is signed with the debug key. That is fine for side-loading, but Google Play rejects it. For Play builds:
  ```bash
  keytool -genkeypair -v -storetype PKCS12 -keystore camerafinder.keystore -alias camerafinder -keyalg RSA -keysize 2048 -validity 10000
  export CF_RELEASE_STORE_FILE=/abs/path/camerafinder.keystore CF_RELEASE_STORE_PASSWORD=... CF_RELEASE_KEY_ALIAS=camerafinder CF_RELEASE_KEY_PASSWORD=...
  npm run package:android:aab
  ```
- **USB cameras:** Android lists UVC cameras that the device's camera service exposes as external cameras (Android TV boxes, Android 14+ phones with USB webcam support). Built-in cameras are listed too.

### iOS / iPadOS

- Run `cd apps/mobile/ios && pod install` once, then open `CameraFinder.xcworkspace` in Xcode, select your team, and run.
- To build an `.ipa`: `IOS_TEAM_ID=ABCDE12345 npm run package:ios`. The default export method is `release-testing` (ad-hoc, for registered devices). Set `IOS_EXPORT_METHOD=app-store-connect` for TestFlight and the App Store.
- iPadOS 17+ lists USB-C webcams as external cameras.
- iOS asks for local-network permission on the first scan. Multicast WS-Discovery on iOS needs Apple's `com.apple.developer.networking.multicast` entitlement, which you request from Apple. Without it, cameras are still found by the subnet scan.
- Apple TV (tvOS) is not a React Native CLI target and has no camera APIs. iPhones and iPads connect to TVs and monitors through AirPlay or HDMI.

## Project layout

```
packages/core/      shared discovery, ONVIF, RTSP and fMP4 code, and its tests (node --test)
packages/web-ui/    the shared TV and desktop UI (list + 3-grid viewer, D-pad navigation)
apps/electron/      Windows / macOS app (main process = Node core, renderer = web-ui)
apps/webos/         LG app (web-ui + PalmServiceBridge) and Luna JS service
apps/tizen/         Samsung app (web-ui + webapis / AVPlay)
apps/mobile/        React Native CLI app (Android + iOS)
scripts/            build.js (esbuild bundles), package-webos.js, package-tizen.js, package-mobile.js
tools/simulator/    virtual ONVIF / RTSP camera
tools/tv-harness/   emulated webOS / Tizen runtimes for automated tests
tools/make-icons.js generates every app icon / TV banner
```
