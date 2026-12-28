// ══════════════════════════════════════════════════════════════════════
// schedule-editor.js — Spielplan von Hand oder aus einem Bild anlegen
//
// Die Texterkennung läuft im Browser (schedule-ocr.js), das Bild verlässt das
// Gerät nicht. Sie irrt sich auch unbemerkt, deshalb landet alles erst in dieser
// Liste neben dem Bild. Gespeichert wird nur mit „Speichern“.
// Tag und Bühne gelten je Gruppe: ein Lesefehler im Kopf einer Spalte ist damit
// für alle ihre Auftritte auf einmal korrigiert.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, fmtDateShort } from './utils.js';
import { openModal, closeModal, showAlert, showConfirm } from './ui.js';
import { apiCall, handleEventError, reloadEvents, replaceEvent } from './api.js';
import { canReadClipboard, readClipboardImage } from './artist-images.js';
import { icon } from './icons.js';
import { closeSchedule, openSchedule } from './schedule.js';
import { readScheduleImage } from './schedule-ocr.js';
import { parseSchedule } from './schedule-parse.js';
import { applyImport, daysOf, keepIds, minutes, missing, toClock } from './schedule-data.js';

const $ = id => document.getElementById(id);
/** Merkt sich je Gerät, dass die Texterkennung schon geladen ist. */
const LOADED_KEY = 'kp-schedule-ocr';
/** Darunter wurden Uhrzeiten im Test oft falsch gelesen, ohne dass es auffiel. */
const SMALL_SIDE = 1200, SMALL_SIDE_ONE_DAY = 800;
const MAX_DAYS = 14;

/** @typedef {{key: number, id?: string, day: string, stage: string, band: string, start: string, end: string, warn: string[]}} Row */

/**
 * Offener Entwurf; neu bei jedem Öffnen, damit ältere Ergebnisse verfallen.
 * @type {{eventId: string, rev: string, saved: any[], rows: Row[], dirty: boolean, found: Row[]|null,
 *   image: string, size: number, reading: AbortController|null, saving: boolean, opener: any}|null}
 */
let _draft = null;
let _nextKey = 0;

const row = (act, warn = []) => ({ key: ++_nextKey, day: '', stage: '', band: '', start: '', end: '', ...act, warn });

/** Entwurf öffnen. @param {string} eventId */
export function openScheduleEditor(eventId) {
  const ev = getEvent(eventId);
  if (!ev || ev.event_type !== 'festival') return;
  const saved = ev.schedule || [];
  _draft = {
    eventId, rev: ev.rev, saved, rows: saved.map(a => row(a)), dirty: false, found: null,
    image: '', size: 0, reading: null, saving: false, opener: document.activeElement,
  };
  $('schedule-editor-event').textContent = ev.name;
  $('schedule-paste').hidden = !canReadClipboard();
  $('schedule-image-box').hidden = true;
  setStatus('');
  draw();
  openModal('schedule-editor-modal');
  $('schedule-editor-close').focus();
}

/** Vom geöffneten Spielplan zum Bearbeiten wechseln. */
export function editSchedule() { openScheduleEditor(closeSchedule()); }

/** Schließen; mit ungespeicherten Änderungen erst nach Rückfrage. */
export function closeScheduleEditor() {
  if (!_draft || _draft.saving) return;
  /** @type {any} */ (document.activeElement)?.blur?.(); // übernimmt, was gerade getippt wird
  if (!_draft.dirty && !_draft.found) { discard(); return; }
  showConfirm('Deine Änderungen am Spielplan sind noch nicht gespeichert. Trotzdem schließen?', discard, 'Änderungen verwerfen');
}

function discard() {
  if (!_draft) return;
  const { opener, image, reading } = _draft;
  _draft = null;
  reading?.abort();
  if (image) URL.revokeObjectURL(image);
  $('schedule-image').removeAttribute('src');
  closeModal('schedule-editor-modal');
  if (opener?.isConnected) opener.focus({ preventScroll: true });
}

// ── Bild lesen ────────────────────────────────────────────────────────

function readBefore() {
  try { return !!localStorage.getItem(LOADED_KEY); } catch { return false; }
}

/** @param {string} text @param {number|null} [done] Anteil 0–1, `null` ohne Balken */
function setStatus(text, done = null) {
  if ($('schedule-status').textContent !== text) $('schedule-status').textContent = text;
  const bar = $('schedule-progress');
  bar.hidden = !_draft?.reading;
  if (done === null) bar.removeAttribute('value'); else bar.value = done;
  $('schedule-cancel').hidden = !_draft?.reading;
  document.querySelectorAll('.schedule-pick-image button').forEach((/** @type {any} */ b) => { b.disabled = !!_draft?.reading; });
}

/** @param {HTMLInputElement} input */
export function pickScheduleImage(input) {
  const [file] = input.files;
  input.value = '';
  if (file) readImage(file);
}

export async function pasteScheduleImage() {
  const file = await readClipboardImage();
  if (file) readImage(file);
}

export function cancelScheduleImage() { _draft?.reading?.abort(); }

const STEPS = { load: 'Texterkennung wird geladen …', detect: 'Text wird gesucht …', read: 'Text wird gelesen …' };

/** @param {Blob} file */
async function readImage(file) {
  const draft = _draft;
  if (!draft || draft.reading || draft.saving) return;
  const reading = new AbortController();
  draft.reading = reading;
  draft.found = null;
  showImage(draft, file);
  draw();
  setStatus(STEPS.load);
  let message;
  try {
    const lines = await readScheduleImage(file, {
      signal: reading.signal,
      onProgress: ({ step, done, total }) => {
        if (_draft === draft && !reading.signal.aborted) setStatus(STEPS[step] || STEPS.read, total ? done / total : null);
      },
    });
    if (_draft !== draft) return;
    try { localStorage.setItem(LOADED_KEY, '1'); } catch { /* der Hinweis erscheint noch einmal */ }
    const ev = getEvent(draft.eventId);
    const names = [...(ev?.bands_to_watch || []), ...state.artists.map(a => a.name)].filter(Boolean);
    message = takeOver(draft, parseSchedule(lines, { start: ev?.date || '', end: ev?.end_date || ev?.date || '', names }));
  } catch (err) {
    if (_draft !== draft) return;
    message = reading.signal.aborted ? 'Abgebrochen.' : err.message || 'Das Bild konnte nicht gelesen werden.';
  }
  draft.reading = null;
  setStatus(message);
  draw();
}

function showImage(draft, file) {
  if (draft.image) URL.revokeObjectURL(draft.image);
  draft.image = URL.createObjectURL(file);
  draft.size = 0;
  const img = $('schedule-image');
  img.onload = () => { if (_draft === draft) { draft.size = Math.max(img.naturalWidth, img.naturalHeight); drawHints(); } };
  img.src = draft.image;
  $('schedule-image-box').hidden = false;
  zoom(false);
}

/** Erkannte Auftritte übernehmen oder erst fragen, wenn es für die Tage schon welche gibt. */
function takeOver(draft, acts) {
  if (!acts.length) return 'Im Bild wurden keine Auftritte mit Uhrzeiten gefunden. Du kannst sie von Hand eintragen.';
  const found = acts.map(({ warn, ...act }) => row(act, warn));
  const days = new Set(found.map(a => a.day));
  if (draft.rows.some(r => days.has(r.day))) {
    draft.found = found;
    return `${count(found.length)} erkannt. Für ${days.size === 1 ? 'diesen Tag' : 'einige dieser Tage'} gibt es schon einen Plan.`;
  }
  draft.rows = applyImport(draft.rows, found, 'add');
  draft.dirty = true;
  return `${count(found.length)} erkannt.`;
}

const count = n => `${n} ${n === 1 ? 'Auftritt' : 'Auftritte'}`;

function zoom(on) {
  $('schedule-image-frame').classList.toggle('is-zoomed', on);
  const btn = $('schedule-zoom');
  btn.textContent = on ? 'Verkleinern' : 'Vergrößern';
  btn.setAttribute('aria-pressed', String(on));
}

export function zoomScheduleImage() { zoom(!$('schedule-image-frame').classList.contains('is-zoomed')); }

// ── Liste ─────────────────────────────────────────────────────────────

const groupKey = r => JSON.stringify([r.day, r.stage]);

/** Gruppen nach Tag, darin in der Reihenfolge des Plans; ohne Tag zuerst. */
function groups(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(groupKey(r))) map.set(groupKey(r), []);
    map.get(groupKey(r)).push(r);
  }
  return [...map.values()].sort((a, b) => a[0].day.localeCompare(b[0].day));
}

/** Tage zur Auswahl: die des Festivals und alle, die schon vorkommen. */
function dayOptions(ev, rows) {
  const days = new Set(daysOf(rows).filter(Boolean));
  if (ev?.date) {
    const d = new Date(`${ev.date}T12:00:00Z`);
    for (let i = 0; i < MAX_DAYS; i++, d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10);
      if (i && day > (ev.end_date || ev.date)) break;
      days.add(day);
    }
  }
  return [...days].sort();
}

function draw() {
  if (!_draft) return;
  const ev = getEvent(_draft.eventId);
  const focus = /** @type {any} */ (document.activeElement)?.dataset || {};
  const days = dayOptions(ev, _draft.rows);
  $('schedule-groups').innerHTML = groups(_draft.rows).map(list => groupHtml(list, days)).join('')
    || (_draft.reading ? '' : '<p class="acc-hint">Noch keine Auftritte. Wähle ein Bild des Zeitplans oder trage sie von Hand ein.</p>');
  $('schedule-choice').hidden = !_draft.found;
  $('schedule-clear').hidden = !_draft.rows.length;
  drawHints();
  if (focus.field) field(Number(focus.key), focus.field)?.focus({ preventScroll: true });
}

const field = (key, name) => /** @type {any} */ (document.querySelector(`#schedule-groups [data-key="${key}"][data-field="${name}"]`));

function groupHtml(list, days) {
  const [{ key, day, stage }] = list;
  const name = `${day ? fmtDateShort(day, { weekday: true }) : 'Tag offen'}, ${stage || 'Bühne offen'}`;
  const dayField = days.length
    ? `<select data-key="${key}" data-field="day" aria-label="${esc(`Tag für ${name}`)}">${day ? '' : '<option value="">Tag wählen</option>'}${days.map(d => `<option value="${esc(d)}"${d === day ? ' selected' : ''}>${esc(fmtDateShort(d, { weekday: true }))}</option>`).join('')}</select>`
    : `<input type="date" data-key="${key}" data-field="day" value="${esc(day)}" aria-label="${esc(`Tag für ${name}`)}">`;
  return `<fieldset class="schedule-group"><legend class="sr-only">${esc(name)}</legend>
    <div class="schedule-group-head">${dayField}
      <input type="text" data-key="${key}" data-field="stage" value="${esc(stage)}" maxlength="300" placeholder="Bühne" aria-label="${esc(`Bühne für ${name}`)}" autocomplete="off"></div>
    ${[...list].sort((a, b) => (minutes(a.start) ?? 0) - (minutes(b.start) ?? 0)).map(rowHtml).join('')}
    <button type="button" class="btn-sm" data-do="add" data-key="${key}">${icon('plus')} Auftritt</button>
  </fieldset>`;
}

function rowHtml(r) {
  const name = r.band || 'neuer Auftritt';
  // Kein type="time": Das zeigt je nach Sprache des Browsers 05:00 PM statt der Zeit im Bild.
  const input = (f, label, extra) => `<input type="text" data-key="${r.key}" data-field="${f}" value="${esc(r[f])}" aria-label="${esc(`${label}: ${name}`)}" ${extra} autocomplete="off"${r.warn.length ? ` aria-describedby="schedule-warn-${r.key}"` : ''}>`;
  const time = 'inputmode="numeric" maxlength="7" placeholder="--:--"';
  return `<div class="schedule-row${r.warn.length ? ' is-warn' : ''}">
    ${input('band', 'Band', 'maxlength="300" placeholder="Band"')}
    <span class="schedule-times">${input('start', 'Beginn', time)}<span aria-hidden="true">–</span>${input('end', 'Ende', time)}</span>
    <button type="button" class="btn-icon delete" data-do="remove" data-key="${r.key}" aria-label="${esc(`Entfernen: ${name}`)}" title="Entfernen">${icon('trash-2')}</button>
    ${r.warn.length ? `<span class="schedule-warn"><span id="schedule-warn-${r.key}">Bitte prüfen: ${esc(r.warn.join(', '))}</span>
      <button type="button" class="btn-sm" data-do="ok" data-key="${r.key}" aria-label="${esc(`Stimmt so: ${name}`)}">${icon('check')} Stimmt so</button></span>` : ''}
  </div>`;
}

function drawHints() {
  if (!_draft) return;
  const { rows, image, size, found, reading } = _draft;
  const open = rows.filter(r => r.warn.length).length;
  $('schedule-review').hidden = !image || !rows.length || !!found || !!reading;
  $('schedule-review-text').textContent = [
    open ? `${open === 1 ? 'Eine Stelle ist' : `${open} Stellen sind`} unsicher.` : '',
    'Vergleiche alles mit dem Bild: Auch ohne Hinweis kann eine Uhrzeit falsch gelesen sein oder ein Auftritt fehlen.',
  ].filter(Boolean).join(' ');
  $('schedule-next').hidden = !open;
  const days = daysOf(found || rows).length;
  $('schedule-small').hidden = !size || size >= (days > 1 ? SMALL_SIDE : SMALL_SIDE_ONE_DAY);
  $('schedule-first').hidden = readBefore();
}

/** Eingaben übernehmen. Tag und Bühne gelten für die ganze Gruppe. @param {any} e */
export function scheduleEdited(e) {
  const { key, field: name } = e.target.dataset;
  const target = _draft?.rows.find(r => r.key === Number(key));
  if (!target || !name) return;
  const value = ['start', 'end'].includes(name) ? toClock(e.target.value) : e.target.value;
  e.target.value = value;
  if (target[name] === value) return;
  _draft.dirty = true;
  if (name === 'day' || name === 'stage') {
    const group = groupKey(target);
    const rows = _draft.rows.filter(r => groupKey(r) === group);
    const before = groups(_draft.rows).length;
    rows.forEach(r => { r[name] = value; });
    if (name === 'day' || groups(_draft.rows).length < before) draw();
    return;
  }
  target[name] = value;
  target.warn = [];
  // Nicht neu zeichnen: Ein Klick, der das Feld verlässt, träfe sonst ins Leere.
  const el = e.target.closest('.schedule-row');
  el.classList.remove('is-warn');
  el.querySelector('.schedule-warn')?.remove();
  drawHints();
}

/** Alle Knöpfe des Entwurfs. @param {any} e */
export function scheduleEditorClick(e) {
  const btn = e.target.closest('button[data-do]');
  if (!btn || !_draft) return;
  const action = btn.dataset.do;
  const target = _draft.rows.find(r => r.key === Number(btn.dataset.key));
  if (action === 'next') { nextWarning(); return; }
  if (action === 'clear') {
    showConfirm(`Alle ${_draft.rows.length} Auftritte aus der Liste entfernen?`, () => { if (_draft) { _draft.rows = []; _draft.dirty = true; draw(); } }, 'Liste leeren');
    return;
  }
  if (action === 'replace' || action === 'add-missing') {
    _draft.rows = applyImport(_draft.rows, _draft.found, action === 'replace' ? 'replace' : 'add');
    _draft.dirty = true;
  }
  if (['replace', 'add-missing', 'dismiss'].includes(action)) {
    _draft.found = null;
    setStatus('');
    draw();
    $('schedule-pick').focus();
    return;
  }
  if (action === 'ok') { target.warn = []; draw(); field(target.key, 'band')?.focus(); return; }
  _draft.dirty = true;
  if (action === 'remove') {
    const all = [...document.querySelectorAll('#schedule-groups [data-do="remove"]')];
    const at = all.indexOf(btn);
    _draft.rows = _draft.rows.filter(r => r !== target);
    draw();
    const rest = /** @type {any[]} */ ([...document.querySelectorAll('#schedule-groups [data-do="remove"]')]);
    (rest[Math.min(at, rest.length - 1)] || $('schedule-new')).focus();
    return;
  }
  // „Auftritt“ in einer Gruppe oder „Bühne hinzufügen“ für eine neue.
  const days = dayOptions(getEvent(_draft.eventId), _draft.rows);
  const added = row(target ? { day: target.day, stage: target.stage } : { day: _draft.rows.at(-1)?.day || days[0] || '' });
  _draft.rows.push(added);
  draw();
  field(added.key, target ? 'band' : 'stage')?.focus();
}

function nextWarning() {
  const inputs = /** @type {any[]} */ ([...document.querySelectorAll('#schedule-groups .is-warn [data-field="band"]')]);
  const at = inputs.findIndex(i => i.closest('.schedule-row').contains(document.activeElement));
  const next = inputs[(at + 1) % inputs.length];
  next?.focus({ preventScroll: true });
  next?.scrollIntoView?.({ block: 'center' });
}

// ── Speichern ─────────────────────────────────────────────────────────

/** Leere Zeilen fallen weg; bei unvollständigen geht es zur ersten Lücke. */
export async function saveSchedule() {
  const draft = _draft;
  if (!draft || draft.saving || draft.reading) return;
  if (draft.found) { showAlert('Entscheide zuerst, was mit den erkannten Auftritten passieren soll.'); return; }
  const rows = draft.rows.filter(r => r.band.trim() || r.start || r.end);
  const bad = rows.find(r => missing(r).length);
  if (bad) {
    const [first] = missing(bad);
    showAlert(`Bei ${bad.band.trim() ? `„${bad.band.trim()}“` : 'einem Auftritt'} fehlt oder stimmt nicht: ${missing(bad).join(', ')}.`);
    const name = { Band: 'band', Tag: 'day', Beginn: 'start', Ende: 'end' }[first];
    // Der Tag steht nur einmal im Kopf der Gruppe.
    const target = name === 'day' ? draft.rows.find(r => groupKey(r) === groupKey(bad)) : bad;
    field(target.key, name)?.scrollIntoView?.({ block: 'center' });
    field(target.key, name)?.focus({ preventScroll: true });
    return;
  }
  const order = groups(rows).flat();
  const schedule = keepIds(order.map(({ key, warn, ...act }) => ({ ...act, band: act.band.trim(), stage: act.stage.trim() })), draft.saved);
  draft.saving = true;
  $('schedule-save').disabled = true;
  try {
    replaceEvent(await send(draft, schedule));
  } catch (err) {
    draft.saving = false;
    await handleEventError(err, err.status === 409 ? 'Deine Eingaben sind noch da: Speicherst du erneut, ersetzen sie den neuen Spielplan.' : '');
    const ev = getEvent(draft.eventId);
    if (_draft !== draft) return;
    if (!ev) { discard(); return; }
    draft.rev = ev.rev;
    draft.saved = ev.schedule || [];
    return;
  } finally {
    $('schedule-save').disabled = false;
  }
  draft.saving = false;
  if (_draft === draft) discard();
  window.dispatchEvent(new CustomEvent('datachange'));
  if (schedule.length) openSchedule(draft.eventId);
}

/** Hat jemand nur etwas anderes am Event geändert, ist das kein Konflikt. */
async function send(draft, schedule) {
  const put = rev => apiCall(`/api/events/${encodeURIComponent(draft.eventId)}`, 'PUT', { rev, schedule });
  try {
    return await put(draft.rev);
  } catch (err) {
    if (err.status !== 409) throw err;
    await reloadEvents();
    const ev = getEvent(draft.eventId);
    if (!ev || JSON.stringify(ev.schedule || []) !== JSON.stringify(draft.saved)) throw err;
    return put(ev.rev);
  }
}

document.addEventListener('paste', e => {
  if (!_draft) return;
  const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
  if (!file) return;
  e.preventDefault();
  readImage(file);
});
