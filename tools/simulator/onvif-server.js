'use strict';
/**
 * ONVIF device + media service emulation (Profile S subset) with WS-Security
 * UsernameToken (PasswordDigest) and HTTP Digest authentication.
 */
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const ENV_OPEN =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" ' +
  'xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" ' +
  'xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:ter="http://www.onvif.org/ver10/error"><SOAP-ENV:Body>';
const ENV_CLOSE = '</SOAP-ENV:Body></SOAP-ENV:Envelope>';

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function fault(sub, reason) {
  return (
    ENV_OPEN +
    '<SOAP-ENV:Fault><SOAP-ENV:Code><SOAP-ENV:Value>SOAP-ENV:Sender</SOAP-ENV:Value>' +
    `<SOAP-ENV:Subcode><SOAP-ENV:Value>${sub}</SOAP-ENV:Value></SOAP-ENV:Subcode></SOAP-ENV:Code>` +
    `<SOAP-ENV:Reason><SOAP-ENV:Text xml:lang="en">${reason}</SOAP-ENV:Text></SOAP-ENV:Reason></SOAP-ENV:Fault>` +
    ENV_CLOSE
  );
}

class OnvifServer {
  /**
   * cfg: { port, host, publicHost, rtspPort, auth: {username, password, realm}|null,
   *        device: {manufacturer, model, firmware, serial, hardwareId, mac, name, location},
   *        profiles: [{token, name, path, encoding, width, height, fps, bitrate}], snapshotFile }
   */
  constructor(cfg) {
    this.cfg = cfg;
    this.server = null;
    this.nonce = crypto.randomBytes(12).toString('hex');
    this.requests = [];
  }

  get xaddr() {
    return `http://${this.cfg.publicHost}:${this.port}/onvif/device_service`;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res));
      this.server.once('error', reject);
      this.server.listen(this.cfg.port != null ? this.cfg.port : 8080, this.cfg.host || '0.0.0.0', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  _httpAuthOk(req) {
    const a = this.cfg.auth;
    if (!a) return true;
    const h = req.headers.authorization || '';
    if (/^Basic /i.test(h)) {
      const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
      return u === a.username && p === a.password;
    }
    if (!/^Digest /i.test(h)) return false;
    const p = {};
    h.slice(7).replace(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g, (m, k, v1, v2) => {
      p[k.toLowerCase()] = v1 !== undefined ? v1 : v2;
    });
    if (p.username !== a.username || p.nonce !== this.nonce) return false;
    const ha1 = md5(`${a.username}:${a.realm}:${a.password}`);
    const ha2 = md5(`${req.method}:${p.uri}`);
    const exp = p.qop ? md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
    return exp === p.response;
  }

  _wsseState(body) {
    const a = this.cfg.auth;
    const user = /<(?:\w+:)?Username>([^<]*)</.exec(body);
    if (!user) return 'absent';
    if (!a) return 'ok';
    const pw = /<(?:\w+:)?Password[^>]*>([^<]*)</.exec(body);
    const nonce = /<(?:\w+:)?Nonce[^>]*>([^<]*)</.exec(body);
    const created = /<(?:\w+:)?Created[^>]*>([^<]*)</.exec(body);
    if (!pw || !nonce || !created || user[1] !== a.username) return 'bad';
    const digest = crypto
      .createHash('sha1')
      .update(Buffer.concat([Buffer.from(nonce[1], 'base64'), Buffer.from(created[1]), Buffer.from(a.password)]))
      .digest('base64');
    return digest === pw[1] ? 'ok' : 'bad';
  }

  _handle(req, res) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url.split('?')[0];
      if (req.method === 'GET' && (url === '/snapshot.jpg' || url === '/onvif/snapshot')) {
        if (!this._httpAuthOk(req)) return this._challenge(res);
        const img = fs.readFileSync(this.cfg.snapshotFile);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img.length, 'Access-Control-Allow-Origin': '*' });
        res.end(img);
        return;
      }
      if (req.method === 'GET' && url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body><h1>${this.cfg.device.name}</h1><p>ONVIF: ${this.xaddr}</p></body></html>`);
        return;
      }
      if (req.method !== 'POST' || !/^\/onvif\//.test(url)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const op = (/<(?:[\w-]+:)?Body[^>]*>\s*<(?:[\w-]+:)?(\w+)/.exec(body) || [])[1] || '';
      this.requests.push(op);
      if (op !== 'GetSystemDateAndTime') {
        const ws = this._wsseState(body);
        if (ws === 'bad') return this._send(res, 400, fault('ter:NotAuthorized', 'Sender not Authorized'));
        if (ws === 'absent' && !this._httpAuthOk(req)) return this._challenge(res);
      }
      const xml = this._operation(op, body);
      if (!xml) return this._send(res, 400, fault('ter:ActionNotSupported', `Unsupported action ${op}`));
      this._send(res, 200, ENV_OPEN + xml + ENV_CLOSE);
    });
  }

  _challenge(res) {
    res.writeHead(401, {
      'WWW-Authenticate': `Digest realm="${this.cfg.auth.realm}", nonce="${this.nonce}", qop="auth", algorithm=MD5`,
      'Content-Type': 'text/plain',
    });
    res.end('Unauthorized');
  }

  _send(res, status, xml) {
    res.writeHead(status, { 'Content-Type': 'application/soap+xml; charset=utf-8', Server: 'CameraFinder-Simulator/1.0', 'Access-Control-Allow-Origin': '*' });
    res.end(xml);
  }

  _operation(op, body) {
    const c = this.cfg;
    const d = c.device;
    const host = c.publicHost;
    const xaddr = this.xaddr;
    const media = `http://${host}:${this.port}/onvif/media_service`;
    const token = (/<(?:\w+:)?ProfileToken>([^<]*)</.exec(body) || [])[1];
    const profile = c.profiles.find((p) => p.token === token);
    const now = new Date();
    switch (op) {
      case 'GetSystemDateAndTime':
        return (
          '<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType>' +
          '<tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone><tt:UTCDateTime>' +
          `<tt:Time><tt:Hour>${now.getUTCHours()}</tt:Hour><tt:Minute>${now.getUTCMinutes()}</tt:Minute><tt:Second>${now.getUTCSeconds()}</tt:Second></tt:Time>` +
          `<tt:Date><tt:Year>${now.getUTCFullYear()}</tt:Year><tt:Month>${now.getUTCMonth() + 1}</tt:Month><tt:Day>${now.getUTCDate()}</tt:Day></tt:Date>` +
          '</tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>'
        );
      case 'GetDeviceInformation':
        return (
          `<tds:GetDeviceInformationResponse><tds:Manufacturer>${d.manufacturer}</tds:Manufacturer><tds:Model>${d.model}</tds:Model>` +
          `<tds:FirmwareVersion>${d.firmware}</tds:FirmwareVersion><tds:SerialNumber>${d.serial}</tds:SerialNumber>` +
          `<tds:HardwareId>${d.hardwareId}</tds:HardwareId></tds:GetDeviceInformationResponse>`
        );
      case 'GetCapabilities':
        return (
          '<tds:GetCapabilitiesResponse><tds:Capabilities>' +
          `<tt:Device><tt:XAddr>${xaddr}</tt:XAddr></tt:Device>` +
          `<tt:Media><tt:XAddr>${media}</tt:XAddr><tt:StreamingCapabilities><tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media>` +
          '</tds:Capabilities></tds:GetCapabilitiesResponse>'
        );
      case 'GetServices':
        return (
          '<tds:GetServicesResponse>' +
          `<tds:Service><tds:Namespace>http://www.onvif.org/ver10/device/wsdl</tds:Namespace><tds:XAddr>${xaddr}</tds:XAddr></tds:Service>` +
          `<tds:Service><tds:Namespace>http://www.onvif.org/ver10/media/wsdl</tds:Namespace><tds:XAddr>${media}</tds:XAddr></tds:Service>` +
          '</tds:GetServicesResponse>'
        );
      case 'GetHostname':
        return `<tds:GetHostnameResponse><tds:HostnameInformation><tt:FromDHCP>false</tt:FromDHCP><tt:Name>${d.hostname}</tt:Name></tds:HostnameInformation></tds:GetHostnameResponse>`;
      case 'GetNetworkInterfaces':
        return (
          '<tds:GetNetworkInterfacesResponse><tds:NetworkInterfaces token="eth0"><tt:Enabled>true</tt:Enabled>' +
          `<tt:Info><tt:Name>eth0</tt:Name><tt:HwAddress>${d.mac}</tt:HwAddress><tt:MTU>1500</tt:MTU></tt:Info>` +
          `<tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Config><tt:Manual><tt:Address>${host}</tt:Address><tt:PrefixLength>24</tt:PrefixLength></tt:Manual><tt:DHCP>false</tt:DHCP></tt:Config></tt:IPv4>` +
          '</tds:NetworkInterfaces></tds:GetNetworkInterfacesResponse>'
        );
      case 'GetNetworkProtocols':
        return (
          '<tds:GetNetworkProtocolsResponse>' +
          `<tds:NetworkProtocols><tt:Name>HTTP</tt:Name><tt:Enabled>true</tt:Enabled><tt:Port>${this.port}</tt:Port></tds:NetworkProtocols>` +
          `<tds:NetworkProtocols><tt:Name>RTSP</tt:Name><tt:Enabled>true</tt:Enabled><tt:Port>${c.rtspPort}</tt:Port></tds:NetworkProtocols>` +
          '</tds:GetNetworkProtocolsResponse>'
        );
      case 'GetScopes':
        return (
          '<tds:GetScopesResponse>' +
          this.scopes()
            .map((s) => `<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>${s}</tt:ScopeItem></tds:Scopes>`)
            .join('') +
          '</tds:GetScopesResponse>'
        );
      case 'GetProfiles':
        return (
          '<trt:GetProfilesResponse>' +
          c.profiles
            .map(
              (p) =>
                `<trt:Profiles token="${p.token}" fixed="true"><tt:Name>${p.name}</tt:Name>` +
                `<tt:VideoSourceConfiguration token="vsc"><tt:Name>vsc</tt:Name><tt:UseCount>${c.profiles.length}</tt:UseCount><tt:SourceToken>vs0</tt:SourceToken><tt:Bounds x="0" y="0" width="1280" height="720"/></tt:VideoSourceConfiguration>` +
                `<tt:VideoEncoderConfiguration token="vec_${p.token}"><tt:Name>${p.name}</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>${p.encoding}</tt:Encoding>` +
                `<tt:Resolution><tt:Width>${p.width}</tt:Width><tt:Height>${p.height}</tt:Height></tt:Resolution><tt:Quality>4</tt:Quality>` +
                `<tt:RateControl><tt:FrameRateLimit>${p.fps}</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>${p.bitrate}</tt:BitrateLimit></tt:RateControl>` +
                (p.encoding === 'H264' ? `<tt:H264><tt:GovLength>${p.fps}</tt:GovLength><tt:H264Profile>${p.profile || 'Main'}</tt:H264Profile></tt:H264>` : '') +
                '</tt:VideoEncoderConfiguration></trt:Profiles>',
            )
            .join('') +
          '</trt:GetProfilesResponse>'
        );
      case 'GetStreamUri':
        if (!profile) return null;
        return `<trt:GetStreamUriResponse><trt:MediaUri><tt:Uri>rtsp://${host}:${c.rtspPort}${profile.path}</tt:Uri><tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT0S</tt:Timeout></trt:MediaUri></trt:GetStreamUriResponse>`;
      case 'GetSnapshotUri':
        if (!profile) return null;
        return `<trt:GetSnapshotUriResponse><trt:MediaUri><tt:Uri>http://${host}:${this.port}/snapshot.jpg</tt:Uri><tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT0S</tt:Timeout></trt:MediaUri></trt:GetSnapshotUriResponse>`;
      default:
        return null;
    }
  }

  scopes() {
    const d = this.cfg.device;
    const enc = (s) => encodeURIComponent(s).replace(/%20/g, '%20');
    return [
      'onvif://www.onvif.org/type/video_encoder',
      'onvif://www.onvif.org/Profile/Streaming',
      `onvif://www.onvif.org/name/${enc(d.name)}`,
      `onvif://www.onvif.org/hardware/${enc(d.model)}`,
      `onvif://www.onvif.org/location/city/${enc(d.location)}`,
      `onvif://www.onvif.org/mfr/${enc(d.manufacturer)}`,
    ];
  }
}

module.exports = { OnvifServer };
