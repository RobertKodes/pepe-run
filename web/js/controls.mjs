// PEPE RUN practice controls: keyboard + touch/pointer -> engine button mask.
// Mask bit 1 = jump, bit 2 = duck (the contract of ../game/engine.mjs stepRun).
//
// Presses are latched: a tap that starts and ends between two 60 Hz ticks still
// reaches the engine for exactly one tick, so quick taps on fast phones are never lost.

export const BTN_JUMP = 1;
export const BTN_DUCK = 2;

export const KEY_MAP = Object.freeze({
  Space: BTN_JUMP,
  ArrowUp: BTN_JUMP,
  KeyW: BTN_JUMP,
  ArrowDown: BTN_DUCK,
  KeyS: BTN_DUCK,
});

export function maskForKey(code) {
  return KEY_MAP[code] || 0;
}

export class ControlState {
  constructor() {
    this.held = new Map(); // source id -> mask bit
    this.latched = 0; // bits pressed since the last tick
  }

  press(source, bit) {
    if (!bit) return;
    if (this.held.has(source)) return; // key repeat / already down (0 = suppressed until release)
    this.held.set(source, bit);
    this.latched |= bit;
  }

  release(source) {
    this.held.delete(source);
  }

  releaseAll() {
    this.held.clear();
    this.latched = 0;
  }

  heldMask() {
    let m = 0;
    for (const bit of this.held.values()) m |= bit;
    return m;
  }

  // Mask to feed into one stepRun tick. Clears latched presses.
  consume() {
    const m = this.heldMask() | this.latched;
    this.latched = 0;
    return m & (BTN_JUMP | BTN_DUCK);
  }

  peek() {
    return (this.heldMask() | this.latched) & (BTN_JUMP | BTN_DUCK);
  }
}

const INTERACTIVE = [
  'button', 'a[href]', 'area[href]', 'input', 'select', 'textarea', 'summary',
  'audio[controls]', 'video[controls]', '[tabindex]:not([tabindex="-1"])',
  '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
  '[role="switch"]', '[role="slider"]', '[role="combobox"]', '[role="menuitem"]',
  '[role="spinbutton"]', '[role="tab"]', '[role="textbox"]',
].join(',');

// Wire DOM events. `onAction(name)` receives 'start' / 'pause' / 'mute' meta actions.
// Returns a function that removes every listener.
export function bindControls({ target = globalThis, controls, jumpEl, duckEl, onAction, isTyping, onGesture, onOrientation } = {}) {
  const offs = [];
  const pads = new Map();
  const clearPads = () => {
    for (const [el, pointers] of pads) {
      pointers.clear();
      el.setAttribute('aria-pressed', 'false');
    }
  };
  const on = (el, type, fn, opts) => {
    if (!el) return;
    el.addEventListener(type, fn, opts);
    offs.push(() => el.removeEventListener(type, fn, opts));
  };

  // any first key/pointer gesture may unlock audio (browser autoplay policy); never alters inputs
  for (const t of ['pointerdown', 'keydown']) on(target, t, (e) => { if (e.isTrusted) onGesture?.(); }, true);
  on(target, 'keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || (isTyping && isTyping(e))) return;
    const source = e.composedPath?.()[0] || e.target;
    const interactive = source?.closest?.(INTERACTIVE);
    const activation = e.code === 'Space' || e.code === 'Enter';
    const padBit = activation && interactive
      ? (interactive === jumpEl ? BTN_JUMP : interactive === duckEl ? BTN_DUCK : 0)
      : 0;
    if (!padBit && (interactive || source?.isContentEditable)) return;
    const bit = padBit || maskForKey(e.code);
    if (bit) {
      e.preventDefault();
      // a press that starts or replays the run is consumed by that action, not sent as a jump
      if (e.repeat) return;
      if (onAction && onAction('input', bit) === true) { controls.held.set('key:' + e.code, 0); return; }
      controls.press('key:' + e.code, bit, e);
      return;
    }
    if (e.repeat) return;
    if (e.code === 'Enter') { e.preventDefault(); onAction && onAction('start'); }
    else if (e.code === 'KeyP' || e.code === 'Escape') onAction && onAction('pause');
    else if (e.code === 'KeyM') onAction && onAction('mute');
  });
  on(target, 'keyup', (e) => {
    controls.release('key:' + e.code, e);
  });
  on(target, 'blur', (e) => {
    controls.releaseAll(e);
    if (e.isTrusted) clearPads();
  });
  const orient = (e) => {
    if (!e.isTrusted) return;
    onOrientation?.(e);
    clearPads();
  };
  on(target, 'orientationchange', orient);
  on(target.screen?.orientation, 'change', orient);

  const pad = (el, bit) => {
    if (!el) return;
    const pointers = new Set();
    pads.set(el, pointers);
    on(el, 'pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      const consumed = onAction?.('input', bit) === true;
      if (!consumed && controls.press('ptr:' + bit + ':' + e.pointerId, bit, e) === false) return;
      pointers.add(e.pointerId);
      try { el.setPointerCapture(e.pointerId); } catch { /* not supported */ }
      el.setAttribute('aria-pressed', 'true');
    });
    const up = (e) => {
      if (!pointers.has(e.pointerId)) return;
      if (controls.release('ptr:' + bit + ':' + e.pointerId, e) === false) return;
      pointers.delete(e.pointerId);
      el.setAttribute('aria-pressed', String(pointers.size > 0));
    };
    // A failed capture (or release outside the pad) must still end the hold.
    on(el, 'pointerup', up);
    on(el, 'pointercancel', up);
    on(target, 'pointerup', up);
    on(target, 'pointercancel', up);
    on(el, 'lostpointercapture', up);
    on(el, 'contextmenu', (e) => e.preventDefault());
  };
  pad(jumpEl, BTN_JUMP);
  pad(duckEl, BTN_DUCK);

  return () => { offs.forEach((f) => f()); controls.releaseAll(); clearPads(); };
}
