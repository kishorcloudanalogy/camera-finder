'use strict';
/**
 * D-pad / remote-control navigation for TV browsers (webOS, Tizen) that also
 * works with a keyboard on desktop. Elements with class "focusable" (plus
 * buttons / inputs) take part. Arrow keys move to the nearest element in that
 * direction; Enter activates.
 */

const KEY = {
  LEFT: 37,
  UP: 38,
  RIGHT: 39,
  DOWN: 40,
  ENTER: 13,
};

const SELECTOR = '.focusable:not([disabled]), button:not([disabled]), input:not([disabled]), select:not([disabled])';

function visible(el) {
  if (!el || el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function candidates(root) {
  return Array.prototype.filter.call((root || document).querySelectorAll(SELECTOR), (el) => visible(el) && !el.closest('[aria-hidden="true"], .inert'));
}

function center(r) {
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function findNext(from, dir, scope) {
  const list = candidates(scope);
  if (!from || list.indexOf(from) === -1) return list[0] || null;
  const fr = from.getBoundingClientRect();
  const fc = center(fr);
  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    if (el === from) continue;
    const r = el.getBoundingClientRect();
    const c = center(r);
    let primary;
    let secondary;
    if (dir === 'left') {
      if (r.right > fr.left + 1 && c.x >= fc.x) continue;
      primary = fr.left - r.right;
      secondary = Math.abs(c.y - fc.y);
    } else if (dir === 'right') {
      if (r.left < fr.right - 1 && c.x <= fc.x) continue;
      primary = r.left - fr.right;
      secondary = Math.abs(c.y - fc.y);
    } else if (dir === 'up') {
      if (r.bottom > fr.top + 1 && c.y >= fc.y) continue;
      primary = fr.top - r.bottom;
      secondary = Math.abs(c.x - fc.x);
    } else {
      if (r.top < fr.bottom - 1 && c.y <= fc.y) continue;
      primary = r.top - fr.bottom;
      secondary = Math.abs(c.x - fc.x);
    }
    const score = Math.max(0, primary) + secondary * 2.2;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

function focus(el) {
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
  } catch (e) {
    el.focus();
  }
  if (el.scrollIntoView) {
    try {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch (e) {
      el.scrollIntoView(false);
    }
  }
}

/**
 * Install the key handler.
 * opts: { onBack(), backKeyCodes: number[], scope: () => Element|null }
 */
function install(opts) {
  const o = opts || {};
  const backCodes = o.backKeyCodes || [];
  document.addEventListener(
    'keydown',
    (e) => {
      const code = e.keyCode;
      const active = document.activeElement;
      const inInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
      if (backCodes.indexOf(code) !== -1 || (e.key === 'Escape' && !inInput) || (e.key === 'Backspace' && !inInput)) {
        if (o.onBack) {
          e.preventDefault();
          o.onBack();
        }
        return;
      }
      let dir = null;
      if (code === KEY.LEFT) dir = 'left';
      else if (code === KEY.RIGHT) dir = 'right';
      else if (code === KEY.UP) dir = 'up';
      else if (code === KEY.DOWN) dir = 'down';
      if (dir) {
        if (inInput && (dir === 'left' || dir === 'right')) {
          const len = (active.value || '').length;
          const atStart = active.selectionStart === 0 && active.selectionEnd === 0;
          const atEnd = active.selectionStart === len;
          if ((dir === 'left' && !atStart) || (dir === 'right' && !atEnd)) return; // move caret
        }
        const scope = o.scope ? o.scope() : null;
        const next = findNext(active, dir, scope);
        if (next) {
          e.preventDefault();
          focus(next);
        }
        return;
      }
      if (code === KEY.ENTER && active && active.classList && active.classList.contains('focusable') && active.tagName !== 'BUTTON' && active.tagName !== 'INPUT') {
        e.preventDefault();
        active.click();
      }
    },
    true,
  );
}

function focusFirst(scope) {
  const list = candidates(scope);
  if (list.length) focus(list[0]);
}

module.exports = { install, focus, focusFirst, findNext, candidates };
