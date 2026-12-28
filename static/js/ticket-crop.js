// ══════════════════════════════════════════════════════════════════════
// ticket-crop.js — Ticket aus dem Foto ausschneiden, Ecken zurechtschieben
//
// Die Suche ist ein Vorschlag und liegt manchmal daneben. Deshalb zeigt das
// Fenster immer Umriss und Ergebnis, bevor etwas gespeichert wird. Gerechnet
// wird im Worker auf dem Gerät, das ganze Foto verlässt es nicht.
// ══════════════════════════════════════════════════════════════════════

import { icon } from './icons.js';
import { decode, encodePhoto, fitSize, MAX_SIDE } from './image-resize.js';
import { isConvex, outline, SIDE_POINTS, WORK_SIDE } from './ticket-detect.js';
import { turnRight } from './ticket-warp.js';

/** @typedef {import('./ticket-detect.js').Point} Point */

const WORKER = '/static/js/ticket-scan-worker.js';
/** Mehr braucht das Ergebnis nicht; iOS begrenzt außerdem die Größe eines Canvas. */
const PHOTO_SIDE = 3000;
const PREVIEW_SIDE = 900;
/** Darunter ist die Suche oft falsch (gemessen an 144 Testfotos). */
const SURE = 1.1;
const CORNERS = ['oben links', 'oben rechts', 'unten rechts', 'unten links'];
const straight = () => CORNERS.map(() => new Array(SIDE_POINTS).fill(0));

/** @type {any} */ let _dialog = null;
/** @type {{run: (type: string, data?: any, transfer?: any[]) => Promise<any>, end: () => void}|null} */ let _scan = null;
/** @type {{w: number, h: number, corners: Point[], sides: number[][], follow: boolean, done: (result: Blob|'whole'|null) => void}|null} */
let _crop = null;
/** Steigt mit jeder Änderung; überholte Antworten des Workers fallen weg. */
let _change = 0;

const find = sel => _dialog.querySelector(sel);

/** Worker mit Antworten als Promise. */
function startScan() {
  const worker = new Worker(WORKER, { type: 'module' });
  /** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void}>} */
  const waiting = new Map();
  let next = 0;
  const fail = message => { waiting.forEach(w => w.reject(new Error(message))); waiting.clear(); };
  worker.onmessage = ({ data }) => {
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) call?.reject(new Error(data.error));
    else call?.resolve(data.result);
  };
  worker.onerror = e => { e.preventDefault(); fail('Worker'); };
  return {
    run: (type, data = {}, transfer = []) => new Promise((resolve, reject) => {
      waiting.set(++next, { resolve, reject });
      worker.postMessage({ id: next, type, ...data }, transfer);
    }),
    end: () => { worker.terminate(); fail('beendet'); },
  };
}

// ── Zeichnen ──────────────────────────────────────────────────────────

function drawOutline() {
  const { w, h, corners, sides, follow } = _crop;
  const points = outline(corners, follow ? sides : straight(), w, h);
  const path = `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}Z`;
  find('.tc-shade').setAttribute('d', `M0 0H${w}V${h}H0Z${path}`);
  find('.tc-line').setAttribute('d', path);
  _dialog.querySelectorAll('.tc-corner').forEach((el, i) => {
    el.style.left = `${corners[i][0] * 100}%`;
    el.style.top = `${corners[i][1] * 100}%`;
  });
}

function drawPixels(canvas, { data, w, h }) {
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').putImageData(new ImageData(data, w, h), 0, 0);
}

const flat = max => _scan.run('flatten', { corners: _crop.corners, sides: _crop.follow ? _crop.sides : null, max });

/** Umriss sofort, Ergebnis sobald es gerechnet ist. */
async function refresh() {
  drawOutline();
  const change = ++_change;
  try {
    const result = await flat(PREVIEW_SIDE);
    if (change === _change) drawPixels(find('.tc-result'), result);
  } catch { /* Fenster geschlossen */ }
}

/** Nach dem Verschieben einer Ecke den Kanten neu folgen. */
async function follow() {
  const change = ++_change;
  try {
    const sides = await _scan.run('follow', { corners: _crop.corners });
    if (change !== _change) return;
    _crop.sides = sides;
    refresh();
  } catch { /* Fenster geschlossen */ }
}

/** Lupe über dem Finger, auf der Seite, die er nicht verdeckt. @param {number} i Ecke, -1 blendet aus */
function drawLens(i) {
  const lens = find('.tc-lens'), photo = find('.tc-photo');
  lens.hidden = i < 0;
  if (i < 0) return;
  const [x, y] = _crop.corners[i], size = lens.width, span = photo.width / 9;
  lens.classList.toggle('is-right', x < 0.5);
  const g = lens.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, size, size);
  g.drawImage(photo, x * photo.width - span / 2, y * photo.height - span / 2, span, span, 0, 0, size, size);
  g.strokeStyle = '#e8ff47';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(size / 2, size * 0.3); g.lineTo(size / 2, size * 0.7);
  g.moveTo(size * 0.3, size / 2); g.lineTo(size * 0.7, size / 2);
  g.stroke();
}

// ── Bedienen ──────────────────────────────────────────────────────────

/** Ecke setzen, solange das Viereck eines bleibt. */
function moveCorner(i, x, y) {
  const corners = [..._crop.corners];
  corners[i] = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  if (!isConvex(corners.map(([a, b]) => [a * _crop.w, b * _crop.h]))) return;
  _crop.corners = corners;
  // Die beiden Seiten an dieser Ecke stimmen nicht mehr, bis die Kante neu verfolgt ist.
  _crop.sides = _crop.sides.map((s, k) => (k === i || k === (i + 3) % 4 ? new Array(SIDE_POINTS).fill(0) : s));
  _change++;
  drawOutline();
}

function wireCorner(el, i) {
  /** Abstand zwischen Finger und Ecke beim Anfassen. @type {number[]|null} */
  let grip = null;
  const at = e => {
    const box = find('.tc-stage').getBoundingClientRect();
    return [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height];
  };
  el.addEventListener('pointerdown', e => {
    if (!_crop) return;
    const [x, y] = at(e);
    grip = [_crop.corners[i][0] - x, _crop.corners[i][1] - y];
    el.setPointerCapture(e.pointerId);
    drawLens(i);
  });
  el.addEventListener('pointermove', e => {
    if (!grip || !_crop) return;
    const [x, y] = at(e);
    moveCorner(i, x + grip[0], y + grip[1]);
    drawLens(i);
  });
  for (const type of ['pointerup', 'pointercancel']) {
    el.addEventListener(type, () => { if (grip && _crop) { grip = null; drawLens(-1); follow(); } });
  }
  el.addEventListener('keydown', e => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || !_crop) return;
    e.preventDefault();
    const by = (e.shiftKey ? 20 : 4) / Math.max(_crop.w, _crop.h) * 2;
    moveCorner(i, _crop.corners[i][0] + step[0] * by, _crop.corners[i][1] + step[1] * by);
    drawLens(i);
    follow();
  });
  el.addEventListener('blur', () => drawLens(-1));
}

/** Fenster schließen und das Ergebnis melden. @param {Blob|'whole'|null} result */
function finish(result) {
  const crop = _crop;
  _crop = null;
  _change++;
  _scan?.end();
  _scan = null;
  if (_dialog.open) _dialog.close();
  crop?.done(result);
}

async function accept() {
  const button = find('[data-tc="accept"]');
  button.disabled = true;
  try {
    const canvas = document.createElement('canvas');
    drawPixels(canvas, await flat(MAX_SIDE.ticket));
    const blob = await encodePhoto(canvas);
    canvas.width = canvas.height = 0; // Speicher sofort freigeben (iOS)
    finish(blob || 'whole');
  } catch { if (_crop) finish('whole'); }
}

function create() {
  _dialog = document.createElement('dialog');
  _dialog.className = 'ticket-crop';
  _dialog.setAttribute('aria-labelledby', 'tc-title');
  _dialog.innerHTML = `<div class="tc-head">
      <h2 id="tc-title">Ticket ausschneiden</h2>
      <button class="btn-close" type="button" data-tc="cancel" aria-label="Abbrechen">${icon('x')}</button>
    </div>
    <p class="acc-hint tc-hint" role="status"></p>
    <div class="tc-area"><div class="tc-stage">
      <canvas class="tc-photo"></canvas>
      <svg class="tc-overlay" preserveAspectRatio="none" aria-hidden="true"><path class="tc-shade" fill-rule="evenodd"/><path class="tc-line"/></svg>
      ${CORNERS.map(name => `<button type="button" class="tc-corner" aria-label="Ecke ${name}, mit den Pfeiltasten verschieben"></button>`).join('')}
      <canvas class="tc-lens" width="240" height="240" hidden></canvas>
    </div></div>
    <div class="tc-foot">
      <div class="tc-preview"><canvas class="tc-result" role="img" aria-label="Ausgeschnittenes Ticket"></canvas></div>
      <div class="tc-tools">
        <button type="button" class="btn-sm" data-tc="turn">${icon('rotate-ccw')} Drehen</button>
        <label class="toggle-row push-row"><span>Knick und Biegung ausgleichen</span>
          <input type="checkbox" role="switch" class="sr-only" data-tc="follow"><span class="toggle-track"></span></label>
      </div>
      <div class="form-actions">
        <button type="button" class="btn-cancel" data-tc="whole">Ganzes Foto nehmen</button>
        <button type="button" class="btn-save" data-tc="accept">Übernehmen</button>
      </div>
    </div>`;
  document.body.append(_dialog);
  const actions = {
    cancel: () => finish(null),
    whole: () => finish('whole'),
    accept,
    turn: () => {
      _crop.corners = turnRight(_crop.corners);
      _crop.sides = turnRight(_crop.sides);
      refresh();
    },
  };
  _dialog.addEventListener('click', e => {
    const key = e.target.closest('button[data-tc]')?.dataset.tc;
    if (key && (_crop || key === 'cancel')) actions[key]();
  });
  find('[data-tc="follow"]').addEventListener('change', e => { if (_crop) { _crop.follow = e.target.checked; refresh(); } });
  _dialog.querySelectorAll('.tc-corner').forEach(wireCorner);
  _dialog.addEventListener('close', () => {
    _dialog.classList.remove('open');
    if (_crop) finish(null); // Escape
  });
}

/** @param {any} img @param {{w: number, h: number}} size */
function pixels(img, { w, h }) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, w, h);
  const { data } = g.getImageData(0, 0, w, h);
  canvas.width = canvas.height = 0;
  return { data, width: w, height: h };
}

/**
 * Ticket im Foto suchen, zeigen und ausschneiden lassen.
 * @param {Blob} file
 * @param {string} [count] z. B. „2 von 3“, wenn mehrere Fotos nacheinander kommen
 * @returns {Promise<Blob|'whole'|null>} Ausschnitt, `whole` für das ganze Foto oder `null` bei Abbruch
 */
export async function cropTicket(file, count = '') {
  let source;
  try { source = await decode(file); } catch { return 'whole'; } // Der Server sagt, was daran nicht stimmt.
  if (!source.w || !source.h) { source.close(); return 'whole'; }
  if (!_dialog) create();
  const { w, h } = source, hint = find('.tc-hint'), photo = find('.tc-photo');
  const buttons = _dialog.querySelectorAll('.tc-foot button, .tc-foot input');
  buttons.forEach(b => { b.disabled = true; });
  find('#tc-title').textContent = count ? `Ticket ausschneiden (${count})` : 'Ticket ausschneiden';
  hint.textContent = 'Ticket wird gesucht …';
  find('.tc-stage').style.setProperty('--ratio', String(w / h));
  find('.tc-overlay').setAttribute('viewBox', `0 0 ${w} ${h}`);
  const shown = fitSize(w, h, 1600);
  photo.width = shown.w;
  photo.height = shown.h;
  photo.getContext('2d').drawImage(source.img, 0, 0, shown.w, shown.h);
  find('.tc-result').width = 0;
  _dialog.classList.add('open', 'is-busy'); // `open` hält update.js zurück
  if (!_dialog.open) _dialog.showModal();

  /** @type {Promise<Blob|'whole'|null>} */
  const result = new Promise(resolve => {
    _crop = { w, h, corners: [], sides: straight(), follow: true, done: resolve };
  });
  const crop = _crop;
  try {
    _scan = startScan();
    const small = pixels(source.img, fitSize(w, h, WORK_SIDE)), large = pixels(source.img, fitSize(w, h, PHOTO_SIDE));
    source.close();
    const found = await _scan.run('detect', { small, large }, [large.data.buffer]);
    if (_crop !== crop) return result; // inzwischen abgebrochen
    crop.corners = found?.corners || [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
    crop.sides = found?.sides || straight();
    hint.textContent = !found || found.score < SURE
      ? 'Hier ist sich die App nicht sicher. Zieh die vier Punkte auf die Ecken des Tickets.'
      : 'Passt der Rahmen? Sonst zieh die Punkte auf die Ecken des Tickets.';
    find('[data-tc="follow"]').checked = true;
    buttons.forEach(b => { b.disabled = false; });
    _dialog.classList.remove('is-busy');
    refresh();
    find('[data-tc="accept"]').focus();
  } catch {
    if (_crop === crop) finish('whole'); // Browser ohne Modul-Worker: wie bisher
  }
  return result;
}
