'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const core = require('../src');
const { hash, xml, auth, onvif, wsdiscovery, subnet, vendors, sdp, h264, h265, fmp4, details } = core;
const { parseRtpPacket } = require('../src/rtsp/client');
const { unescapeRbsp, BitReader, splitAnnexB } = require('../src/rtsp/bits');

test('hash: md5 / sha1 / sha256 match node crypto for random inputs', () => {
  for (let i = 0; i < 200; i++) {
    const buf = crypto.randomBytes(Math.floor(Math.random() * 300));
    const u8 = new Uint8Array(buf);
    assert.strictEqual(hash.md5(u8), crypto.createHash('md5').update(buf).digest('hex'));
    assert.strictEqual(hash.sha1(u8), crypto.createHash('sha1').update(buf).digest('hex'));
    assert.strictEqual(hash.sha256(u8), crypto.createHash('sha256').update(buf).digest('hex'));
  }
  assert.strictEqual(hash.md5('héllo ✓ 🎥'), crypto.createHash('md5').update('héllo ✓ 🎥').digest('hex'));
});

test('hash: base64 round trip and utf8', () => {
  for (let i = 0; i < 100; i++) {
    const buf = crypto.randomBytes(i);
    assert.strictEqual(hash.base64Encode(new Uint8Array(buf)), buf.toString('base64'));
    assert.deepStrictEqual(Buffer.from(hash.base64Decode(buf.toString('base64'))), buf);
  }
  assert.strictEqual(hash.utf8Decode(hash.utf8Encode('Kamera 📷 ü')), 'Kamera 📷 ü');
  assert.match(hash.uuidv4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('xml: namespaces, attributes, entities, CDATA, self-closing', () => {
  const doc = xml.parseXml(
    '<?xml version="1.0"?><!-- c --><s:Envelope xmlns:s="x"><s:Body><a:Item token="t1" b:x=\'y\'>A &amp; B &#65;</a:Item><a:Empty/><c><![CDATA[<raw>]]></c></s:Body></s:Envelope>',
  );
  assert.strictEqual(doc.name, 'Envelope');
  const item = xml.findDeep(doc, 'Item');
  assert.strictEqual(item.attrs.token, 't1');
  assert.strictEqual(item.attrs.x, 'y');
  assert.strictEqual(item.text, 'A & B A');
  assert.ok(xml.findDeep(doc, 'Empty'));
  assert.strictEqual(xml.deepText(doc, 'c'), '<raw>');
  assert.strictEqual(xml.textOf(doc, 'Body/Item'), 'A & B A');
  assert.strictEqual(xml.escapeXml('<a&"\'>'), '&lt;a&amp;&quot;&apos;&gt;');
});

test('auth: digest response verifies with RFC 2617 algorithm', () => {
  const ch = auth.pickChallenge(auth.parseChallenges(['Basic realm="x"', 'Digest realm="cam", nonce="abc123", qop="auth,auth-int", opaque="op"']));
  assert.strictEqual(ch.scheme, 'digest');
  const header = auth.buildAuthorization(ch, { username: 'admin', password: 'pw', method: 'DESCRIBE', uri: 'rtsp://1.2.3.4/live', state: {} });
  const p = auth.parseAuthParams(header.slice(7));
  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
  const ha1 = md5('admin:cam:pw');
  const ha2 = md5('DESCRIBE:rtsp://1.2.3.4/live');
  assert.strictEqual(p.response, md5(`${ha1}:abc123:${p.nc}:${p.cnonce}:auth:${ha2}`));
  assert.strictEqual(p.opaque, 'op');
  assert.strictEqual(p.nc, '00000001');
  const basic = auth.buildAuthorization({ scheme: 'basic' }, { username: 'u', password: 'p' });
  assert.strictEqual(basic, 'Basic ' + Buffer.from('u:p').toString('base64'));
  // SHA-256 is preferred when offered
  const sha = auth.pickChallenge(auth.parseChallenges('Digest realm="r", nonce="n", algorithm=MD5, Digest realm="r", nonce="n", algorithm=SHA-256'));
  assert.strictEqual(sha.algorithm, 'SHA-256');
});

test('onvif: WS-Security password digest is correct', () => {
  const env = onvif.buildEnvelope(onvif.Requests.getDeviceInformation(), { username: 'admin', password: 'secret' });
  const nonce = /<wsse:Nonce[^>]*>([^<]+)</.exec(env)[1];
  const created = /<wsu:Created>([^<]+)</.exec(env)[1];
  const digest = /<wsse:Password[^>]*>([^<]+)</.exec(env)[1];
  const expected = crypto.createHash('sha1').update(Buffer.concat([Buffer.from(nonce, 'base64'), Buffer.from(created), Buffer.from('secret')])).digest('base64');
  assert.strictEqual(digest, expected);
  assert.match(env, /<tds:GetDeviceInformation\/>/);
  assert.ok(xml.parseXml(env));
});

test('onvif: parsers handle real-world responses', () => {
  const profiles = onvif.parseProfiles(
    xml.parseXml(
      `<Envelope><Body><GetProfilesResponse><Profiles token="Profile_1" fixed="true"><Name>mainStream</Name>
      <VideoSourceConfiguration token="V"><SourceToken>VideoSource_1</SourceToken><Bounds x="0" y="0" width="2560" height="1440"/></VideoSourceConfiguration>
      <VideoEncoderConfiguration token="VE"><Encoding>H264</Encoding><Resolution><Width>2560</Width><Height>1440</Height></Resolution><Quality>3.0</Quality>
      <RateControl><FrameRateLimit>20</FrameRateLimit><EncodingInterval>1</EncodingInterval><BitrateLimit>4096</BitrateLimit></RateControl>
      <H264><GovLength>40</GovLength><H264Profile>Main</H264Profile></H264></VideoEncoderConfiguration>
      <AudioEncoderConfiguration><Encoding>G711</Encoding><Bitrate>64</Bitrate><SampleRate>8</SampleRate></AudioEncoderConfiguration>
      <PTZConfiguration token="P"/></Profiles></GetProfilesResponse></Body></Envelope>`,
    ),
  );
  assert.strictEqual(profiles.length, 1);
  assert.deepStrictEqual(
    { t: profiles[0].token, n: profiles[0].name, e: profiles[0].video.encoding, w: profiles[0].video.width, f: profiles[0].video.fps, b: profiles[0].video.bitrate, ptz: profiles[0].ptz, a: profiles[0].audio.encoding },
    { t: 'Profile_1', n: 'mainStream', e: 'H.264', w: 2560, f: 20, b: 4096, ptz: true, a: 'G711' },
  );
  const fault = onvif.parseFault(
    xml.parseXml('<e:Envelope xmlns:e="x"><e:Body><e:Fault><e:Code><e:Value>e:Sender</e:Value><e:Subcode><e:Value>ter:NotAuthorized</e:Value></e:Subcode></e:Code><e:Reason><e:Text>Sender not Authorized</e:Text></e:Reason></e:Fault></e:Body></e:Envelope>'),
  );
  assert.strictEqual(fault.code, 'AUTH');
  assert.strictEqual(onvif.fixHost('rtsp://0.0.0.0:554/x', '10.0.0.5'), 'rtsp://10.0.0.5:554/x');
  assert.strictEqual(onvif.fixHost('rtsp://192.168.1.9/x', '10.0.0.5'), 'rtsp://192.168.1.9/x');
  const scopes = onvif.parseScopes(['onvif://www.onvif.org/name/Front%20Door', 'onvif://www.onvif.org/hardware/DS-2CD2143', 'onvif://www.onvif.org/location/city/Delhi']);
  assert.strictEqual(scopes.name, 'Front Door');
  assert.strictEqual(scopes.hardware, 'DS-2CD2143');
  assert.strictEqual(scopes.location, 'Delhi');
});

test('ws-discovery: probe build and ProbeMatches parse', () => {
  const probe = wsdiscovery.buildProbe('nvt');
  assert.ok(wsdiscovery.isProbe(probe));
  assert.match(probe, /dn:NetworkVideoTransmitter/);
  const id = wsdiscovery.messageIdOf(probe);
  const reply = wsdiscovery.buildProbeMatch({
    relatesTo: id,
    endpoint: 'urn:uuid:1234',
    xaddrs: ['http://[fe80::1]/onvif/device_service', 'http://192.168.1.64/onvif/device_service'],
    scopes: ['onvif://www.onvif.org/name/Garage', 'onvif://www.onvif.org/hardware/IPC-HFW1230'],
  });
  assert.ok(!wsdiscovery.isProbe(reply));
  const m = wsdiscovery.parseProbeMatches(reply, '192.168.1.64')[0];
  assert.strictEqual(m.xaddr, 'http://192.168.1.64/onvif/device_service');
  assert.strictEqual(m.relatesTo, id);
  assert.strictEqual(m.name, 'Garage');
  assert.strictEqual(m.hardware, 'IPC-HFW1230');
  assert.strictEqual(m.port, 80);
});

test('subnet: host enumeration', () => {
  assert.strictEqual(subnet.prefixFromNetmask('255.255.255.0'), 24);
  assert.strictEqual(subnet.netmaskFromPrefix(20), '255.255.240.0');
  const hosts = subnet.hostsForInterface('192.168.1.23', '255.255.255.0');
  assert.strictEqual(hosts.length, 254);
  assert.strictEqual(hosts[0], '192.168.1.1');
  assert.ok(hosts.includes('192.168.1.23'));
  // big networks are clamped to the /24 around the interface
  assert.strictEqual(subnet.hostsForInterface('10.1.5.9', '255.0.0.0').length, 254);
  assert.deepStrictEqual(subnet.hostsForInterface('10.0.0.7', '255.255.255.255'), ['10.0.0.7']);
  assert.strictEqual(subnet.sortByDistance(hosts, '192.168.1.23')[0], '192.168.1.23');
  assert.ok(subnet.isPrivate('172.20.1.1'));
  assert.ok(!subnet.isPrivate('8.8.8.8'));
});

test('vendors: url helpers and vendor guess', () => {
  const p = vendors.parseUrl('rtsp://ad%40min:p%3Ass@10.0.0.2:8554/live/main?x=1');
  assert.deepStrictEqual([p.username, p.password, p.host, p.port, p.path], ['ad@min', 'p:ss', '10.0.0.2', 8554, '/live/main?x=1']);
  assert.strictEqual(vendors.withCredentials('rtsp://10.0.0.2/a', 'u', 'p@1'), 'rtsp://u:p%401@10.0.0.2/a');
  assert.strictEqual(vendors.stripCredentials('rtsp://u:p@10.0.0.2:554/a'), 'rtsp://10.0.0.2/a');
  assert.strictEqual(vendors.maskUrl('rtsp://u:p@10.0.0.2/a'), 'rtsp://u:****@10.0.0.2/a');
  assert.strictEqual(vendors.guessVendor('HIKVISION', '').id, 'hikvision');
  assert.strictEqual(vendors.rtspPathCandidates(vendors.guessVendor('Dahua'))[0], '/cam/realmonitor?channel=1&subtype=0');
});

test('sdp: parse camera SDP and resolve control urls', () => {
  const s = sdp.parseSdp(
    'v=0\r\ns=Media Presentation\r\na=control:rtsp://10.0.0.2/Streaming/Channels/101/\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 profile-level-id=420029; packetization-mode=1; sprop-parameter-sets=Z01AKJWgFAFuQA==,aO48gA==\r\na=control:trackID=1\r\nm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=control:trackID=2\r\n',
  );
  assert.strictEqual(s.media.length, 2);
  assert.strictEqual(s.media[0].encoding, 'H264');
  assert.strictEqual(s.media[0].parameters['packetization-mode'], '1');
  assert.strictEqual(s.media[1].encoding, 'PCMU');
  assert.strictEqual(sdp.resolveControl('rtsp://10.0.0.2/Streaming/Channels/101/', 'trackID=1'), 'rtsp://10.0.0.2/Streaming/Channels/101/trackID=1');
  assert.strictEqual(sdp.resolveControl('rtsp://h/a', 'rtsp://h/a/track1'), 'rtsp://h/a/track1');
  assert.strictEqual(sdp.resolveControl('rtsp://h/a', '*'), 'rtsp://h/a');
});

test('bits: emulation prevention, exp-golomb, annex-b split', () => {
  assert.deepStrictEqual(Array.from(unescapeRbsp(new Uint8Array([0, 0, 3, 1, 0, 0, 3, 0]))), [0, 0, 1, 0, 0, 0]);
  const br = new BitReader(new Uint8Array([0b10100110, 0b01000000]));
  assert.strictEqual(br.ue(), 0);
  assert.strictEqual(br.ue(), 1);
  assert.strictEqual(br.ue(), 2);
  assert.strictEqual(br.se(), 2);
  const parts = splitAnnexB(new Uint8Array([0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3]));
  assert.deepStrictEqual(parts.map((p) => Array.from(p)), [[0x67, 1, 2], [0x68, 3]]);
});

test('h264: SPS parsing, codec string and depacketizer (single, STAP-A, FU-A)', () => {
  // Baseline 640x360 SPS generated by x264
  const sps = new Uint8Array(Buffer.from('Z0LAFtkAoC/5cBEAAAMAAQAAAwAeDxYuSA==', 'base64'));
  const info = h264.parseSps(sps);
  assert.strictEqual(info.width, 640);
  assert.strictEqual(info.height, 360);
  assert.strictEqual(h264.codecString(sps), 'avc1.42c016');
  const aus = [];
  const d = new h264.H264Depacketizer((au) => aus.push(au));
  const idr = new Uint8Array(3000).fill(7);
  idr[0] = 0x65;
  // STAP-A with SPS + PPS
  const pps = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
  const stap = new Uint8Array([24, 0, sps.length, ...sps, 0, pps.length, ...pps]);
  d.push({ payload: stap, timestamp: 1000, marker: false, seq: 1 });
  // FU-A fragments of IDR
  const frag = (start, end, chunk) => new Uint8Array([(idr[0] & 0xe0) | 28, (start ? 0x80 : 0) | (end ? 0x40 : 0) | 5, ...chunk]);
  d.push({ payload: frag(true, false, idr.subarray(1, 1500)), timestamp: 1000, marker: false, seq: 2 });
  d.push({ payload: frag(false, true, idr.subarray(1500)), timestamp: 1000, marker: true, seq: 3 });
  d.push({ payload: new Uint8Array([0x41, 1, 2, 3]), timestamp: 4600, marker: true, seq: 4 });
  assert.strictEqual(aus.length, 2);
  assert.strictEqual(aus[0].keyframe, true);
  assert.strictEqual(aus[0].nalus.length, 3);
  assert.deepStrictEqual(Array.from(aus[0].nalus[2]), Array.from(idr));
  assert.strictEqual(aus[1].keyframe, false);
  const cfg = h264.avcC([sps], [pps]);
  assert.strictEqual(cfg[0], 1);
  assert.strictEqual(cfg[4], 0xff);
});

test('h265: depacketizer FU + AP', () => {
  const aus = [];
  const d = new h265.H265Depacketizer((au) => aus.push(au));
  const nal = new Uint8Array(2500).fill(9);
  nal[0] = 19 << 1; // IDR_W_RADL
  nal[1] = 1;
  const fu = (s, e, chunk) => new Uint8Array([(nal[0] & 0x81) | (49 << 1), nal[1], (s ? 0x80 : 0) | (e ? 0x40 : 0) | 19, ...chunk]);
  const vps = new Uint8Array([32 << 1, 1, 0xaa]);
  const ap = new Uint8Array([48 << 1, 1, 0, 3, ...vps, 0, 3, 33 << 1, 1, 0xbb]);
  d.push({ payload: ap, timestamp: 5, marker: false, seq: 10 });
  d.push({ payload: fu(true, false, nal.subarray(2, 1200)), timestamp: 5, marker: false, seq: 11 });
  d.push({ payload: fu(false, true, nal.subarray(1200)), timestamp: 5, marker: true, seq: 12 });
  assert.strictEqual(aus.length, 1);
  assert.strictEqual(aus[0].keyframe, true);
  assert.strictEqual(aus[0].nalus.length, 3);
  assert.deepStrictEqual(Array.from(aus[0].nalus[2]), Array.from(nal));
});

test('rtp: header parsing with CSRC, extension and padding', () => {
  const pkt = new Uint8Array([0xb1, 0xe0, 0x12, 0x34, 0, 0, 0x10, 0, 1, 2, 3, 4, 9, 9, 9, 9, 0xbe, 0xde, 0, 1, 7, 7, 7, 7, 0x65, 0xaa, 0, 2]);
  const p = parseRtpPacket(pkt);
  assert.strictEqual(p.marker, true);
  assert.strictEqual(p.payloadType, 96);
  assert.strictEqual(p.seq, 0x1234);
  assert.strictEqual(p.timestamp, 0x1000);
  assert.deepStrictEqual(Array.from(p.payload), [0x65, 0xaa]);
});

test('fmp4: box structure', () => {
  const sps = new Uint8Array(Buffer.from('Z0LAFtkAoC/5cBEAAAMAAQAAAwAeDxYuSA==', 'base64'));
  const pps = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
  const init = fmp4.initSegment({ codec: 'h264', width: 640, height: 360, config: h264.avcC([sps], [pps]) });
  const type = (buf, off) => String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
  const size = (buf, off) => ((buf[off] << 24) >>> 0) + (buf[off + 1] << 16) + (buf[off + 2] << 8) + buf[off + 3];
  assert.strictEqual(type(init, 0), 'ftyp');
  const moovOff = size(init, 0);
  assert.strictEqual(type(init, moovOff), 'moov');
  assert.strictEqual(moovOff + size(init, moovOff), init.length);
  const seg = fmp4.mediaSegment(1, 0, [{ data: fmp4.toLengthPrefixed([new Uint8Array([0x65, 1, 2])]), duration: 3600, keyframe: true }]);
  assert.strictEqual(type(seg, 0), 'moof');
  const mdatOff = size(seg, 0);
  assert.strictEqual(type(seg, mdatOff), 'mdat');
  assert.strictEqual(size(seg, mdatOff), 8 + 7);
});

test('details: sections for IP and USB cameras', () => {
  const ip = details.ipCameraSections({
    camera: { ip: '10.0.0.5', displayName: 'Door', onvif: true, sources: ['ws-discovery'], openPorts: [80, 554] },
    details: { deviceInfo: { manufacturer: 'Axis', model: 'P1375' }, mac: 'AA:BB:CC:DD:EE:FF', httpPort: 80, rtspPort: 554 },
    stream: { url: 'rtsp://10.0.0.5/axis-media/media.amp', name: 'Main', encoding: 'H.264', width: 1920, height: 1080 },
    username: 'root',
    password: 'pass',
  });
  const flat = {};
  ip.forEach((s) => s.rows.forEach((r) => (flat[r.label] = r)));
  assert.strictEqual(flat['Live stream URL'].value, 'rtsp://root:pass@10.0.0.5/axis-media/media.amp');
  assert.strictEqual(flat['Live stream URL'].masked, 'rtsp://root:****@10.0.0.5/axis-media/media.amp');
  assert.strictEqual(flat.Password.secret, true);
  assert.strictEqual(flat['IP address'].value, '10.0.0.5');
  assert.strictEqual(flat.Resolution.value, '1920 × 1080');
  assert.strictEqual(flat['Discovered by'].value, 'ONVIF WS-Discovery');
  const usb = details.usbCameraSections({ camera: { label: 'Logitech C920', deviceId: 'abc' }, settings: { width: 1280, height: 720, frameRate: 30 }, capabilities: { width: { min: 160, max: 1920 } } });
  const u = {};
  usb.forEach((s) => s.rows.forEach((r) => (u[r.label] = r.value)));
  assert.strictEqual(u.Name, 'Logitech C920');
  assert.strictEqual(u.Resolution, '1280 × 720');
  assert.strictEqual(u['Width range'], '160 – 1920');
});
