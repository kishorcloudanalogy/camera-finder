'use strict';
/**
 * WS-Discovery (ONVIF network camera discovery) message builders / parsers.
 * The UDP send/receive lives in the platform layer (Node dgram, react-native-udp).
 */
const { parseXml, findAllDeep, child, textOf } = require('./xml');
const { uuidv4 } = require('./hash');
const { parseScopes, hostOf } = require('./onvif');

const MULTICAST_ADDRESS = '239.255.255.250';
const PORT = 3702;

const PROBE_TYPES = {
  nvt: { prefix: 'dn', ns: 'http://www.onvif.org/ver10/network/wsdl', type: 'dn:NetworkVideoTransmitter' },
  device: { prefix: 'tds', ns: 'http://www.onvif.org/ver10/device/wsdl', type: 'tds:Device' },
};

function buildProbe(kind, messageId) {
  const t = PROBE_TYPES[kind] || PROBE_TYPES.nvt;
  const id = messageId || 'uuid:' + uuidv4();
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
    'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" ' +
    `xmlns:${t.prefix}="${t.ns}">` +
    '<s:Header>' +
    '<a:Action s:mustUnderstand="1">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>' +
    `<a:MessageID>${id}</a:MessageID>` +
    '<a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>' +
    '<a:To s:mustUnderstand="1">urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>' +
    '</s:Header>' +
    `<s:Body><d:Probe><d:Types>${t.type}</d:Types></d:Probe></s:Body>` +
    '</s:Envelope>'
  );
}

function splitList(s) {
  return String(s || '')
    .split(/\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * Parse a ProbeMatches response. `remoteAddress` is the UDP sender address,
 * used to choose the best XAddr when a camera reports several.
 */
function parseProbeMatches(xml, remoteAddress) {
  let root;
  try {
    root = parseXml(xml);
  } catch (e) {
    return [];
  }
  if (!root) return [];
  const relates = findAllDeep(root, 'RelatesTo').map((e) => e.text)[0] || '';
  return findAllDeep(root, 'ProbeMatch').map((pm) => {
    const epr = child(pm, 'EndpointReference');
    const xaddrs = splitList(textOf(pm, 'XAddrs'));
    const scopes = parseScopes(splitList(textOf(pm, 'Scopes')));
    const types = splitList(textOf(pm, 'Types'));
    // prefer an IPv4 xaddr that matches the UDP sender, then any IPv4
    let best = xaddrs.find((x) => remoteAddress && hostOf(x).host === remoteAddress);
    if (!best) best = xaddrs.find((x) => /^https?:\/\/\d+\.\d+\.\d+\.\d+/.test(x));
    if (!best) best = xaddrs[0] || '';
    const h = hostOf(best);
    return {
      endpoint: epr ? textOf(epr, 'Address') : '',
      relatesTo: relates,
      xaddrs,
      xaddr: best,
      ip: remoteAddress || h.host,
      port: h.port || (best.startsWith('https') ? 443 : 80),
      types,
      scopes,
      name: scopes.name,
      hardware: scopes.hardware,
      location: scopes.location,
      manufacturer: scopes.manufacturer,
      metadataVersion: parseInt(textOf(pm, 'MetadataVersion'), 10) || 0,
    };
  });
}

function isProbe(xml) {
  return /<(?:[\w-]+:)?Probe[\s>/]/.test(String(xml));
}

function buildProbeMatch({ relatesTo, endpoint, xaddrs, scopes, types }) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
    'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" ' +
    'xmlns:dn="http://www.onvif.org/ver10/network/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl">' +
    '<s:Header>' +
    `<a:MessageID>uuid:${uuidv4()}</a:MessageID>` +
    `<a:RelatesTo>${relatesTo || ''}</a:RelatesTo>` +
    '<a:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:To>' +
    '<a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</a:Action>' +
    '</s:Header><s:Body><d:ProbeMatches><d:ProbeMatch>' +
    `<a:EndpointReference><a:Address>${endpoint}</a:Address></a:EndpointReference>` +
    `<d:Types>${(types || ['dn:NetworkVideoTransmitter', 'tds:Device']).join(' ')}</d:Types>` +
    `<d:Scopes>${(scopes || []).join(' ')}</d:Scopes>` +
    `<d:XAddrs>${(xaddrs || []).join(' ')}</d:XAddrs>` +
    '<d:MetadataVersion>1</d:MetadataVersion>' +
    '</d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>'
  );
}

function messageIdOf(xml) {
  const m = /<(?:[\w-]+:)?MessageID[^>]*>([^<]+)</.exec(String(xml));
  return m ? m[1].trim() : '';
}

module.exports = { MULTICAST_ADDRESS, PORT, buildProbe, parseProbeMatches, isProbe, buildProbeMatch, messageIdOf };
