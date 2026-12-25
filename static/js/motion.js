// ══════════════════════════════════════════════════════════════════════
// motion.js — Bausteine für Übergänge, ohne Kenntnis der App
//
// Vorgabe: plans/animationen.md. Der neue Zustand gilt immer sofort, hier
// gleitet nur das Bild nach. Ohne `Element.animate`, bei reduzierter Bewegung
// oder im Verborgenen bleibt es beim Endzustand. Nach jeder Bewegung ist alles
// weggeräumt; eine neue beginnt bei der aktuellen Lage der laufenden.
//
// Verschoben wird mit `translate` statt `transform`, damit es sich mit den
// Verschiebungen aus dem CSS (Hover) verträgt.
// ══════════════════════════════════════════════════════════════════════

/** Wie --ease-glide, --ease-spring und --dur-glide in style.css. */
const GLIDE = 'cubic-bezier(.32,.72,0,1)';
export const SPRING = 'cubic-bezier(.34,1.45,.64,1)';
const GLIDE_MS = 340;
const MOVE_MS = 260;
const ENTER_MS = 220;
const FOLD_MS = 240;

/** Neues beginnt halb sichtbar: Ganz ausgeblendet wäre der Bildschirm beim Wechsel kurz leer. */
const FAINT = .4;

/** So nah am sichtbaren Bereich (px) lohnt sich eine Bewegung. */
const NEAR = 100;
/** Weiter (px) fliegt nichts über den Bildschirm, es blendet mit kurzem Weg ein. */
const FAR = 420;

const canAnimate = el => typeof el?.animate === 'function' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const isVisible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };

/**
 * Einzelne Animation abspielen, die im Ruhezustand des Elements endet.
 * @param {any} el
 * @param {any} keyframes
 * @param {KeyframeAnimationOptions} options
 * @returns {Animation|null}
 */
export function play(el, keyframes, options) {
  return canAnimate(el) ? el.animate(keyframes, { easing: GLIDE, ...options }) : null;
}

/** Kurz aufspringen: Zähler, Haken. */
export function pop(el) {
  play(el, [{ scale: '.4' }, { scale: '1' }], { duration: 260, easing: SPRING });
}

// ── Hereingleiten ─────────────────────────────────────────────────────

/** @type {WeakMap<any, Animation>} */
const _slides = new WeakMap();

/**
 * Kurz hereingleiten und dabei einblenden.
 * @param {any} el
 * @param {{x?: number, y?: number}} from Versatz am Anfang in px
 */
export function slideIn(el, { x = 0, y = 0 }) {
  _slides.get(el)?.cancel();
  const run = play(el, [{ opacity: FAINT, translate: `${x}px ${y}px` }, { opacity: 1, translate: '0px 0px' }], { duration: MOVE_MS });
  if (!run) return;
  _slides.set(el, run);
  run.onfinish = () => { if (_slides.get(el) === run) _slides.delete(el); };
}

/** Gleitet das Element oder ein Vorfahr gerade herein? */
function isSliding(el) {
  for (let p = el; p; p = p.parentElement) if (_slides.has(p)) return true;
  return false;
}

// ── Gleitende Markierung ──────────────────────────────────────────────

/** Laufende Markierungen je Behälter. @type {WeakMap<any, {mark: any, stop: () => void}>} */
const _glides = new WeakMap();

/** Lage aller Schaltflächen und ihrer Teile, bezogen auf den Innenrand des Behälters. */
function measure(box) {
  const outer = box.getBoundingClientRect();
  const left = outer.left + box.clientLeft, top = outer.top + box.clientTop;
  const buttons = [...box.children].filter(el => el.tagName === 'BUTTON').map(el => {
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    // Beim Drücken ist die Schaltfläche verkleinert: Die Mitte stimmt, die Maße kommen aus dem CSS.
    const width = r.width && (parseFloat(cs.width) || r.width), height = r.height && (parseFloat(cs.height) || r.height);
    const mid = r.left + r.width / 2, zoom = r.width / width || 1;
    const parts = [...el.children].map(part => {
      const p = part.getBoundingClientRect();
      return { el: part, shown: p.width > 0, x: width / 2 + (p.left - mid) / zoom, opacity: p.width ? Number(getComputedStyle(part).opacity) : 0 };
    });
    return { el, width, height, x: mid - left - width / 2, y: r.top + r.height / 2 - top - height / 2, color: cs.color, parts };
  });
  let mark = buttons.find(b => b.el.classList.contains('active'));
  const running = _glides.get(box);
  if (running) {
    const r = running.mark.getBoundingClientRect();
    mark = { ...mark, width: r.width, height: r.height, x: r.left - left, y: r.top - top };
  }
  return { buttons, mark };
}

/**
 * Markierung hinter der aktiven Schaltfläche (`.active`) von der alten zur neuen
 * gleiten lassen. Ändern sich dabei Breiten (Leiste am Handy), wachsen und
 * schrumpfen die Schaltflächen im selben Takt.
 * @param {() => any} find liefert den Behälter; `change` darf ihn ersetzen
 * @param {() => void} change setzt den neuen Zustand
 */
export function glide(find, change) {
  const old = find();
  if (!old || !canAnimate(old) || !isVisible(old)) { change(); return; }
  const before = measure(old);
  _glides.get(old)?.stop();
  change();
  const box = find();
  if (!box || !before.mark || !isVisible(box)) return;
  const { buttons, mark: to } = measure(box);
  const from = before.mark;
  if (!to || !to.width) return;
  const pairs = buttons.map((now, i) => ({ now, was: before.buttons[i] })).filter(p => p.was?.width && p.now.width);
  const morph = pairs.some(({ now, was }) => Math.abs(now.width - was.width) > .5);
  if (!morph && Math.abs(to.x - from.x) + Math.abs(to.y - from.y) + Math.abs(to.width - from.width) < 1) return;

  /** @type {Animation[]} */ const runs = [];
  const leaving = [];
  const run = (el, a, b) => { runs.push(el.animate([a, b], { duration: GLIDE_MS, easing: GLIDE, fill: 'both' })); };

  const mark = document.createElement('span');
  mark.className = 'glide';
  mark.setAttribute('aria-hidden', 'true');
  mark.style.width = `${to.width}px`;
  mark.style.height = `${to.height}px`;
  box.prepend(mark);
  box.classList.add('is-gliding');

  const at = m => `translate(${m.x}px, ${m.y}px)`;
  const resizes = morph || Math.abs(to.width - from.width) + Math.abs(to.height - from.height) > .1;
  const size = m => (resizes ? { width: `${m.width}px`, height: `${m.height}px` } : {});
  run(mark, { transform: at(from), ...size(from) }, { transform: at(to), ...size(to) });

  for (const { now, was } of pairs) {
    // Neu gebaute Schaltflächen haben keinen CSS-Übergang der Schriftfarbe.
    if (now.el !== was.el && now.color !== was.color) run(now.el, { color: was.color }, { color: now.color });
    if (!morph) continue;
    run(now.el, { width: `${was.width}px` }, { width: `${now.width}px` });
    // Der Inhalt ist zentriert und liefe mit der Breite davon: den Versatz am Anfang ausgleichen.
    // `left` statt `translate`, damit er mit den Breiten im selben Bild gezeichnet wird.
    const shift = now.parts[0] && was.parts[0] ? was.parts[0].x - now.parts[0].x - (was.width - now.width) / 2 : 0;
    now.parts.forEach((part, i) => {
      const last = was.parts[i];
      if (part.shown) {
        run(part.el, { left: `${shift}px` }, { left: '0px' });
        if (i) run(part.el, { opacity: last?.opacity ?? 0 }, { opacity: 1 });
      } else if (last?.shown) {
        part.el.classList.add('is-leaving');
        part.el.style.left = `${last.x}px`;
        leaving.push(part.el);
        runs.push(part.el.animate([{ opacity: last.opacity }, { opacity: 0, offset: .35 }, { opacity: 0 }], { duration: GLIDE_MS, fill: 'both' }));
      }
    });
  }

  const stop = () => {
    if (_glides.get(box)?.mark !== mark) return;
    _glides.delete(box);
    mark.remove();
    box.classList.remove('is-gliding');
    for (const el of leaving) { el.classList.remove('is-leaving'); el.style.removeProperty('left'); if (!el.getAttribute('style')) el.removeAttribute('style'); }
    if (!box.className) box.removeAttribute('class');
    for (const r of runs) r.cancel();
  };
  _glides.set(box, { mark, stop });
  runs[0].onfinish = runs[0].oncancel = stop;
}

// ── Umordnen ──────────────────────────────────────────────────────────

/** Laufende Bewegungen je Behälter. @type {WeakMap<any, Map<any, Animation>>} */
const _flips = new WeakMap();

/**
 * Nach dem Neuzeichnen gleiten Elemente mit gleichem Schlüssel an ihre neue
 * Lage, neue blenden ein. Elemente dürfen ineinander liegen.
 * @param {any} container
 * @param {string} selector
 * @param {(el: any) => string} key
 * @param {() => void} render
 * @param {{enter?: boolean}} [options] `enter`: alles nur einblenden (andere Ansicht)
 */
export function flip(container, selector, key, render, { enter = false } = {}) {
  // Gleitet der ganze Bereich gerade herein, bewegen sich nicht noch die einzelnen Elemente.
  if (!canAnimate(container) || !isVisible(container) || isSliding(container)) { render(); return; }
  const running = _flips.get(container);
  const before = new Map();
  for (const el of container.querySelectorAll(selector)) {
    before.set(key(el), { rect: el.getBoundingClientRect(), opacity: running?.has(el) ? Number(getComputedStyle(el).opacity) : 1 });
  }
  running?.forEach(a => a.cancel());
  _flips.delete(container);
  render();

  const near = r => r.width > 0 && r.bottom > -NEAR && r.top < window.innerHeight + NEAR;
  // Erst alles messen, dann erst bewegen.
  const items = [...container.querySelectorAll(selector)].map(el => ({ el, was: before.get(key(el)), rect: el.getBoundingClientRect() }));
  /** Eigene Verschiebung je Element, `null` beim Einblenden. */
  const shifts = new Map();
  const runs = new Map();
  let entered = 0;
  for (const { el, was, rect } of items) {
    const parent = el.parentElement.closest(selector);
    const outer = parent && parent !== container && container.contains(parent) ? shifts.get(parent) : undefined;
    if (outer === null) { shifts.set(el, null); continue; } // blendet mit dem umgebenden Element ein
    const dx = was ? was.rect.left - rect.left : 0, dy = was ? was.rect.top - rect.top : 0;
    if (enter || !was || Math.hypot(dx, dy) > FAR) {
      shifts.set(el, null);
      if (!near(rect)) continue;
      const delay = Math.min(entered++ * 25, 150);
      runs.set(el, el.animate([{ opacity: FAINT, translate: `0px ${enter || !was ? 10 : Math.sign(dy) * 24}px` }, { opacity: 1, translate: '0px 0px' }],
        { duration: ENTER_MS, delay, easing: GLIDE, fill: 'backwards' }));
      continue;
    }
    shifts.set(el, { dx, dy });
    const x = dx - (outer?.dx || 0), y = dy - (outer?.dy || 0);
    if ((Math.abs(x) + Math.abs(y) < 1 && was.opacity === 1) || !(near(rect) || near(was.rect))) continue;
    runs.set(el, el.animate([{ opacity: was.opacity, translate: `${x}px ${y}px` }, { opacity: 1, translate: '0px 0px' }], { duration: MOVE_MS, easing: GLIDE }));
  }
  if (!runs.size) return;
  _flips.set(container, runs);
  runs.forEach((a, el) => { a.onfinish = () => { runs.delete(el); }; });
}

// ── Auf- und Zuklappen ────────────────────────────────────────────────

const SIDES = ['height', 'paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth', 'marginTop', 'marginBottom'];
const FLAT = Object.fromEntries(SIDES.map(k => [k, '0px']));
const heights = el => { const cs = getComputedStyle(el); return Object.fromEntries(SIDES.map(k => [k, cs[k]])); };

/** Laufendes Klappen je Element. @type {WeakMap<any, () => void>} */
const _folds = new WeakMap();

/** Höhe samt Rändern von `from` nach `to`; `done` läuft nur, wenn nichts dazwischenkommt. */
function fold(el, from, to, done) {
  if (parseFloat(from.height) === parseFloat(to.height)) { done?.(); return; }
  el.classList.add('is-folding');
  const run = el.animate([from, to], { duration: FOLD_MS, easing: GLIDE, fill: 'both' });
  const stop = () => {
    if (_folds.get(el) !== stop) return;
    _folds.delete(el);
    el.classList.remove('is-folding');
    run.cancel();
  };
  _folds.set(el, stop);
  run.onfinish = () => { if (_folds.get(el) === stop) { done?.(); stop(); } };
  run.oncancel = stop;
}

/**
 * Auf- oder zuklappen. `hidden` gilt beim Öffnen sofort, beim Schließen erst am Ende.
 * @param {any} el
 * @param {boolean} open
 * @param {() => void} [done] nach dem Ende, nicht bei Unterbrechung
 */
export function expand(el, open, done) {
  if (!canAnimate(el) || !isVisible(el.parentElement)) {
    _folds.get(el)?.();
    el.hidden = !open;
    done?.();
    return;
  }
  const from = el.hidden ? FLAT : heights(el);
  _folds.get(el)?.();
  if (open) el.hidden = false;
  else if (el.hidden) { done?.(); return; }
  fold(el, from, open ? heights(el) : FLAT, () => { el.hidden = !open; done?.(); });
}

/**
 * Inhalt eines offenen Bereichs tauschen, seine Höhe gleitet mit.
 * @param {any} el
 * @param {() => void} change
 */
export function resize(el, change) {
  if (!canAnimate(el) || !isVisible(el)) { change(); return; }
  const from = heights(el);
  _folds.get(el)?.();
  change();
  fold(el, from, heights(el));
}
