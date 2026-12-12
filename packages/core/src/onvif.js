'use strict';
/**
 * ONVIF (Profile S) client: device information, media profiles, stream / snapshot
 * URIs and network settings. Works on any platform through an injected transport.
 */
const { parseXml, escapeXml, child, children, textOf, findDeep, findAllDeep, deepText } = require('./xml');
const { sha1Bytes, base64Encode, randomBytes, utf8Encode, concatBytes } = require('./hash');
const { createHttpClient } = require('./http');

const NS = {
  soap: 'http://www.w3.org/2003/05/soap-envelope',
  tds: 'http://www.onvif.org/ver10/device/wsdl',
  trt: 'http://www.onvif.org/ver10/media/wsdl',
  tt: 'http://www.onvif.org/ver10/schema',
  wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  pwDigest: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest',
  b64: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary',
};

class OnvifError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'OnvifError';
    this.code = code || 'ONVIF';
    this.status = status;
  }
}

function isoNoMillis(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function wsSecurityHeader(username, password, now) {
  const nonce = randomBytes(16);
  const created = isoNoMillis(now || new Date());
  const digest = base64Encode(sha1Bytes(concatBytes([nonce, utf8Encode(created), utf8Encode(password || '')])));
  return (
    `<wsse:Security s:mustUnderstand="1" xmlns:wsse="${NS.wsse}" xmlns:wsu="${NS.wsu}">` +
    '<wsse:UsernameToken>' +
    `<wsse:Username>${escapeXml(username)}</wsse:Username>` +
    `<wsse:Password Type="${NS.pwDigest}">${digest}</wsse:Password>` +
    `<wsse:Nonce EncodingType="${NS.b64}">${base64Encode(nonce)}</wsse:Nonce>` +
    `<wsu:Created>${created}</wsu:Created>` +
    '</wsse:UsernameToken></wsse:Security>'
  );
}

function buildEnvelope(bodyXml, opts) {
  const o = opts || {};
  const header = o.username ? `<s:Header>${wsSecurityHeader(o.username, o.password, o.now)}</s:Header>` : '';
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<s:Envelope xmlns:s="${NS.soap}" xmlns:tds="${NS.tds}" xmlns:trt="${NS.trt}" xmlns:tt="${NS.tt}">` +
    header +
    `<s:Body>${bodyXml}</s:Body></s:Envelope>`
  );
}

const Requests = {
  getSystemDateAndTime: () => '<tds:GetSystemDateAndTime/>',
  getDeviceInformation: () => '<tds:GetDeviceInformation/>',
  getCapabilities: () => '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>',
  getServices: () => '<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>',
  getHostname: () => '<tds:GetHostname/>',
  getNetworkInterfaces: () => '<tds:GetNetworkInterfaces/>',
  getNetworkProtocols: () => '<tds:GetNetworkProtocols/>',
  getScopes: () => '<tds:GetScopes/>',
  getProfiles: () => '<trt:GetProfiles/>',
  getStreamUri: (token, protocol) =>
    '<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream>' +
    `<tt:Transport><tt:Protocol>${escapeXml(protocol || 'RTSP')}</tt:Protocol></tt:Transport></trt:StreamSetup>` +
    `<trt:ProfileToken>${escapeXml(token)}</trt:ProfileToken></trt:GetStreamUri>`,
  getSnapshotUri: (token) => `<trt:GetSnapshotUri><trt:ProfileToken>${escapeXml(token)}</trt:ProfileToken></trt:GetSnapshotUri>`,
};

/* ------------------------------ parsers ------------------------------ */

function parseFault(root) {
  const fault = findDeep(root, 'Fault');
  if (!fault) return null;
  const subcodes = findAllDeep(fault, 'Value').map((v) => v.text);
  const reason = deepText(fault, 'Text') || deepText(fault, 'faultstring') || 'SOAP fault';
  const notAuth = subcodes.some((s) => /NotAuthorized|FailedAuthentication|Sender.*Auth/i.test(s)) || /not ?authori[sz]ed|authenticat/i.test(reason);
  return { reason, subcodes, code: notAuth ? 'AUTH' : 'FAULT' };
}

function parseDateTime(root) {
  const utc = findDeep(root, 'UTCDateTime');
  const local = findDeep(root, 'LocalDateTime');
  const toDate = (el) => {
    if (!el) return null;
    const d = child(el, 'Date');
    const t = child(el, 'Time');
    if (!d || !t) return null;
    const n = (e, k) => parseInt(textOf(e, k), 10) || 0;
    return { year: n(d, 'Year'), month: n(d, 'Month'), day: n(d, 'Day'), hour: n(t, 'Hour'), minute: n(t, 'Minute'), second: n(t, 'Second') };
  };
  const u = toDate(utc);
  const utcMs = u ? Date.UTC(u.year, u.month - 1, u.day, u.hour, u.minute, u.second) : null;
  return {
    utc: utcMs ? new Date(utcMs).toISOString() : '',
    utcMs,
    local: toDate(local),
    timeZone: deepText(root, 'TZ'),
    dateTimeType: deepText(root, 'DateTimeType'),
    daylightSavings: deepText(root, 'DaylightSavings') === 'true',
  };
}

function parseDeviceInformation(root) {
  const r = findDeep(root, 'GetDeviceInformationResponse') || root;
  return {
    manufacturer: textOf(r, 'Manufacturer'),
    model: textOf(r, 'Model'),
    firmwareVersion: textOf(r, 'FirmwareVersion'),
    serialNumber: textOf(r, 'SerialNumber'),
    hardwareId: textOf(r, 'HardwareId'),
  };
}

function parseCapabilities(root) {
  const caps = findDeep(root, 'Capabilities');
  const x = (name) => {
    const sec = caps && child(caps, name);
    return sec ? textOf(sec, 'XAddr') : '';
  };
  const media = caps && child(caps, 'Media');
  const streaming = media && child(media, 'StreamingCapabilities');
  return {
    device: x('Device'),
    media: x('Media'),
    ptz: x('PTZ'),
    events: x('Events'),
    imaging: x('Imaging'),
    analytics: x('Analytics'),
    rtpTcp: streaming ? textOf(streaming, 'RTP_TCP') === 'true' : undefined,
    rtpRtspTcp: streaming ? textOf(streaming, 'RTP_RTSP_TCP') === 'true' : undefined,
    rtpMulticast: streaming ? textOf(streaming, 'RTPMulticast') === 'true' : undefined,
  };
}

function parseServices(root) {
  const out = {};
  for (const s of findAllDeep(root, 'Service')) {
    const ns = textOf(s, 'Namespace');
    const xaddr = textOf(s, 'XAddr');
    if (ns && xaddr) out[ns] = xaddr;
  }
  return out;
}

function parseNetworkInterfaces(root) {
  return findAllDeep(root, 'NetworkInterfaces').map((ni) => {
    const info = child(ni, 'Info');
    const ipv4 = child(ni, 'IPv4');
    const cfg = ipv4 && child(ipv4, 'Config');
    const manual = cfg ? children(cfg, 'Manual')[0] : null;
    const fromDhcp = cfg ? child(cfg, 'FromDHCP') : null;
    const addrEl = manual || fromDhcp;
    return {
      token: ni.attrs.token || '',
      enabled: textOf(ni, 'Enabled') !== 'false',
      name: info ? textOf(info, 'Name') : '',
      mac: info ? textOf(info, 'HwAddress').toUpperCase() : '',
      mtu: info ? parseInt(textOf(info, 'MTU'), 10) || null : null,
      ipv4: addrEl ? textOf(addrEl, 'Address') : '',
      prefixLength: addrEl ? parseInt(textOf(addrEl, 'PrefixLength'), 10) || null : null,
      dhcp: cfg ? textOf(cfg, 'DHCP') === 'true' : false,
    };
  });
}

function parseNetworkProtocols(root) {
  return findAllDeep(root, 'NetworkProtocols').map((p) => ({
    name: textOf(p, 'Name'),
    enabled: textOf(p, 'Enabled') === 'true',
    ports: children(p, 'Port').map((e) => parseInt(e.text, 10)).filter((n) => !isNaN(n)),
  }));
}

function parseScopes(list) {
  const scopes = (list || []).filter(Boolean);
  const out = { raw: scopes, name: '', hardware: '', location: '', manufacturer: '', profiles: [], types: [] };
  for (const s of scopes) {
    const m = /^onvif:\/\/www\.onvif\.org\/([^/]+)\/(.+)$/i.exec(s);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2];
    try {
      val = decodeURIComponent(val.replace(/\+/g, ' '));
    } catch (e) {
      /* keep raw */
    }
    if (key === 'name') out.name = out.name || val;
    else if (key === 'hardware') out.hardware = out.hardware || val;
    else if (key === 'location') out.location = out.location ? out.location + ', ' + val.replace(/^[^/]+\//, '') : val.replace(/^[^/]+\//, '');
    else if (key === 'mfr' || key === 'manufacturer') out.manufacturer = out.manufacturer || val;
    else if (key === 'profile') out.profiles.push(val);
    else if (key === 'type') out.types.push(val);
  }
  return out;
}

function parseProfiles(root) {
  return findAllDeep(root, 'Profiles').map((p) => {
    const vec = child(p, 'VideoEncoderConfiguration');
    const vsc = child(p, 'VideoSourceConfiguration');
    const aec = child(p, 'AudioEncoderConfiguration');
    const res = vec && child(vec, 'Resolution');
    const rate = vec && child(vec, 'RateControl');
    const h264 = vec && child(vec, 'H264');
    const bounds = vsc && child(vsc, 'Bounds');
    const encoding = vec ? textOf(vec, 'Encoding') : '';
    return {
      token: p.attrs.token || '',
      name: textOf(p, 'Name') || p.attrs.token || '',
      fixed: p.attrs.fixed === 'true',
      video: vec
        ? {
            encoding: encoding === 'H264' ? 'H.264' : encoding === 'H265' ? 'H.265' : encoding,
            width: res ? parseInt(textOf(res, 'Width'), 10) || null : null,
            height: res ? parseInt(textOf(res, 'Height'), 10) || null : null,
            quality: parseFloat(textOf(vec, 'Quality')) || null,
            fps: rate ? parseInt(textOf(rate, 'FrameRateLimit'), 10) || null : null,
            bitrate: rate ? parseInt(textOf(rate, 'BitrateLimit'), 10) || null : null,
            govLength: h264 ? parseInt(textOf(h264, 'GovLength'), 10) || null : null,
            profile: h264 ? textOf(h264, 'H264Profile') : '',
          }
        : null,
      source: bounds
        ? {
            token: textOf(vsc, 'SourceToken'),
            width: parseInt(bounds.attrs.width, 10) || null,
            height: parseInt(bounds.attrs.height, 10) || null,
          }
        : null,
      audio: aec
        ? {
            encoding: textOf(aec, 'Encoding'),
            bitrate: parseInt(textOf(aec, 'Bitrate'), 10) || null,
            sampleRate: parseInt(textOf(aec, 'SampleRate'), 10) || null,
          }
        : null,
      ptz: !!child(p, 'PTZConfiguration'),
    };
  });
}

function parseMediaUri(root) {
  const mu = findDeep(root, 'MediaUri');
  return mu ? textOf(mu, 'Uri') : deepText(root, 'Uri');
}

/** Replace unusable hosts (0.0.0.0, loopback, empty) in device-reported URLs with the real host. */
function fixHost(url, realHost) {
  if (!url || !realHost) return url;
  const m = /^([a-z]+:\/\/)(?:([^@/]*)@)?([^/:]+|\[[^\]]+\])(:\d+)?(.*)$/i.exec(url);
  if (!m) return url;
  const host = m[3];
  if (host === '0.0.0.0' || /^127\./.test(host) || host === 'localhost' || host === '' || host === '[::]') {
    return m[1] + (m[2] ? m[2] + '@' : '') + realHost + (m[4] || '') + m[5];
  }
  return url;
}

function hostOf(url) {
  const m = /^[a-z]+:\/\/(?:[^@/]*@)?([^/:]+|\[[^\]]+\])(?::(\d+))?/i.exec(url || '');
  return m ? { host: m[1], port: m[2] ? parseInt(m[2], 10) : null } : { host: '', port: null };
}

/* ------------------------------ client ------------------------------ */

class OnvifClient {
  constructor({ xaddr, username, password, transport, timeout }) {
    if (!transport) throw new Error('OnvifClient requires a transport');
    this.xaddr = xaddr;
    this.username = username || '';
    this.password = password || '';
    this.timeout = timeout || 6000;
    this.http = createHttpClient(transport);
    this.timeOffsetMs = 0;
    this.host = hostOf(xaddr).host;
  }

  async call(url, body, options) {
    const o = options || {};
    const useAuth = o.auth !== false && !!this.username;
    const envelope = buildEnvelope(body, {
      username: useAuth ? this.username : '',
      password: this.password,
      now: new Date(Date.now() + this.timeOffsetMs),
    });
    let res;
    try {
      res = await this.http.request(
        {
          url: fixHost(url, this.host),
          method: 'POST',
          headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
          body: envelope,
          timeout: this.timeout,
        },
        useAuth ? { username: this.username, password: this.password } : null,
      );
    } catch (e) {
      throw new OnvifError(`ONVIF request failed: ${e.message}`, e.code === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK');
    }
    let root = null;
    try {
      root = res.body ? parseXml(res.body) : null;
    } catch (e) {
      root = null;
    }
    const fault = root ? parseFault(root) : null;
    if (res.status === 401 || res.status === 403 || (fault && fault.code === 'AUTH')) {
      throw new OnvifError(fault ? fault.reason : 'Authentication required', 'AUTH', res.status);
    }
    if (fault) throw new OnvifError(fault.reason, 'FAULT', res.status);
    if (res.status < 200 || res.status >= 300 || !root) {
      throw new OnvifError(`HTTP ${res.status}`, 'HTTP', res.status);
    }
    return root;
  }

  async getSystemDateAndTime() {
    const root = await this.call(this.xaddr, Requests.getSystemDateAndTime(), { auth: false });
    const dt = parseDateTime(root);
    if (dt.utcMs) this.timeOffsetMs = dt.utcMs - Date.now();
    return dt;
  }
  async getDeviceInformation() {
    return parseDeviceInformation(await this.call(this.xaddr, Requests.getDeviceInformation()));
  }
  async getCapabilities() {
    return parseCapabilities(await this.call(this.xaddr, Requests.getCapabilities()));
  }
  async getServices() {
    return parseServices(await this.call(this.xaddr, Requests.getServices()));
  }
  async getHostname() {
    return deepText(await this.call(this.xaddr, Requests.getHostname()), 'Name');
  }
  async getNetworkInterfaces() {
    return parseNetworkInterfaces(await this.call(this.xaddr, Requests.getNetworkInterfaces()));
  }
  async getNetworkProtocols() {
    return parseNetworkProtocols(await this.call(this.xaddr, Requests.getNetworkProtocols()));
  }
  async getScopes() {
    const root = await this.call(this.xaddr, Requests.getScopes());
    return parseScopes(findAllDeep(root, 'ScopeItem').map((e) => e.text));
  }
  async getProfiles(mediaXaddr) {
    return parseProfiles(await this.call(mediaXaddr || this.xaddr, Requests.getProfiles()));
  }
  async getStreamUri(token, mediaXaddr) {
    return fixHost(parseMediaUri(await this.call(mediaXaddr || this.xaddr, Requests.getStreamUri(token, 'RTSP'))), this.host);
  }
  async getSnapshotUri(token, mediaXaddr) {
    return fixHost(parseMediaUri(await this.call(mediaXaddr || this.xaddr, Requests.getSnapshotUri(token))), this.host);
  }

  /**
   * Collect everything the app shows in the "details" grid.
   * Throws OnvifError('AUTH') when credentials are missing / wrong.
   */
  async inspect() {
    const errors = [];
    const soft = async (label, fn, fallback) => {
      try {
        return await fn();
      } catch (e) {
        if (e.code === 'AUTH' && label === 'device information') throw e;
        errors.push(`${label}: ${e.message}`);
        return fallback;
      }
    };
    let time = null;
    try {
      time = await this.getSystemDateAndTime();
    } catch (e) {
      if (e.code === 'NETWORK' || e.code === 'TIMEOUT') throw e;
      errors.push(`date/time: ${e.message}`);
    }
    const deviceInfo = await soft('device information', () => this.getDeviceInformation(), {});
    const capabilities = await soft('capabilities', () => this.getCapabilities(), {});
    let mediaXaddr = capabilities.media;
    if (!mediaXaddr) {
      const services = await soft('services', () => this.getServices(), {});
      mediaXaddr = services[NS.trt] || this.xaddr;
    }
    mediaXaddr = fixHost(mediaXaddr, this.host);
    const [hostname, interfaces, protocols, scopes] = [
      await soft('hostname', () => this.getHostname(), ''),
      await soft('network interfaces', () => this.getNetworkInterfaces(), []),
      await soft('network protocols', () => this.getNetworkProtocols(), []),
      await soft('scopes', () => this.getScopes(), parseScopes([])),
    ];
    const profiles = await soft('profiles', () => this.getProfiles(mediaXaddr), []);
    for (const p of profiles) {
      p.streamUri = await soft(`stream uri (${p.token})`, () => this.getStreamUri(p.token, mediaXaddr), '');
      p.snapshotUri = await soft(`snapshot uri (${p.token})`, () => this.getSnapshotUri(p.token, mediaXaddr), '');
    }
    const primaryIf = interfaces.find((i) => i.enabled && i.mac) || interfaces[0] || null;
    const rtsp = protocols.find((p) => /rtsp/i.test(p.name));
    const http = protocols.find((p) => /^http$/i.test(p.name));
    return {
      onvif: true,
      xaddr: this.xaddr,
      mediaXaddr,
      ptzXaddr: capabilities.ptz || '',
      deviceInfo,
      hostname,
      scopes,
      network: primaryIf,
      interfaces,
      protocols,
      rtspPort: rtsp && rtsp.ports.length ? rtsp.ports[0] : null,
      httpPort: http && http.ports.length ? http.ports[0] : null,
      time,
      capabilities,
      profiles,
      errors,
    };
  }
}

module.exports = {
  NS,
  OnvifClient,
  OnvifError,
  Requests,
  buildEnvelope,
  wsSecurityHeader,
  parseFault,
  parseDateTime,
  parseDeviceInformation,
  parseCapabilities,
  parseServices,
  parseNetworkInterfaces,
  parseNetworkProtocols,
  parseProfiles,
  parseScopes,
  parseMediaUri,
  fixHost,
  hostOf,
};
