// ══════════════════════════════════════════════════════════════════════
// setlists.js — Setlists je Termin in der Detailansicht (setlist.fm)
//
// list.js baut mit setlistsHtml() nur Knopf und leeren Bereich ein. Zustand
// und Ergebnisse liegen hier und werden nach jedem Neuzeichnen der
// Detailansicht mit drawSetlists() wieder eingesetzt. Sie gelten nur für den
// geöffneten Stand eines Events (id + rev). Regeln: plans/setlists.md.
// Alle Texte der Antwort sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, safeUrl } from './utils.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { showAlert } from './ui.js';
import { expand, resize } from './motion.js';
import { openSetlistPlayer } from './setlist-player.js';

const FESTIVAL_MINUTES = [30, 45, 60, 90];
const SLOTS = { headliner: 'Headliner', main_support: 'Haupt-Support', opener: 'Opener', festival: 'Festival' };

/**
 * Stand eines Termins; `request` kennzeichnet die jüngste Anfrage.
 * @typedef {{open: boolean, minutes: number|null, acts: any[]|null, error: string, request: object|null}} Entry
 */
let _eventKey = '';
let _eventId = '';
/** @type {Map<string, Entry>} Schlüssel: Termin-ID, beim Festival leer */
let _entries = new Map();
/** @type {WeakMap<Element, string>} zuletzt gezeichneter Inhalt; schont Fokus und offene Auswahl */
const _drawn = new WeakMap();

/**
 * Knopf und leerer Bereich für einen Termin; ohne API-Key entfällt beides.
 * @param {string} [concertId] fehlt beim Festival
 */
export function setlistsHtml(concertId = '') {
  if (!state.features.setlists) return '';
  const bodyId = esc('setlists-' + (concertId || 'festival'));
  return `<div class="setlists" data-setlists="${esc(concertId)}" onclick="setlistClick(event)">
    <button type="button" class="btn-sm" data-setlist-action="toggle" aria-expanded="false" aria-controls="${bodyId}">${icon('music')} Setlists ${icon('chevron-right', { cls: 'setlists-chevron' })}</button>
    <div class="setlists-body" id="${bodyId}" hidden></div>
  </div>`;
}

/** Zustand in die Detailansicht einsetzen; bei anderem Event oder Stand neu beginnen. @param {any} ev */
export function drawSetlists(ev) {
  const key = JSON.stringify([ev.id, ev.rev]);
  if (key !== _eventKey) {
    clearSetlists();
    _eventKey = key;
    _eventId = ev.id;
  }
  draw();
}

/** Alles vergessen (Detailansicht geschlossen); laufende Antworten verfallen. */
export function clearSetlists() {
  _eventKey = _eventId = '';
  _entries = new Map();
}

/** @param {boolean} [moves] Auf- und Zuklappen zeigen; nicht nach dem Neuzeichnen der Detailansicht */
function draw(moves = false) {
  for (const box of document.querySelectorAll('#detail-panel [data-setlists]')) {
    const entry = _entries.get(box.dataset.setlists);
    const html = entry?.open ? bodyHtml(entry) : '';
    if (html === (_drawn.get(box) ?? '')) continue;
    _drawn.set(box, html);
    const toggle = box.querySelector('[data-setlist-action="toggle"]');
    const body = box.querySelector('.setlists-body');
    const hadFocus = body.contains(document.activeElement);
    if (!moves) { body.hidden = !html; body.innerHTML = html; }
    else if (!html) expand(body, false, () => { body.innerHTML = ''; });
    else if (body.hidden || toggle.getAttribute('aria-expanded') === 'false') { body.innerHTML = html; expand(body, true); }
    else resize(body, () => { body.innerHTML = html; });
    toggle.setAttribute('aria-expanded', String(!!html));
    if (hadFocus) (body.querySelector('[aria-pressed="true"]') || toggle).focus({ preventScroll: true });
  }
}

/** Alle Klicks im Setlist-Bereich eines Termins. @param {any} e */
export function setlistClick(e) {
  const btn = e.target.closest('[data-setlist-action]');
  if (!btn) return;
  const concertId = btn.closest('[data-setlists]').dataset.setlists;
  let entry = _entries.get(concertId);
  if (!entry) {
    entry = { open: false, minutes: concertId ? null : 45, acts: null, error: '', request: null };
    _entries.set(concertId, entry);
  }
  switch (btn.dataset.setlistAction) {
    case 'toggle':
      entry.open = !entry.open;
      if (entry.open && !entry.acts && !entry.request) load(concertId, entry);
      else draw(true);
      break;
    case 'minutes':
      entry.minutes = Number(btn.dataset.minutes);
      load(concertId, entry);
      break;
    case 'retry':
      load(concertId, entry);
      break;
    case 'choose':
      chooseBand(btn);
      break;
    case 'listen': {
      const act = entry.acts?.[Number(btn.dataset.act)];
      if (act) openSetlistPlayer(act);
      break;
    }
  }
}

/** @param {string} concertId @param {Entry} entry */
async function load(concertId, entry) {
  const request = entry.request = {};
  entry.acts = null;
  entry.error = '';
  draw(true);
  const query = concertId ? { concert_id: concertId } : { minutes: String(entry.minutes) };
  let acts = null, error = '';
  try {
    acts = (await apiCall(`/api/events/${encodeURIComponent(_eventId)}/setlists?${new URLSearchParams(query)}`)).acts;
  } catch (err) { error = err.message; }
  // Inzwischen geschlossen, anderes Event oder neuere Anfrage: verwerfen.
  if (_entries.get(concertId) !== entry || entry.request !== request) return;
  Object.assign(entry, { acts, error, request: null });
  draw(true);
}

/** Gemeinte Band speichern und alle geladenen Termine neu holen: sie kann überall mitspielen. */
async function chooseBand(btn) {
  const entries = _entries;
  btn.disabled = true;
  try {
    await apiCall(`/api/artists/${encodeURIComponent(btn.dataset.artist)}/setlistfm`, 'PUT', { mbid: btn.dataset.mbid });
  } catch (err) {
    btn.disabled = false;
    showAlert(err.message, 'Fehler');
    return;
  }
  if (entries !== _entries) return;
  for (const [concertId, entry] of entries) {
    if (entry.open) load(concertId, entry);
    else Object.assign(entry, { acts: null, request: null });
  }
}

// ── Darstellung ───────────────────────────────────────────────────────

/** @param {Entry} entry */
function bodyHtml(entry) {
  const minutes = entry.minutes === null ? '' : `<div class="setlist-minutes" role="group" aria-label="Angenommene Spielzeit">
    <span>Spielzeit</span>
    ${FESTIVAL_MINUTES.map(m => `<button type="button" class="btn-sm" data-setlist-action="minutes" data-minutes="${m}" aria-pressed="${m === entry.minutes}">${m} min</button>`).join('')}
  </div>`;
  return minutes + resultHtml(entry);
}

/** @param {Entry} entry */
function resultHtml({ acts, error }) {
  if (error) {
    return `<div class="setlist-info" role="alert">${esc(error)} ${RETRY}</div>`;
  }
  if (!acts) {
    return '<div class="setlist-info" role="status">Setlists werden gesucht … Beim ersten Mal kann das einen Moment dauern.</div>';
  }
  if (!acts.length) return '<div class="setlist-info">Keine Bands eingetragen.</div>';
  return `<div class="setlist-acts">${acts.map(actHtml).join('')}</div>`;
}

const RETRY = '<button type="button" class="btn-sm" data-setlist-action="retry">Erneut versuchen</button>';

/** Abschnitt einer Band. @param {any} act @param {number} index */
function actHtml(act, index) {
  const slot = [SLOTS[act.slot], act.target_minutes && `ca. ${Number(act.target_minutes)} min`].filter(Boolean).join(' · ');
  const songs = act.songs || [];
  const main = songs.filter(s => !s.encore);
  const encore = songs.filter(s => s.encore);
  const list = (items, start) => items.length
    ? `<ol class="setlist-songs" start="${start}">${items.map(s => songHtml(s, act.based_on)).join('')}</ol>` : '';
  const choices = act.choices || [];
  const ambiguous = act.source === 'ambiguous';
  return `<section class="setlist-act">
    <h4 class="setlist-name">${esc(act.name)}</h4>
    <div class="setlist-slot">${slot}</div>
    <div class="setlist-info">${sourceHtml(act)}</div>
    ${ambiguous ? choicesHtml(act) : ''}
    ${songs.length && state.features.setlist_videos ? `<button type="button" class="btn-sm setlist-listen" data-setlist-action="listen" data-act="${index}" aria-label="${esc(`Setlist von ${act.name} anhören`)}">${icon('play')} Anhören</button>` : ''}
    ${list(main, 1)}
    ${encore.length ? `<div class="setlist-encore">Zugabe</div>${list(encore, main.length + 1)}` : ''}
    <div class="setlist-foot">
      <a href="${esc(safeUrl(act.url) || 'https://www.setlist.fm/')}" target="_blank" rel="noopener">${act.source === 'none' ? 'Auf setlist.fm suchen' : 'Quelle: setlist.fm'}</a>
      ${!ambiguous && choices.length > 1 ? `<details><summary>Andere Band?</summary>${choicesHtml(act)}</details>` : ''}
    </div>
  </section>`;
}

/** Herkunft und Länge in einer Zeile. */
function sourceHtml(act) {
  const n = Number(act.based_on);
  const text = {
    played: 'Gespielt',
    tour: `Von dieser Tour (${n === 1 ? '1 Konzert' : `${n} Konzerte`})`,
    recent: 'Geschätzt aus den letzten Touren',
    none: 'Keine Setlists gefunden',
    ambiguous: 'Mehrere Bands heißen so. Welche ist gemeint?',
  }[act.source];
  if (!text) return `Konnte nicht geladen werden. ${RETRY}`;
  const count = act.songs?.length;
  return [
    text + (act.shortened ? `, auf ${Number(act.target_minutes)} min gekürzt` : ''),
    count && (count === 1 ? '1 Song' : `${count} Songs`),
    count && act.estimated_minutes && `Länge ca.&nbsp;${Number(act.estimated_minutes)}&nbsp;min`,
  ].filter(Boolean).join(' · ');
}

function songHtml(song, basedOn) {
  const maybe = song.share != null && song.share < 0.5;
  const notes = [
    song.cover && `Cover von ${esc(song.cover)}`,
    song.count != null && `${Number(song.count)} von ${Number(basedOn)}`,
    maybe && 'vielleicht',
  ].filter(Boolean).join(' · ');
  return `<li${maybe ? ' class="is-maybe"' : ''}>${esc(song.name)}${notes ? ` <span class="setlist-note">${notes}</span>` : ''}</li>`;
}

/** Gleichnamige Bands zur Auswahl; ohne Katalogeintrag lässt sie sich nicht speichern. */
export function choicesHtml(act) {
  const items = (act.choices || []).map(c => {
    const label = `<span>${esc(c.name)}</span>${c.disambiguation ? `<span class="setlist-note">${esc(c.disambiguation)}</span>` : ''}`;
    return act.artist_id
      ? `<button type="button" class="btn-sm" data-setlist-action="choose" data-artist="${esc(act.artist_id)}" data-mbid="${esc(c.mbid)}">${label}</button>`
      : `<div>${label}</div>`;
  }).join('');
  return `<div class="setlist-choices">${items}
    <div class="setlist-note">${act.artist_id ? 'Die Auswahl gilt für alle Konten.' : 'Die Band fehlt im Katalog, deshalb lässt sich die Auswahl nicht speichern.'}</div></div>`;
}
