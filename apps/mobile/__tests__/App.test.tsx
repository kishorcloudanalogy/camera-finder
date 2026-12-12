/**
 * End-to-end UI test of the React Native app. Runs the real UI with the real
 * discovery core (Node sockets instead of RN native sockets) against the
 * camera simulator in tools/simulator: discovery, 3-grid viewer, ONVIF
 * details, stream profile switching, USB camera, manual add and BACK.
 */
import React from 'react';
import { BackHandler } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';

const { startSimulator, lanAddress } = require('../../../tools/simulator');
const nodePlatform = require('../../../packages/core/node');
const core = require('../../../packages/core/src');

const LAN = lanAddress();
let sim: any;

jest.mock('../src/platform', () => {
  const np = require('../../../packages/core/node');
  const c = require('../../../packages/core/src');
  const lan = require('../../../tools/simulator').lanAddress();
  const ports = (globalThis as any).__simPorts || {};
  const finder = new c.CameraFinder(
    np.createNodePlatform({ wsDiscovery: undefined, getInterfaces: async () => [{ name: 'test', address: lan, netmask: '255.255.255.255' }] }),
    { rtspPorts: [ports.rtsp], httpPorts: [ports.http] },
  );
  return { finder, platform: finder.platform };
});

beforeAll(async () => {
  sim = await startSimulator({ rtspPort: 0, httpPort: 0, publicHost: LAN, wsDiscovery: false });
  (globalThis as any).__simPorts = { rtsp: sim.rtspPort, http: sim.httpPort };
});
afterAll(async () => {
  await sim?.stop();
});

const realTimers = () => new Promise<void>((res) => setTimeout(() => res(), 50));
async function waitFor<T>(fn: () => T, what: string, timeout = 20000): Promise<T> {
  const start = Date.now();
  let lastErr: any;
  while (Date.now() - start < timeout) {
    try {
      const v = fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await act(realTimers);
  }
  throw new Error(`Timed out waiting for ${what}${lastErr ? ': ' + lastErr.message : ''}`);
}
const byId = (r: ReactTestRenderer.ReactTestRenderer, id: string) => r.root.findAll((n) => n.props.testID === id && typeof n.type !== 'string')[0];
const press = async (r: ReactTestRenderer.ReactTestRenderer, id: string) => {
  const n = byId(r, id);
  if (!n) throw new Error('missing ' + id);
  await act(async () => n.props.onPress());
};
const type = async (r: ReactTestRenderer.ReactTestRenderer, id: string, v: string) => {
  const n = byId(r, id);
  await act(async () => n.props.onChangeText(v));
};
const allText = (r: ReactTestRenderer.ReactTestRenderer) =>
  r.root
    .findAll((n) => (n.type as any) === 'Text' || (n.type as any)?.displayName === 'Text')
    .map((n) => [].concat(n.props.children).filter((x) => typeof x === 'string' || typeof x === 'number').join(''))
    .join('\n');

test('discovers USB + IP cameras, shows 3 grids with details and live stream, switches profiles', async () => {
  const backHandlers: Array<() => boolean> = [];
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_ev: any, fn: any) => {
    backHandlers.push(fn);
    return { remove: () => backHandlers.splice(backHandlers.indexOf(fn), 1) } as any;
  });
  const App = require('../App').default;
  let r!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    r = ReactTestRenderer.create(<App />);
  });

  // USB cameras: external first
  expect(byId(r, 'cam-usb:usb-1')).toBeTruthy();
  expect(byId(r, 'cam-usb:0')).toBeTruthy();
  expect(allText(r)).toContain('USB cameras (2)');

  // IP camera discovered by the port scan + ONVIF
  const ipId = `cam-ip:${LAN}`;
  await waitFor(() => byId(r, ipId), 'IP camera in list');
  await waitFor(() => /Found 1 IP camera/.test(allText(r)), 'scan finished');

  // Select -> 3 grids
  await press(r, ipId);
  const t0 = allText(r);
  expect(t0).toContain('1 · Camera options');
  expect(t0).toContain('2 · Camera details');
  expect(t0).toContain('3 · Live stream');

  // Default creds admin/'' fail -> auth prompt
  await waitFor(() => /username and password|password|Unauthorized|credentials/i.test(allText(r)) && !byId(r, 'vlc-player'), 'auth prompt');
  await type(r, 'opt-user', 'admin');
  await type(r, 'opt-pass', 'camera123');
  await press(r, 'opt-connect');

  // Details from ONVIF
  const player = await waitFor(() => byId(r, 'vlc-player'), 'VLC player');
  const text = allText(r);
  expect(text).toContain('Simulator Camera');
  expect(text).toContain('SIM-CAM-1080');
  expect(text).toContain(LAN);
  expect(text).toContain(`rtsp://${LAN}:${sim.rtspPort}/live/main`);
  expect(text).toContain('admin');
  expect(text).not.toContain('camera123'); // password masked
  expect(byId(r, 'st-onvif:main') || r.root.findAll((n) => String(n.props.testID || '').startsWith('st-')).length).toBeTruthy();

  // The URL handed to libVLC carries credentials and is a working RTSP stream
  const uri = player.props.source.uri;
  expect(uri).toBe(`rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/main`);
  expect(player.props.source.initOptions).toContain('--rtsp-tcp');
  const probe = await core.probeRtsp({ url: core.vendors.stripCredentials(uri), username: 'admin', password: 'camera123', connect: nodePlatform.connect });
  expect(probe.ok).toBe(true);
  expect(probe.sdp.media[0].encoding).toBe('H264');

  // VLC reports playing -> status cleared, stats show resolution
  await act(async () => {
    player.props.onPlaying();
    player.props.onLoad({ videoSize: { width: 1280, height: 720 } });
  });
  expect(byId(r, 'live-status')).toBeUndefined();
  expect(allText(r)).toContain('1280×720');

  // Show password reveals it in details
  await press(r, 'opt-showpw');
  expect(allText(r)).toContain('camera123');

  // Switch to the sub stream profile
  const subBtn = r.root.findAll((n) => typeof n.type !== 'string' && /^st-.*sub/i.test(String(n.props.testID || '')))[0];
  expect(subBtn).toBeTruthy();
  await act(async () => subBtn.props.onPress());
  const p2 = await waitFor(() => byId(r, 'vlc-player'), 'player after switch');
  expect(p2.props.source.uri).toBe(`rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/sub`);

  // Custom URL
  await type(r, 'opt-url', `rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/hevc`);
  await press(r, 'opt-play-url');
  expect(byId(r, 'vlc-player').props.source.uri).toBe(`rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/hevc`);

  // Full screen and back
  await press(r, 'act-full');
  expect(allText(r)).not.toContain('2 · Camera details');
  await press(r, 'exit-full');
  expect(allText(r)).toContain('2 · Camera details');

  // Switch to USB camera from the options grid
  await press(r, 'switch-usb:usb-1');
  const usbCam = byId(r, 'usb-camera');
  expect(usbCam).toBeTruthy();
  expect(usbCam.props.device.id).toBe('usb-1');
  expect(usbCam.props.isActive).toBe(true);
  const ut = allText(r);
  expect(ut).toContain('HD Pro Webcam C920');
  expect(ut).toContain('USB camera');
  expect(ut).toContain('1920×1080, 1280×720, 640×480');
  expect(ut).toContain('5 – 30');

  // Hardware BACK returns to the list
  let handled = false;
  await act(async () => {
    handled = backHandlers[backHandlers.length - 1]();
  });
  expect(handled).toBe(true);
  expect(byId(r, 'rescan')).toBeTruthy();
  expect(byId(r, 'usb-camera')).toBeUndefined();
  // On the list screen BACK is left to the OS (exit app)
  expect(backHandlers[backHandlers.length - 1]()).toBe(false);

  await act(async () => r.unmount());
});

test('manual IP camera: validation and adding by RTSP URL', async () => {
  const App = require('../App').default;
  let r!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    r = ReactTestRenderer.create(<App />);
  });
  await press(r, 'add-manual');
  await type(r, 'manual-ip', '999.1.1.1');
  await press(r, 'manual-add');
  expect(allText(r)).toContain('valid IPv4');
  await type(r, 'manual-ip', '');
  await type(r, 'manual-rtspUrl', `rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/sub`);
  await type(r, 'manual-name', 'Garage');
  await press(r, 'manual-add');

  // Opens the viewer directly with the manual stream
  const player = await waitFor(() => byId(r, 'vlc-player'), 'manual stream player');
  expect(player.props.source.uri).toBe(`rtsp://admin:camera123@${LAN}:${sim.rtspPort}/live/sub`);
  expect(allText(r)).toContain('3 · Live stream');
  await act(async () => r.unmount());
});
