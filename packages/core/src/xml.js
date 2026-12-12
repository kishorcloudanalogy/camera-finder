'use strict';
/**
 * Tiny namespace-aware XML parser (no DOMParser needed) for SOAP / WS-Discovery
 * payloads. Produces a tree of { name, prefix, attrs, children, text } where
 * `name` is the local name (namespace prefix stripped).
 */

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

function decodeEntities(str) {
  return str.replace(ENTITY_RE, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isNaN(code) ? m : String.fromCodePoint(code);
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e];
  });
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function splitName(qname) {
  const i = qname.indexOf(':');
  return i === -1 ? { prefix: '', name: qname } : { prefix: qname.slice(0, i), name: qname.slice(i + 1) };
}

const ATTR_RE = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function parseXml(input) {
  const xml = String(input);
  const root = { name: '#document', prefix: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      appendText(stack[stack.length - 1], xml.slice(i));
      break;
    }
    if (lt > i) appendText(stack[stack.length - 1], xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const data = xml.slice(lt + 9, end === -1 ? len : end);
      stack[stack.length - 1].text += data;
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    // find end of tag honoring quotes
    let j = lt + 1;
    let quote = null;
    while (j < len) {
      const c = xml[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j++;
    }
    const raw = xml.slice(lt + 1, j);
    i = j + 1;
    if (raw[0] === '/') {
      const { name } = splitName(raw.slice(1).trim());
      // pop until matching element (lenient with malformed input)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) continue;
    const { prefix, name } = splitName(m[1]);
    const attrs = {};
    let a;
    ATTR_RE.lastIndex = 0;
    const attrStr = body.slice(m[1].length);
    while ((a = ATTR_RE.exec(attrStr))) {
      const an = splitName(a[1]);
      const val = decodeEntities(a[3] !== undefined ? a[3] : a[4]);
      attrs[an.prefix === 'xmlns' || a[1] === 'xmlns' ? a[1] : an.name] = val;
    }
    const el = { name, prefix, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }
  for (const el of walk(root)) el.text = el.text.trim();
  return root.children[0] || null;
}

function appendText(el, raw) {
  el.text += decodeEntities(raw);
}

function* walk(el) {
  yield el;
  for (const c of el.children) yield* walk(c);
}

/** Depth-first search for first descendant (or self) with local name. */
function findDeep(el, name) {
  if (!el) return null;
  if (el.name === name) return el;
  for (const c of el.children) {
    const r = findDeep(c, name);
    if (r) return r;
  }
  return null;
}

function findAllDeep(el, name, out) {
  out = out || [];
  if (!el) return out;
  if (el.name === name) out.push(el);
  for (const c of el.children) findAllDeep(c, name, out);
  return out;
}

/** Follow a path of local names: child('Body/GetProfilesResponse'). */
function child(el, path) {
  if (!el) return null;
  let cur = el;
  for (const part of path.split('/')) {
    if (!part) continue;
    cur = cur.children.find((c) => c.name === part) || null;
    if (!cur) return null;
  }
  return cur;
}

function children(el, name) {
  return el ? el.children.filter((c) => c.name === name) : [];
}

function textOf(el, path) {
  const n = path ? child(el, path) : el;
  return n ? n.text : '';
}

function deepText(el, name) {
  const n = findDeep(el, name);
  return n ? n.text : '';
}

module.exports = { parseXml, escapeXml, decodeEntities, findDeep, findAllDeep, child, children, textOf, deepText, walk };
