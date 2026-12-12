'use strict';
/**
 * Platform-independent camera finder.
 *
 * A platform object provides the primitives available on that OS:
 *   getInterfaces(): Promise<[{ name, address, netmask }]>          (required)
 *   transport: HTTP transport (see http.js)                          (required)
 *   wsDiscovery?(probes: string[], { timeout, onMessage(xml, ip) }) -> Promise<void>
 *   tcpCheck?(host, port, timeoutMs) -> Promise<boolean>
 *   connect?(host, port, { timeout }) -> Promise<socket>  (RTSP, see rtsp/client.js)
 *   getMac?(ip) -> Promise<string>
 */
const ws = require('./wsdiscovery');
const { OnvifClient, Requests, buildEnvelope, parseFault, hostOf } = require('./onvif');
const { parseXml, findDeep } = require('./xml');
const subnet = require('./subnet');
const vendors = require('./vendors');
const { probeRtsp, isRtspServer } = require('./rtsp/client');
const { selectVideoTrack } = require('./rtsp/pipeline');

const RTSP_PORTS = [554, 8554];
const ONVIF_HTTP_PORTS = [80, 8080, 8000, 8899];
const ONVIF_PATHS = ['/onvif/device_service'];

function createAbort() {
  let aborted = false;
  const listeners = [];
  return {
    get aborted() {
      return aborted;
    },
    abort() {
      aborted = true;
      listeners.splice(0).forEach((fn) => fn());
    },
    onAbort(fn) {
      if (aborted) fn();
      else listeners.push(fn);
    },
  };
}

async function runPool(items, limit, worker, signal) {
  let index = 0;
  const runners = [];
  const n = Math.max(1, Math.min(limit, items.length));
  for (let r = 0; r < n; r++) {
    runners.push(
      (async () => {
        while (index < items.length) {
          if (signal && signal.aborted) return;
          const i = index++;
          try {
            await worker(items[i], i);
          } catch (e) {
            /* individual host failures are expected during scans */
          }
        }
      })(),
    );
  }
  await Promise.all(runners);
}

function cameraId(ip) {
  return 'ip:' + ip;
}

function newCamera(ip) {
  return {
    id: cameraId(ip),
    type: 'ip',
    ip,
    name: '',
    manufacturer: '',
    model: '',
    hardware: '',
    location: '',
    mac: '',
    onvif: false,
    xaddr: '',
    endpoint: '',
    httpPort: null,
    rtspPort: null,
    openPorts: [],
    rtspServer: '',
    vendor: '',
    sources: [],
    lastSeen: Date.now(),
  };
}

function displayName(cam) {
  if (cam.name) return cam.name;
  const brand = cam.manufacturer || cam.vendor;
  const model = cam.model || cam.hardware;
  if (brand || model) return [brand, model].filter(Boolean).join(' ');
  return cam.onvif ? 'ONVIF camera' : 'RTSP camera';
}

/** Checks whether an HTTP endpoint is an ONVIF device service (no credentials needed). */
async function probeOnvifHttp(transport, url, timeout) {
  const body = buildEnvelope(Requests.getSystemDateAndTime());
  let res;
  try {
    res = await transport({
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
      body,
      timeout: timeout || 2500,
    });
  } catch (e) {
    return null;
  }
  const text = res && typeof res.body === 'string' ? res.body : '';
  if (res.status === 401 && /digest|basic/i.test(String(res.headers && res.headers['www-authenticate']))) {
    return { url, authRequired: true, server: String((res.headers && res.headers.server) || '') };
  }
  if (!/Envelope/i.test(text)) return null;
  try {
    const root = parseXml(text);
    if (findDeep(root, 'GetSystemDateAndTimeResponse') || findDeep(root, 'SystemDateAndTime')) {
      return { url, authRequired: false, server: String((res.headers && res.headers.server) || '') };
    }
    const fault = parseFault(root);
    if (fault) return { url, authRequired: fault.code === 'AUTH', server: String((res.headers && res.headers.server) || '') };
  } catch (e) {
    return null;
  }
  return null;
}

class CameraFinder {
  constructor(platform, options) {
    if (!platform || !platform.transport || !platform.getInterfaces) throw new Error('CameraFinder: platform.transport and platform.getInterfaces are required');
    this.platform = platform;
    this.options = Object.assign(
      {
        wsDiscoveryTimeout: 4000,
        tcpTimeout: 900,
        httpTimeout: 2000,
        concurrency: 48,
        scanSubnet: true,
        maxHostsPerInterface: 254,
        rtspPorts: RTSP_PORTS,
        httpPorts: ONVIF_HTTP_PORTS,
      },
      options || {},
    );
    this.cameras = new Map();
    this.current = null;
  }

  _merge(ip, patch, source, emit) {
    const existing = this.cameras.get(ip);
    const cam = existing || newCamera(ip);
    for (const k of Object.keys(patch)) {
      const v = patch[k];
      if (v === undefined || v === null || v === '') continue;
      if (k === 'openPorts') {
        for (const p of v) if (!cam.openPorts.includes(p)) cam.openPorts.push(p);
        cam.openPorts.sort((a, b) => a - b);
      } else if (k === 'onvif') cam.onvif = cam.onvif || !!v;
      else if (!cam[k] || k === 'xaddr' || k === 'lastSeen') cam[k] = v;
    }
    if (source && !cam.sources.includes(source)) cam.sources.push(source);
    if (!cam.vendor) {
      const v = vendors.guessVendor(cam.manufacturer, cam.name, cam.hardware, cam.model, cam.rtspServer);
      if (v) cam.vendor = v.name;
    }
    cam.displayName = displayName(cam);
    this.cameras.set(ip, cam);
    if (emit) emit(Object.assign({}, cam), !!existing);
    return cam;
  }

  /** Returns discovered cameras sorted by IP. */
  list() {
    return Array.from(this.cameras.values()).sort((a, b) => subnet.compareIp(a.ip, b.ip));
  }

  addManual({ ip, httpPort, rtspPort, rtspUrl, name, xaddr }) {
    let host = ip;
    if (!host && rtspUrl) {
      const p = vendors.parseUrl(rtspUrl);
      host = p && p.host;
    }
    if (!host) throw new Error('Enter an IP address or RTSP URL');
    const patch = {
      name: name || '',
      httpPort: httpPort ? parseInt(httpPort, 10) : null,
      rtspPort: rtspPort ? parseInt(rtspPort, 10) : rtspUrl ? (vendors.parseUrl(rtspUrl) || {}).port : null,
      manualRtspUrl: rtspUrl || '',
      xaddr: xaddr || (httpPort ? `http://${host}:${httpPort}/onvif/device_service` : ''),
      onvif: !!(xaddr || httpPort),
    };
    return Object.assign({}, this._merge(host, patch, 'manual'));
  }

  /**
   * Discover IP cameras. Resolves when every discovery method finished.
   * opts: { onCamera(cam, isUpdate), onProgress({ phase, done, total, message }), signal }
   */
  async discover(opts) {
    const o = opts || {};
    const signal = o.signal || createAbort();
    const emit = o.onCamera || (() => {});
    const progress = o.onProgress || (() => {});
    const p = this.platform;
    const tasks = [];

    let interfaces = [];
    try {
      interfaces = (await p.getInterfaces()).filter((i) => i && subnet.isUsableInterface(i.address));
    } catch (e) {
      interfaces = [];
    }
    progress({ phase: 'interfaces', interfaces, message: interfaces.length ? `Scanning ${interfaces.map((i) => i.address).join(', ')}` : 'No network interface found' });

    if (p.wsDiscovery) {
      tasks.push(
        p
          .wsDiscovery([ws.buildProbe('nvt'), ws.buildProbe('device')], {
            timeout: this.options.wsDiscoveryTimeout,
            interfaces,
            signal,
            onMessage: (xml, remote) => {
              for (const m of ws.parseProbeMatches(xml, remote)) {
                if (!m.xaddr && !remote) continue;
                const h = hostOf(m.xaddr);
                const ip = subnet.isIPv4(remote) ? remote : h.host;
                if (!ip) continue;
                this._merge(
                  ip,
                  {
                    onvif: true,
                    xaddr: m.xaddr,
                    endpoint: m.endpoint,
                    httpPort: h.port || 80,
                    name: m.name,
                    hardware: m.hardware,
                    location: m.location,
                    manufacturer: m.manufacturer,
                    scopes: m.scopes.raw,
                    openPorts: [h.port || 80],
                    lastSeen: Date.now(),
                  },
                  'ws-discovery',
                  emit,
                );
              }
            },
          })
          .then(() => progress({ phase: 'ws-discovery-done', message: 'ONVIF WS-Discovery finished' }))
          .catch((e) => progress({ phase: 'ws-discovery-error', message: `WS-Discovery unavailable: ${e.message}` })),
      );
    }

    if (this.options.scanSubnet && interfaces.length) {
      const hostSet = new Set();
      for (const itf of interfaces) {
        const hosts = subnet.sortByDistance(subnet.hostsForInterface(itf.address, itf.netmask), itf.address).slice(0, this.options.maxHostsPerInterface);
        hosts.forEach((h) => hostSet.add(h));
      }
      const hosts = Array.from(hostSet);
      let done = 0;
      const total = hosts.length;
      progress({ phase: 'scan', done, total, message: `Scanning ${total} hosts` });
      tasks.push(
        runPool(
          hosts,
          this.options.concurrency,
          async (host) => {
            try {
              await this._scanHost(host, emit, signal);
            } finally {
              done++;
              if (done % 8 === 0 || done === total) progress({ phase: 'scan', done, total, message: `Scanned ${done}/${total} hosts` });
            }
          },
          signal,
        ),
      );
    }

    await Promise.all(tasks);

    if (p.getMac) {
      for (const cam of this.cameras.values()) {
        if (cam.mac) continue;
        try {
          const mac = await p.getMac(cam.ip);
          if (mac) this._merge(cam.ip, { mac }, null, emit);
        } catch (e) {
          /* MAC lookup is best effort */
        }
      }
    }
    progress({ phase: 'done', message: `Found ${this.cameras.size} IP camera(s)` });
    return this.list();
  }

  async _scanHost(host, emit, signal) {
    const p = this.platform;
    const opt = this.options;
    if (signal.aborted) return;
    if (p.tcpCheck) {
      const ports = opt.rtspPorts.concat(opt.httpPorts);
      const open = [];
      await Promise.all(
        ports.map(async (port) => {
          if (await p.tcpCheck(host, port, opt.tcpTimeout)) open.push(port);
        }),
      );
      if (!open.length || signal.aborted) return;
      let rtspInfo = null;
      for (const port of opt.rtspPorts) {
        if (!open.includes(port)) continue;
        if (p.connect) {
          const r = await isRtspServer({ host, port, connect: p.connect, timeout: 2500 });
          if (r.ok) {
            rtspInfo = { port, server: r.server, tls: !!r.tls };
            break;
          }
        } else {
          rtspInfo = { port, server: '' };
          break;
        }
      }
      let onvifInfo = null;
      for (const port of opt.httpPorts) {
        if (!open.includes(port)) continue;
        const url = `http://${host}${port === 80 ? '' : ':' + port}${ONVIF_PATHS[0]}`;
        const r = await probeOnvifHttp(p.transport, url, opt.httpTimeout);
        if (r) {
          onvifInfo = { port, url, server: r.server };
          break;
        }
      }
      if (!rtspInfo && !onvifInfo) return;
      this._merge(
        host,
        {
          openPorts: open,
          rtspPort: rtspInfo ? rtspInfo.port : null,
          rtspServer: rtspInfo ? rtspInfo.server : '',
          rtspTls: rtspInfo && rtspInfo.tls ? true : undefined,
          onvif: !!onvifInfo,
          xaddr: onvifInfo && !(this.cameras.get(host) || {}).xaddr ? onvifInfo.url : undefined,
          httpPort: onvifInfo ? onvifInfo.port : null,
          lastSeen: Date.now(),
        },
        'port-scan',
        emit,
      );
      return;
    }
    // Browser-only platforms (no raw sockets): probe ONVIF over HTTP.
    for (const port of opt.httpPorts) {
      if (signal.aborted) return;
      const url = `http://${host}${port === 80 ? '' : ':' + port}${ONVIF_PATHS[0]}`;
      const r = await probeOnvifHttp(p.transport, url, opt.httpTimeout);
      if (r) {
        this._merge(host, { onvif: true, xaddr: url, httpPort: port, openPorts: [port], lastSeen: Date.now() }, 'http-scan', emit);
        return;
      }
    }
  }

  /**
   * Gather the details of an IP camera.
   * creds: { username, password }
   * Returns { camera, authRequired, authError, deviceInfo, network, streams, ... }
   */
  async getDetails(camera, creds) {
    const p = this.platform;
    const c = creds || {};
    const cam = Object.assign({}, this.cameras.get(camera.ip) || camera);
    const details = {
      camera: cam,
      username: c.username || '',
      password: c.password || '',
      authRequired: false,
      authError: '',
      onvif: null,
      deviceInfo: { manufacturer: cam.manufacturer || '', model: cam.model || '', firmwareVersion: '', serialNumber: '', hardwareId: cam.hardware || '' },
      hostname: '',
      mac: cam.mac || '',
      network: null,
      onvifUrl: cam.xaddr || '',
      httpPort: cam.httpPort || null,
      rtspPort: cam.rtspPort || null,
      time: null,
      streams: [],
      errors: [],
    };

    // 1. ONVIF
    let xaddr = cam.xaddr;
    if (!xaddr) {
      for (const port of cam.httpPort ? [cam.httpPort] : this.options.httpPorts) {
        const url = `http://${cam.ip}${port === 80 ? '' : ':' + port}/onvif/device_service`;
        if (await probeOnvifHttp(p.transport, url, this.options.httpTimeout)) {
          xaddr = url;
          break;
        }
      }
    }
    if (xaddr) {
      details.onvifUrl = xaddr;
      const client = new OnvifClient({ xaddr, username: c.username, password: c.password, transport: p.transport });
      try {
        const info = await client.inspect();
        details.onvif = info;
        details.deviceInfo = Object.assign(details.deviceInfo, info.deviceInfo);
        details.hostname = info.hostname;
        if (info.network) {
          details.network = info.network;
          // the camera's own report is authoritative (ARP may show a gateway / host MAC)
          details.mac = info.network.mac || details.mac;
        }
        details.time = info.time;
        details.rtspPort = info.rtspPort || details.rtspPort;
        details.httpPort = info.httpPort || details.httpPort || hostOf(xaddr).port || 80;
        details.errors.push(...info.errors);
        info.profiles.forEach((pr, i) => {
          if (!pr.streamUri) return;
          details.streams.push({
            id: 'onvif:' + pr.token,
            name: pr.name || `Profile ${i + 1}`,
            token: pr.token,
            url: cam.rtspTls ? vendors.toRtsps(vendors.stripCredentials(pr.streamUri)) : vendors.stripCredentials(pr.streamUri),
            snapshotUrl: pr.snapshotUri || '',
            encoding: pr.video ? pr.video.encoding : '',
            width: pr.video ? pr.video.width : null,
            height: pr.video ? pr.video.height : null,
            fps: pr.video ? pr.video.fps : null,
            bitrate: pr.video ? pr.video.bitrate : null,
            audio: pr.audio ? pr.audio.encoding : '',
            ptz: pr.ptz,
            source: 'onvif',
            verified: true,
          });
        });
        cam.onvif = true;
        cam.xaddr = xaddr;
        cam.name = cam.name || (info.scopes && info.scopes.name) || '';
        cam.location = cam.location || (info.scopes && info.scopes.location) || '';
        cam.manufacturer = cam.manufacturer || info.deviceInfo.manufacturer;
        cam.model = cam.model || info.deviceInfo.model;
        cam.mac = details.mac || cam.mac;
        if (!cam.rtspPort && details.streams[0]) cam.rtspPort = vendors.parseUrl(details.streams[0].url).port;
      } catch (e) {
        if (e.code === 'AUTH') {
          details.authRequired = true;
          details.authError = c.username ? 'ONVIF rejected the username / password' : 'This camera requires a username and password';
        } else {
          details.errors.push(`ONVIF: ${e.message}`);
        }
      }
    }

    // 2. Manual RTSP URL always offered first
    if (cam.manualRtspUrl) {
      details.streams.unshift({ id: 'manual', name: 'Manual RTSP URL', url: vendors.stripCredentials(cam.manualRtspUrl), source: 'manual', verified: false });
      const mp = vendors.parseUrl(cam.manualRtspUrl);
      if (mp && mp.username && !details.username) {
        details.username = mp.username;
        details.password = mp.password;
      }
    }

    // 3. RTSP path discovery when ONVIF didn't give stream URIs
    const rtspPort = details.rtspPort || cam.rtspPort || 554;
    if (!details.streams.some((s) => s.source === 'onvif') && !details.authRequired) {
      const vendor = vendors.guessVendor(cam.manufacturer, cam.model, cam.name, cam.hardware, cam.rtspServer, details.deviceInfo.manufacturer);
      const candidates = vendors.rtspPathCandidates(vendor);
      if (p.connect) {
        for (const path of candidates) {
          const url = vendors.buildUrl('rtsp', cam.ip, rtspPort, path);
          const r = await probeRtsp({ url, username: details.username, password: details.password, connect: p.connect, timeout: 3000 });
          if (r.ok) {
            const track = selectVideoTrack(r.sdp);
            if (r.tls) cam.rtspTls = true;
            details.streams.push({
              id: 'rtsp:' + path,
              name: `RTSP ${path}`,
              url: r.tls ? vendors.toRtsps(url) : url,
              encoding: track ? (track.encoding === 'H264' ? 'H.264' : track.encoding === 'H265' ? 'H.265' : track.encoding) : '',
              width: track && track.dimensions ? track.dimensions.width : null,
              height: track && track.dimensions ? track.dimensions.height : null,
              fps: track && track.framerate ? track.framerate : null,
              source: 'probe',
              verified: true,
            });
            if (r.server) cam.rtspServer = cam.rtspServer || r.server;
            break;
          }
          if (r.requiresAuth) {
            details.authRequired = true;
            details.authError = details.username ? 'RTSP rejected the username / password' : 'This camera requires a username and password';
            break;
          }
          if (r.code === 'NETWORK' || r.code === 'TIMEOUT') {
            details.errors.push(`RTSP ${rtspPort}: ${r.error}`);
            break;
          }
        }
      } else {
        // No raw sockets (e.g. Tizen): offer vendor candidates; the native player verifies them.
        candidates.slice(0, vendor ? vendor.rtsp.length + 3 : 6).forEach((path) => {
          details.streams.push({ id: 'guess:' + path, name: `RTSP ${path}`, url: vendors.buildUrl('rtsp', cam.ip, rtspPort, path), source: 'guess', verified: false });
        });
      }
    }
    details.rtspPort = rtspPort;
    if (!details.streams.length && !details.authRequired) {
      details.errors.push('No stream URL found. Enter the RTSP URL manually in Camera Options.');
    }
    this.cameras.set(cam.ip, Object.assign(this.cameras.get(cam.ip) || {}, cam, { displayName: displayName(cam) }));
    details.camera = Object.assign({}, cam, { displayName: displayName(cam) });
    return details;
  }
}

module.exports = { CameraFinder, createAbort, runPool, probeOnvifHttp, displayName, RTSP_PORTS, ONVIF_HTTP_PORTS };
