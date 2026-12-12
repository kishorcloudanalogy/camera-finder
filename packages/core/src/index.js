'use strict';
/** @camera-finder/core public API (platform independent). */
const hash = require('./hash');
const xml = require('./xml');
const auth = require('./auth');
const http = require('./http');
const onvif = require('./onvif');
const wsdiscovery = require('./wsdiscovery');
const subnet = require('./subnet');
const vendors = require('./vendors');
const finder = require('./finder');
const sdp = require('./rtsp/sdp');
const rtsp = require('./rtsp/client');
const pipeline = require('./rtsp/pipeline');
const tlsproxy = require('./rtsp/tlsproxy');
const fmp4 = require('./rtsp/fmp4');
const h264 = require('./rtsp/h264');
const h265 = require('./rtsp/h265');
const details = require('./details');

module.exports = {
  hash,
  xml,
  auth,
  http,
  onvif,
  wsdiscovery,
  subnet,
  vendors,
  sdp,
  rtsp,
  fmp4,
  h264,
  h265,
  details,
  CameraFinder: finder.CameraFinder,
  createAbort: finder.createAbort,
  OnvifClient: onvif.OnvifClient,
  RtspClient: rtsp.RtspClient,
  RtspToFmp4: pipeline.RtspToFmp4,
  probeRtsp: rtsp.probeRtsp,
  startRtspTlsProxy: tlsproxy.startRtspTlsProxy,
};
