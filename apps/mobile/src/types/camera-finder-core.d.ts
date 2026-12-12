// The shared core (packages/core) is plain CommonJS JavaScript.
declare module '@camera-finder/core' {
  const core: any;
  export = core;
}
declare module '@camera-finder/core/src/*' {
  const mod: any;
  export = mod;
}
declare module 'react-native-vlc-media-player/VLCPlayer' {
  import type { Component } from 'react';
  export default class VLCPlayer extends Component<any> {}
}
