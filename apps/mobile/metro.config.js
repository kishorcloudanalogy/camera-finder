const path = require('path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

const coreDir = path.resolve(__dirname, '../../packages/core');

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * The shared camera-discovery core lives outside the app folder (packages/core).
 */
const config = {
  watchFolders: [coreDir],
  resolver: {
    extraNodeModules: { '@camera-finder/core': coreDir },
    nodeModulesPaths: [path.resolve(__dirname, 'node_modules')],
    // packages/core/node is for Node.js only (Electron / webOS) – never bundle it
    blockList: [/packages[\\/]core[\\/](node|test)[\\/].*/],
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
