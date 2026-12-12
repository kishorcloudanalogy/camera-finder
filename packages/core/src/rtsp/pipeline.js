'use strict';
/**
 * RTSP -> fragmented MP4 live pipeline.
 *
 *   const p = new RtspToFmp4({ url, username, password, connect,
 *     onInit({ data, mime, codec, width, height, fps, encoding }),
 *     onSegment(data), onError(err), onStats(stats), onClose() })
 *   await p.start(); ... p.stop();
 */
const { RtspClient, RtspError, parseRtpPacket } = require('./client');
const H264 = require('./h264');
const H265 = require('./h265');
const { base64Decode } = require('../hash');
const fmp4 = require('./fmp4');

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function selectVideoTrack(sdp) {
  const videos = sdp.media.filter((m) => m.type === 'video');
  return (
    videos.find((m) => m.encoding === 'H264') ||
    videos.find((m) => m.encoding === 'H265' || m.encoding === 'HEVC') ||
    null
  );
}

class RtspToFmp4 {
  constructor(opts) {
    this.opts = opts;
    this.client = null;
    this.codec = null; // 'h264' | 'h265'
    this.params = { vps: null, sps: null, pps: null };
    this.initSent = null;
    this.sequence = 1;
    this.extTs = null;
    this.lastRawTs = null;
    this.baseTs = null;
    this.pendingAu = null;
    this.lastDuration = 3000;
    this.waitingKeyframe = true;
    this.stopped = false;
    this.stats = { frames: 0, bytes: 0, keyframes: 0, fps: 0, bitrateKbps: 0, width: 0, height: 0, codec: '', encoding: '', startedAt: 0 };
    this._windowFrames = 0;
    this._windowBytes = 0;
    this._windowStart = 0;
    this.info = null;
  }

  async start() {
    const o = this.opts;
    this.client = new RtspClient({ url: o.url, username: o.username, password: o.password, connect: o.connect, timeout: o.timeout });
    this.client.onClose = (err) => {
      if (!this.stopped) {
        this._error(new RtspError('Stream ended: connection closed by camera' + (err ? ` (${err.message || err})` : ''), 'NETWORK'));
      }
    };
    try {
      await this.client.options().catch((e) => {
        if (e.code === 'AUTH' || e.code === 'NETWORK') throw e;
      });
      const desc = await this.client.describe();
      const track = selectVideoTrack(desc.sdp);
      if (!track) {
        const encs = desc.sdp.media.map((m) => `${m.type}/${m.encoding || m.payloadType}`).join(', ');
        throw new RtspError(`No H.264/H.265 video track in stream (found: ${encs || 'none'})`, 'CODEC');
      }
      this.codec = track.encoding === 'H264' ? 'h264' : 'h265';
      this.payloadType = track.payloadType;
      this.info = { sdp: desc.sdp, track, server: desc.server };
      this._loadSpropParams(track);
      const depack = this.codec === 'h264' ? new H264.H264Depacketizer((au) => this._onAu(au)) : new H265.H265Depacketizer((au) => this._onAu(au));
      const setupRes = await this.client.setup(track.controlUrl, 0);
      const rtpChannel = setupRes.channel;
      this.client.onInterleaved = (channel, data) => {
        if (channel !== rtpChannel || this.stopped) return;
        const pkt = parseRtpPacket(data);
        if (!pkt || pkt.payloadType !== this.payloadType) return;
        this.stats.bytes += data.length;
        this._windowBytes += data.length;
        depack.push(pkt);
      };
      this.stats.startedAt = Date.now();
      this._windowStart = Date.now();
      await this.client.play();
      this.stats.tls = this.client.tls;
      this.stats.transport = this.client.tls ? 'RTSP over TLS (rtsps), TCP interleaved' : 'RTSP, TCP interleaved';
      if (this.opts.onStarted) this.opts.onStarted({ codec: this.codec, server: desc.server, sdp: desc.sdp });
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  _loadSpropParams(track) {
    const p = track.parameters || {};
    try {
      if (this.codec === 'h264' && p['sprop-parameter-sets']) {
        const sets = p['sprop-parameter-sets'].split(',').map((s) => base64Decode(s.trim())).filter((x) => x.length);
        for (const n of sets) this._storeParam(n);
      } else if (this.codec === 'h265') {
        if (p['sprop-vps']) this._storeParam(base64Decode(p['sprop-vps']));
        if (p['sprop-sps']) this._storeParam(base64Decode(p['sprop-sps']));
        if (p['sprop-pps']) this._storeParam(base64Decode(p['sprop-pps']));
      }
    } catch (e) {
      /* malformed sprop: rely on in-band parameter sets */
    }
  }

  /** Store VPS/SPS/PPS; returns true for parameter-set NAL units. */
  _storeParam(nal) {
    if (this.codec === 'h264') {
      const t = H264.nalType(nal);
      if (t === H264.NAL.SPS) this.params.sps = nal;
      else if (t === H264.NAL.PPS) this.params.pps = nal;
      else return false;
      return true;
    }
    const t = H265.nalType(nal);
    if (t === H265.NAL.VPS) this.params.vps = nal;
    else if (t === H265.NAL.SPS) this.params.sps = nal;
    else if (t === H265.NAL.PPS) this.params.pps = nal;
    else return false;
    return true;
  }

  _paramsReady() {
    return this.codec === 'h264' ? !!(this.params.sps && this.params.pps) : !!(this.params.vps && this.params.sps && this.params.pps);
  }

  _maybeSendInit() {
    if (!this._paramsReady()) return false;
    const key = this.params.sps;
    if (this.initSent && sameBytes(this.initSent.sps, key) && sameBytes(this.initSent.pps, this.params.pps)) return true;
    let width, height, codecStr, fps, profile;
    if (this.codec === 'h264') {
      const info = H264.parseSps(this.params.sps);
      width = info.width;
      height = info.height;
      fps = info.fps;
      profile = H264.profileName(info.profileIdc) + ' @ L' + (info.levelIdc / 10).toFixed(1);
      codecStr = H264.codecString(this.params.sps);
      this._track = { codec: 'h264', width, height, config: H264.avcC([this.params.sps], [this.params.pps]) };
    } else {
      const info = H265.parseSps(this.params.sps);
      width = info.width;
      height = info.height;
      fps = info.fps;
      profile = H265.profileName(info.profileIdc) + ' @ L' + (info.levelIdc / 30).toFixed(1);
      codecStr = H265.codecString(this.params.sps);
      this._track = { codec: 'h265', width, height, config: H265.hvcC([this.params.vps], [this.params.sps], [this.params.pps]) };
    }
    const data = fmp4.initSegment(this._track);
    this.initSent = { sps: this.params.sps, pps: this.params.pps };
    this.stats.width = width;
    this.stats.height = height;
    this.stats.codec = codecStr;
    this.stats.encoding = this.codec === 'h264' ? 'H.264' : 'H.265';
    this.stats.profile = profile;
    if (this.opts.onInit) {
      this.opts.onInit({ data, mime: `video/mp4; codecs="${codecStr}"`, codec: codecStr, encoding: this.stats.encoding, profile, width, height, fps });
    }
    return true;
  }

  _onAu(au) {
    if (this.stopped) return;
    // extend 32-bit RTP timestamps
    if (this.lastRawTs === null) {
      this.extTs = 0;
    } else {
      let diff = (au.timestamp - this.lastRawTs) | 0;
      if (diff < -900000 || diff > 900000) diff = this.lastDuration; // discontinuity
      this.extTs += diff;
    }
    this.lastRawTs = au.timestamp;
    const frameNalus = [];
    for (const n of au.nalus) {
      if (this._storeParam(n)) continue;
      const t = this.codec === 'h264' ? H264.nalType(n) : H265.nalType(n);
      if (this.codec === 'h264' && t === H264.NAL.AUD) continue;
      if (this.codec === 'h265' && t === H265.NAL.AUD) continue;
      frameNalus.push(n);
    }
    if (!frameNalus.length) return;
    if (this.waitingKeyframe) {
      if (!au.keyframe) return;
      if (!this._maybeSendInit()) return;
      this.waitingKeyframe = false;
      this.baseTs = this.extTs;
    } else if (au.keyframe) {
      this._maybeSendInit(); // resolution / parameter change
    }
    const frame = { ts: this.extTs - this.baseTs, keyframe: au.keyframe, data: fmp4.toLengthPrefixed(frameNalus) };
    this._emitPrevious(frame.ts);
    this.pendingAu = frame;
  }

  _emitPrevious(nextTs) {
    const prev = this.pendingAu;
    if (!prev) return;
    let duration = nextTs - prev.ts;
    if (duration <= 0 || duration > 90000 * 5) duration = this.lastDuration;
    else this.lastDuration = duration;
    const seg = fmp4.mediaSegment(this.sequence++, prev.ts, [{ data: prev.data, duration, keyframe: prev.keyframe }]);
    this.stats.frames++;
    this._windowFrames++;
    if (prev.keyframe) this.stats.keyframes++;
    const now = Date.now();
    if (now - this._windowStart >= 1000) {
      const secs = (now - this._windowStart) / 1000;
      this.stats.fps = Math.round((this._windowFrames / secs) * 10) / 10;
      this.stats.bitrateKbps = Math.round((this._windowBytes * 8) / 1000 / secs);
      this._windowFrames = 0;
      this._windowBytes = 0;
      this._windowStart = now;
      if (this.opts.onStats) this.opts.onStats(Object.assign({}, this.stats));
    }
    if (this.opts.onSegment) this.opts.onSegment(seg, { keyframe: prev.keyframe, ts: prev.ts, duration });
  }

  _error(e) {
    if (this.stopped) return;
    this.stop();
    if (this.opts.onError) this.opts.onError(e);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.client) {
      this.client.teardown().catch(() => {});
    }
    if (this.opts.onClose) this.opts.onClose();
  }
}

module.exports = { RtspToFmp4, selectVideoTrack };
