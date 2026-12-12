'use strict';
/** IPv4 helpers used to work out which hosts to scan. */

function ipToInt(ip) {
  const p = String(ip).split('.').map((x) => parseInt(x, 10));
  if (p.length !== 4 || p.some((n) => isNaN(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function isIPv4(ip) {
  return ipToInt(ip) !== null;
}

function prefixFromNetmask(mask) {
  const n = ipToInt(mask);
  if (n === null) return null;
  let bits = 0;
  for (let i = 31; i >= 0; i--) {
    if ((n >>> i) & 1) bits++;
    else break;
  }
  return bits;
}

function netmaskFromPrefix(prefix) {
  const p = Math.max(0, Math.min(32, prefix | 0));
  return intToIp(p === 0 ? 0 : (0xffffffff << (32 - p)) >>> 0);
}

function isPrivate(ip) {
  const n = ipToInt(ip);
  if (n === null) return false;
  const inRange = (base, bits) => (n >>> (32 - bits)) === (ipToInt(base) >>> (32 - bits));
  return inRange('10.0.0.0', 8) || inRange('172.16.0.0', 12) || inRange('192.168.0.0', 16) || inRange('169.254.0.0', 16);
}

function isUsableInterface(ip) {
  const n = ipToInt(ip);
  if (n === null) return false;
  if (ip.startsWith('127.') || ip === '0.0.0.0') return false;
  return true;
}

/**
 * Hosts to probe for the interface. Large subnets are clamped to the /24 (by
 * default) around the interface address to keep scans fast on TVs and phones.
 */
function hostsForInterface(ip, netmask, maxPrefixSpan) {
  const minPrefix = maxPrefixSpan || 24;
  const ipN = ipToInt(ip);
  if (ipN === null) return [];
  let prefix = netmask ? prefixFromNetmask(netmask) : 24;
  if (prefix === null || prefix < minPrefix) prefix = minPrefix;
  if (prefix === 32) return [ip];
  if (prefix === 31) return [intToIp((ipN & 0xfffffffe) >>> 0), intToIp((ipN | 1) >>> 0)];
  const size = Math.pow(2, 32 - prefix);
  const network = (ipN >>> (32 - prefix)) * size;
  const out = [];
  // the device's own address is included: a camera service (or the simulator) may run locally
  for (let i = 1; i < size - 1; i++) out.push(intToIp((network + i) >>> 0));
  return out;
}

/** Order hosts so the ones nearest the interface address are scanned first. */
function sortByDistance(hosts, ip) {
  const base = ipToInt(ip) || 0;
  return hosts.slice().sort((a, b) => Math.abs(ipToInt(a) - base) - Math.abs(ipToInt(b) - base));
}

function compareIp(a, b) {
  return (ipToInt(a) || 0) - (ipToInt(b) || 0);
}

module.exports = { ipToInt, intToIp, isIPv4, prefixFromNetmask, netmaskFromPrefix, isPrivate, isUsableInterface, hostsForInterface, sortByDistance, compareIp };
