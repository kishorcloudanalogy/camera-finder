const path = require('path');

module.exports = {
  preset: '@react-native/jest-preset',
  setupFiles: ['<rootDir>/jest/setup.js'],
  moduleNameMapper: {
    '^@camera-finder/core$': path.join(__dirname, '../../packages/core/src/index.js'),
  },
  transformIgnorePatterns: ['/camera-finder/(tools|packages)/', 'node_modules/(?!(@react-native|react-native|@react-native-community|@react-native-async-storage)/)'],
  testTimeout: 60000,
};
