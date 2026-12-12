'use strict';
/**
 * Players used by the live view (grid 3):
 *  - UsbPlayer: getUserMedia() capture of a USB / built-in camera
 *  - MsePlayer: plays fragmented MP4 (from the RTSP pipeline) through Media Source Extensions
 * Every player exposes { stop(), snapshot() -> dataURL, stats }.
 */

function captureVideoFrame(video) {
  if (!video || !video.videoWidth) throw new Error('No video frame available yet');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.92);
}

/* ------------------------------- USB ------------------------------- */

function mediaDevicesAvailable() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.enumerateDevices && navigator.mediaDevices.getUserMedia);
}

/**
 * List cameras visible to the browser engine (USB / built-in / virtual).
 * Labels are only exposed after a permission grant, so we request a short stream first.
 */
async function listUsbCameras() {
  if (!mediaDevicesAvailable()) return { cameras: [], error: 'This device does not expose a camera API (navigator.mediaDevices).' };
  let devices = await navigator.mediaDevices.enumerateDevices();
  let error = '';
  const needsLabels = devices.some((d) => d.kind === 'videoinput' && !d.label);
  if (needsLabels) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      s.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (e) {
      error = e && e.name === 'NotAllowedError' ? 'Camera permission was denied.' : e && e.name === 'NotFoundError' ? '' : `Camera access failed: ${(e && e.message) || e}`;
    }
  }
  const cams = devices
    .filter((d) => d.kind === 'videoinput')
    .map((d, i) => {
      const label = d.label || `Camera ${i + 1}`;
      const vidpid = /\(([0-9a-f]{4}):([0-9a-f]{4})\)/i.exec(label);
      return {
        id: 'usb:' + (d.deviceId || i),
        type: 'usb',
        deviceId: d.deviceId,
        groupId: d.groupId,
        label,
        name: label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, ''),
        displayName: label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, ''),
        usbVendorId: vidpid ? vidpid[1] : '',
        usbProductId: vidpid ? vidpid[2] : '',
        kind: /facetime|integrated|built-?in|front|back|rear/i.test(label) ? 'Built-in camera' : /virtual|obs|snap camera|fake/i.test(label) ? 'Virtual camera' : 'USB camera',
        connection: /facetime|integrated|built-?in/i.test(label) ? 'Internal bus' : 'USB (UVC)',
      };
    });
  return { cameras: cams, error };
}

class UsbPlayer {
  constructor(container, camera, options) {
    this.container = container;
    this.camera = camera;
    this.options = options || {};
    this.video = null;
    this.stream = null;
    this.stats = { player: 'MediaStream (getUserMedia)' };
    this._fpsTimer = null;
  }

  async start() {
    const o = this.options;
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.className = 'live-video' + (o.mirror ? ' mirrored' : '');
    this.video = video;
    this.container.appendChild(video);
    const constraints = { deviceId: this.camera.deviceId ? { exact: this.camera.deviceId } : undefined };
    if (o.width) constraints.width = { ideal: o.width };
    if (o.height) constraints.height = { ideal: o.height };
    if (o.frameRate) constraints.frameRate = { ideal: o.frameRate };
    this.stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
    video.srcObject = this.stream;
    await new Promise((resolve) => {
      if (video.readyState >= 2) resolve();
      else video.addEventListener('loadeddata', resolve, { once: true });
      setTimeout(resolve, 4000);
    });
    try {
      await video.play();
    } catch (e) {
      /* autoplay with muted video is allowed; ignore */
    }
    this._measureFps();
    return this.describe();
  }

  _measureFps() {
    const v = this.video;
    if (!v) return;
    let last = null;
    this._fpsTimer = setInterval(() => {
      const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
      const frames = q ? q.totalVideoFrames : v.webkitDecodedFrameCount;
      if (typeof frames === 'number') {
        if (last !== null) this.stats.fps = Math.max(0, frames - last);
        last = frames;
      }
      if (this.onStats) this.onStats(Object.assign({}, this.stats));
    }, 1000);
  }

  describe() {
    const track = this.stream && this.stream.getVideoTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};
    let caps = {};
    try {
      caps = track && track.getCapabilities ? track.getCapabilities() : {};
    } catch (e) {
      caps = {};
    }
    return { label: track ? track.label : '', settings, capabilities: caps };
  }

  snapshot() {
    return captureVideoFrame(this.video);
  }

  setMirror(on) {
    if (this.video) this.video.classList.toggle('mirrored', !!on);
  }

  stop() {
    if (this._fpsTimer) clearInterval(this._fpsTimer);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.video) {
      this.video.srcObject = null;
      if (this.video.parentNode) this.video.parentNode.removeChild(this.video);
    }
    this.stream = null;
    this.video = null;
  }
}

/* ------------------------------- MSE ------------------------------- */

function mseSupported(mime) {
  const MS = window.MediaSource || window.WebKitMediaSource;
  if (!MS) return false;
  return mime ? MS.isTypeSupported(mime) : true;
}

class MsePlayer {
  constructor(container) {
    this.container = container;
    this.video = document.createElement('video');
    this.video.className = 'live-video';
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.setAttribute('playsinline', '');
    container.appendChild(this.video);
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.queue = [];
    this.mime = '';
    this.destroyed = false;
    this.stats = { player: 'Media Source Extensions (fMP4)' };
    this.onError = null;
    this.onPlaying = null;
    this._playingNotified = false;
    this._lastTrim = 0;
    this._watchdog = setInterval(() => this._keepLive(), 1000);
  }

  /** info: { mime, data } from the RTSP -> fMP4 pipeline */
  init(info) {
    if (this.destroyed) return;
    if (!mseSupported()) throw Object.assign(new Error('Media Source Extensions are not supported on this device'), { code: 'CODEC' });
    if (!mseSupported(info.mime)) {
      throw Object.assign(new Error(`This device cannot decode ${info.encoding || ''} (${info.codec}). Choose another stream profile (H.264 is the most compatible).`), { code: 'CODEC' });
    }
    if (this.sourceBuffer && this.mime === info.mime) {
      this._enqueue(info.data);
      return;
    }
    if (this.sourceBuffer && this.sourceBuffer.changeType) {
      this.sourceBuffer.changeType(info.mime);
      this.mime = info.mime;
      this._enqueue(info.data);
      return;
    }
    this._teardownSource();
    this.mime = info.mime;
    const MS = window.MediaSource || window.WebKitMediaSource;
    const ms = new MS();
    this.mediaSource = ms;
    this.queue = [info.data];
    ms.addEventListener('sourceopen', () => {
      if (this.destroyed || this.mediaSource !== ms) return;
      try {
        this.sourceBuffer = ms.addSourceBuffer(info.mime);
        this.sourceBuffer.addEventListener('updateend', () => this._pump());
        this.sourceBuffer.addEventListener('error', () => this._fail(new Error('The decoder rejected the stream data')));
        this._pump();
      } catch (e) {
        this._fail(e);
      }
    });
    this.video.src = URL.createObjectURL(ms);
    this.video.addEventListener('error', () => {
      const err = this.video.error;
      if (err && !this.destroyed) this._fail(new Error(`Video decode error (${err.code}${err.message ? ': ' + err.message : ''})`));
    });
    this.video.addEventListener('playing', () => {
      if (!this._playingNotified && this.onPlaying) {
        this._playingNotified = true;
        this.onPlaying();
      }
    });
  }

  append(data) {
    if (this.destroyed || !this.mediaSource) return;
    this._enqueue(data);
  }

  _enqueue(data) {
    this.queue.push(data);
    if (this.queue.length > 300) this.queue.splice(1, this.queue.length - 150); // decoder too slow: drop backlog
    this._pump();
  }

  _pump() {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating || !this.queue.length || this.destroyed) return;
    const data = this.queue.shift();
    try {
      sb.appendBuffer(data);
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        this.queue.unshift(data);
        this._trim(true);
      } else {
        this._fail(e);
        return;
      }
    }
    if (this.video.paused && this.video.buffered.length) {
      const p = this.video.play();
      if (p && p.catch) p.catch(() => {});
    }
  }

  _trim(force) {
    const sb = this.sourceBuffer;
    const v = this.video;
    if (!sb || sb.updating || !v.buffered.length) return;
    const start = v.buffered.start(0);
    if (force || v.currentTime - start > 30) {
      const end = Math.max(start, v.currentTime - 5);
      if (end > start) {
        try {
          sb.remove(start, end);
        } catch (e) {
          /* ignore */
        }
      }
    }
  }

  _keepLive() {
    const v = this.video;
    if (!v || !v.buffered.length || this.destroyed) return;
    const end = v.buffered.end(v.buffered.length - 1);
    const start = v.buffered.start(0);
    if (v.currentTime < start) v.currentTime = start + 0.05;
    const lag = end - v.currentTime;
    this.stats.latency = Math.round(lag * 1000);
    if (lag > 2.5) v.currentTime = Math.max(start, end - 0.4); // stay live
    else if (lag > 1.0) v.playbackRate = 1.1;
    else v.playbackRate = 1.0;
    if (Date.now() - this._lastTrim > 10000) {
      this._lastTrim = Date.now();
      this._trim(false);
    }
    if (v.paused && v.readyState >= 2) {
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }
  }

  _fail(e) {
    if (this.destroyed) return;
    if (this.onError) this.onError(e);
  }

  _teardownSource() {
    if (this.video && this.video.src) {
      try {
        URL.revokeObjectURL(this.video.src);
      } catch (e) {
        /* ignore */
      }
    }
    this.sourceBuffer = null;
    this.mediaSource = null;
  }

  snapshot() {
    return captureVideoFrame(this.video);
  }

  stop() {
    this.destroyed = true;
    clearInterval(this._watchdog);
    this._teardownSource();
    if (this.video) {
      this.video.removeAttribute('src');
      try {
        this.video.load();
      } catch (e) {
        /* ignore */
      }
      if (this.video.parentNode) this.video.parentNode.removeChild(this.video);
    }
    this.queue = [];
  }
}

module.exports = { UsbPlayer, MsePlayer, listUsbCameras, mediaDevicesAvailable, mseSupported, captureVideoFrame };
