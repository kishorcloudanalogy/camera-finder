'use strict';
/**
 * Emulates the Samsung Tizen TV web APIs used by Camera Finder:
 * webapis.network, webapis.avplay, tizen.tvinputdevice / application / systeminfo.
 * AVPlay is reproduced with an RTSP->fMP4 backend and a <video> placed at the display rect.
 */
const { ipcRenderer } = require('electron');

let iface = { address: '127.0.0.1', netmask: '255.255.255.0' };
ipcRenderer.invoke('harness:interfaces').then((list) => {
  if (list && list.length) iface = list[0];
});

const avState = { id: null, url: '', listener: {}, rect: [0, 0, 1920, 1080], video: null, ms: null, sb: null, queue: [], info: null, state: 'NONE' };
let counter = 0;

function placeVideo() {
  const v = avState.video;
  if (!v) return;
  const scale = window.innerWidth / 1920;
  const [x, y, w, h] = avState.rect;
  Object.assign(v.style, { position: 'fixed', left: x * scale + 'px', top: y * scale + 'px', width: w * scale + 'px', height: h * scale + 'px', zIndex: '-1', objectFit: 'contain', background: '#000' });
}

function pump() {
  const sb = avState.sb;
  if (sb && !sb.updating && avState.queue.length) sb.appendBuffer(avState.queue.shift());
}

ipcRenderer.on('avplay:event', (event, { id, type, payload }) => {
  if (id !== avState.id) return;
  if (type === 'init') {
    avState.info = payload;
    if (!avState.ms) {
      const ms = new MediaSource();
      avState.ms = ms;
      avState.queue.push(payload.data);
      ms.addEventListener('sourceopen', () => {
        avState.sb = ms.addSourceBuffer(payload.mime);
        avState.sb.addEventListener('updateend', pump);
        pump();
      });
      avState.video.src = URL.createObjectURL(ms);
      avState.video.play().catch(() => {});
      if (avState.onReady) avState.onReady();
    } else avState.queue.push(payload.data);
  } else if (type === 'segment') {
    avState.queue.push(payload);
    pump();
    const v = avState.video;
    if (v && v.buffered.length && v.buffered.end(0) - v.currentTime > 2) v.currentTime = v.buffered.end(0) - 0.3;
  } else if (type === 'error' && avState.listener.onerror) avState.listener.onerror(payload.code === 'AUTH' ? 'PLAYER_ERROR_AUTHENTICATION' : 'PLAYER_ERROR_CONNECTION_FAILED');
});

const avplay = {
  open(url) {
    avState.url = url;
    avState.id = 'av-' + ++counter;
    avState.state = 'IDLE';
  },
  setListener(l) {
    avState.listener = l || {};
  },
  setDisplayRect(x, y, w, h) {
    avState.rect = [x, y, w, h];
    placeVideo();
  },
  setDisplayMethod() {},
  setTimeoutForBuffering() {},
  prepareAsync(success, error) {
    const v = document.createElement('video');
    v.className = 'avplay-emu';
    v.muted = true;
    v.autoplay = true;
    document.body.appendChild(v);
    avState.video = v;
    placeVideo();
    avState.onReady = () => {
      avState.state = 'READY';
      success();
    };
    ipcRenderer.invoke('avplay:open', avState.id, avState.url).then((r) => {
      if (!r.ok) error({ name: r.code === 'AUTH' ? 'PLAYER_ERROR_AUTHENTICATION' : 'PLAYER_ERROR_CONNECTION_FAILED', message: r.message });
    });
  },
  play() {
    avState.state = 'PLAYING';
    if (avState.listener.onbufferingcomplete) setTimeout(() => avState.listener.onbufferingcomplete(), 300);
  },
  stop() {
    avState.state = 'IDLE';
  },
  close() {
    if (avState.id) ipcRenderer.invoke('avplay:close', avState.id);
    if (avState.video) avState.video.remove();
    Object.assign(avState, { id: null, video: null, ms: null, sb: null, queue: [], info: null, state: 'NONE' });
  },
  getState: () => avState.state,
  getCurrentStreamInfo() {
    const i = avState.info;
    if (!i) return [];
    return [{ index: 0, type: 'VIDEO', extra_info: JSON.stringify({ fourCC: i.encoding === 'H.265' ? 'HEVC' : 'H264', Width: String(i.width), Height: String(i.height), Bit_rate: '0' }) }];
  },
};

window.webapis = {
  network: { getIp: () => iface.address, getSubnetMask: () => iface.netmask },
  avplay,
};
window.tizen = {
  tvinputdevice: { registerKey() {}, unregisterKey() {} },
  application: { getCurrentApplication: () => ({ exit: () => window.close() }) },
  systeminfo: { getPropertyValue: (p, ok) => ok({ ipAddress: iface.address, subnetMask: iface.netmask }) },
};
