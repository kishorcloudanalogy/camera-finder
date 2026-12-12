/* eslint-env jest */
/* Native-module mocks for unit / UI tests. The camera discovery core itself is NOT mocked:
 * tests use the real @camera-finder/core with Node sockets against tools/simulator. */
jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest'));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);

jest.mock('react-native-vision-camera', () => {
  const React = require('react');
  const { View } = require('react-native');
  const mk = (id, name, position) => ({
    id,
    localizedName: name,
    position,
    manufacturer: position === 'external' ? 'Logitech' : 'Google',
    modelID: position === 'external' ? 'C920' : 'cam0',
    supportedPixelFormats: ['yuv'],
    supportedFPSRanges: [{ min: 5, max: 30 }],
    hasTorch: position === 'back',
    hasFlash: false,
    minZoom: 1,
    maxZoom: 4,
    getSupportedResolutions: () => [
      { width: 1920, height: 1080 },
      { width: 1280, height: 720 },
      { width: 640, height: 480 },
    ],
  });
  const devices = [mk('0', 'Back Camera', 'back'), mk('usb-1', 'HD Pro Webcam C920', 'external')];
  return {
    __devices: devices,
    useCameraDevices: () => devices,
    useCameraPermission: () => ({ status: 'authorized', hasPermission: true, canRequestPermission: false, requestPermission: async () => true }),
    Camera: (props) => React.createElement(View, { ...props, testID: 'usb-camera' }),
  };
});

jest.mock('react-native-vlc-media-player/VLCPlayer', () => {
  const React = require('react');
  const { View } = require('react-native');
  return { __esModule: true, default: (props) => React.createElement(View, { ...props, testID: 'vlc-player' }) };
});
