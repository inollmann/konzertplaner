// ══════════════════════════════════════════════════════════════════════
// songs.js — „Song des Monats“ oben im Tab „Freunde“ (plans/song-des-monats.md)
//
// Gewählt wird für den nächsten Monat, änderbar bis zum Stichtag. Welcher Monat
// gerade läuft, sagt allein der Server, nie die Uhr des Geräts.
// Der Player lädt erst nach einem Klick, vorher geht nichts an Google, und es
// spielt immer nur ein Video. Beim Neuzeichnen bleibt ein laufendes Video samt
// Karte im Dokument: schon ein Verschieben würde den iframe neu laden.
// Alle Texte der Antworten sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, safeUrl, fmtMonthHeader } from './utils.js';
import { openModal, closeModal, showAlert, showConfirm } from './ui.js';
import { apiCall } from './api.js';
import { avatarHtml } from './avatar.js';
import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const VIDEO_ID = /^[\w-]{11}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Gewählter Monat (`YYYY-MM`), leer = der laufende. */
let _month = '';
/** Letzte Antwort von `/api/songs`. */
let _data = /** @type {any} */ (null);
let _error = '';
/** Jüngste Abfrage; ältere Antworten verfallen. */
let _request = /** @type {object|null} */ (null);
let _loading = Promise.resolve();
/** Element mit dem laufenden Video. */
let _player = /** @type {any} */ (null);
/** Offenes Auswahl-Fenster; `search` ist die jüngste Suche, ältere verfallen. */
let _picker = /** @type {{month: string, search: object|null, saving: boolean}|null} */ (null);
/** Gezeichneter Inhalt je Karte. */
const _html = new WeakMap();

const monthName = month => fmtMonthHeader(`${month}-01`);
/** Nur der Name des Monats: `Februar`. @param {string} month */
export const monthOnly = month => monthName(month).split(' ')[0];
/** Letzter Tag vor einem Monat, bis dahin ist sein Song änderbar: `31. Januar`. @param {string} month */
export function songDeadline(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m - 1, 0).toLocaleDateString('de-DE', { day: 'numeric', month: 'long' });
}
const deadlineText = month => `Bis ${songDeadline(month)} änderbar. Deine Freunde sehen ihn ab 1. ${monthOnly(month)}.`;
const videoId = v => (VIDEO_ID.test(String(v ?? '')) ? String(v) : '');
const songName = s => `${s.artist} – ${s.title}`;
const searchUrl = s => safeUrl(s.search_url) || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${s.artist} ${s.title}`)}`;

/**
 * Nächster Monat mit Songs in eine Richtung, leer am Ende; der laufende ist immer dabei und der letzte.
 * @param {string[]} months @param {string} current @param {string} from @param {number} dir -1 = älter, 1 = neuer
 * @returns {string}
 */
export function neighbourMonth(months, current, from, dir) {
  const all = [...months.filter(m => MONTH.test(m) && m < current), current].sort();
  return (dir < 0 ? all.filter(m => m < from).pop() : all.find(m => m > from)) || '';
}

/** Länge als `4:05` oder `1:02:03`. @param {any} seconds */
export function fmtDuration(seconds) {
  const s = Math.round(Number(seconds));
  if (!(s > 0)) return '';
  const two = n => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

// ── Player ────────────────────────────────────────────────────────────

/** Platz für ein Video, zunächst nur mit Knopf. */
function playerHtml(id, title, label = 'Abspielen') {
  return `<div class="song-player" data-video="${esc(id)}" data-title="${esc(title)}" data-label="${label}">${playButton(title, label)}</div>`;
}

const playButton = (title, label) =>
  `<button type="button" class="btn-sm" data-song-action="play" aria-label="${esc(`${label}: ${title}`)}">${icon('play')} ${label}</button>`;

function play(host) {
  stopSong();
  const { video, title } = host.dataset;
  if (!videoId(video)) return;
  _player = host;
  host.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${esc(video)}?autoplay=1" title="${esc(title)}"
    referrerpolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
  host.firstElementChild.focus({ preventScroll: true });
}

/** Laufendes Video beenden. */
export function stopSong() {
  if (_player) _player.innerHTML = playButton(_player.dataset.title, _player.dataset.label);
  _player = null;
}

window.addEventListener('tabchange', (/** @type {CustomEvent} */ e) => {
  if (e.detail === 'friends') return;
  stopSong();
  _month = '';
});

// ── Bereich im Tab „Freunde“ ──────────────────────────────────────────

/** Songs des gewählten Monats laden und zeichnen; endet erst mit der jüngsten Abfrage. */
export function renderSongs() { return _loading = load(); }

async function load() {
  const section = $('friends-songs');
  if (!section) return;
  section.hidden = !state.features.songs;
  if (section.hidden) return;
  const request = _request = {};
  _error = '';
  draw();
  try {
    const data = await apiCall(`/api/songs${_month ? `?month=${_month}` : ''}`);
    if (_request !== request) return _loading;
    _data = data;
    // Wer den laufenden Monat sieht, wandert beim Monatswechsel mit.
    if (_month === data.current) _month = '';
  } catch (err) {
    if (_request !== request) return _loading;
    _error = err.message;
  }
  draw();
}

/** Bereich mit einem bestimmten Monat zeigen, z. B. aus einer Benachrichtigung; leer = der laufende. @param {string} month */
export async function openSongs(month) {
  _month = MONTH.test(month) ? month : '';
  await renderSongs();
  $('friends-songs').scrollIntoView?.({ block: 'nearest' });
}

/** Bereich und gleich das Auswahl-Fenster für den nächsten Monat öffnen. */
export async function openNextSong() {
  await openSongs('');
  if (_data && !_error && !_picker && state.currentTab === 'friends') openSongModal(_data.next.month, _data.next.song);
}

const shownMonth = () => _month || _data?.current || '';

function draw() {
  const month = shownMonth();
  $('songs-month').textContent = month && monthName(month);
  for (const dir of [-1, 1]) {
    const btn = $(dir < 0 ? 'songs-prev' : 'songs-next');
    btn.dataset.month = _data ? neighbourMonth(_data.months, _data.current, month, dir) : '';
    btn.setAttribute('aria-disabled', String(!btn.dataset.month));
  }
  syncCards($('songs-grid'), cards(month));
}

/** @returns {{key: string, html: string}[]} */
function cards(month) {
  if (!_data || _data.month !== month) {
    return [{ key: 'info', html: _error
      ? `<p class="songs-info">${esc(_error)} <button type="button" class="btn-sm" data-song-action="retry">Erneut versuchen</button></p>`
      : '<p class="songs-info">Lade Songs …</p>' }];
  }
  const { current, next, can_start, mine, friends } = _data;
  // Der Monat im Schlüssel hält ein laufendes Video auch über den Monatswechsel.
  const own = (m, song) => `own|${m}|${song?.video_id}`;
  const out = [];
  if (month === current) {
    out.push({ key: own(next.month, next.song), html: nextHtml(next) });
    if (can_start) out.push({ key: 'start', html: startHtml(current) });
  }
  if (mine) out.push({ key: own(month, mine), html: cardHtml(mine, month) });
  out.push(...friends.map(s => ({ key: `${s.person?.id}|${s.video_id}`, html: cardHtml(s) })));
  if (!friends.length) {
    out.push({ key: 'info', html: `<p class="songs-info">${mine || month === current
      ? `Von deinen Freunden gibt es für ${monthOnly(month)} keinen Song.` : 'In diesem Monat hat niemand einen Song gewählt.'}</p>` });
  }
  return out;
}

/** Nur geänderte Karten ersetzen; ein laufendes Video bleibt stehen, solange es seine Karte noch gibt. */
function syncCards(grid, wanted) {
  const old = new Map([...grid.children].map(el => [el.dataset.key, el]));
  const playing = [...grid.children].find(el => _player && el.contains(_player));
  const nodes = wanted.map(({ key, html }) => {
    const known = old.get(key);
    if (known && _html.get(known) === html) return known;
    const box = document.createElement('div');
    box.innerHTML = html;
    let el = /** @type {any} */ (box.firstElementChild);
    if (known && known === playing) {
      placeAround(known, [...el.children].map(c => (c.matches('.song-player') ? _player : c)), _player);
      known.className = el.className;
      el = known;
    }
    el.dataset.key = key;
    _html.set(el, html);
    return el;
  });
  if (nodes.length === grid.children.length && nodes.every((n, i) => n === grid.children[i])) return;
  if (nodes.includes(playing)) { placeAround(grid, nodes, playing); return; }
  if (playing) _player = null;
  grid.replaceChildren(...nodes);
}

/** Kinder ersetzen, ohne `keep` zu bewegen. */
function placeAround(parent, nodes, keep) {
  for (const el of [...parent.children]) if (el !== keep) el.remove();
  const at = nodes.indexOf(keep);
  keep.before(...nodes.slice(0, at));
  keep.after(...nodes.slice(at + 1));
}

const iconBtn = (action, name, label, cls = '') =>
  `<button type="button" class="btn-icon${cls}" data-song-action="${action}" aria-label="${label}" title="${label}">${icon(name)}</button>`;

/** Karte für den nächsten Monat, noch änderbar und nur für einen selbst sichtbar. */
function nextHtml({ month, song }) {
  return `<article class="song-card is-next">
    <div class="song-head">
      <h3 class="song-next-title">Dein Song für ${monthOnly(month)}</h3>
      <span class="acc-chip">Nur für dich sichtbar</span>
      ${song ? iconBtn('pick', 'pencil', 'Song ersetzen') + iconBtn('delete-next', 'trash-2', 'Song löschen', ' delete') : ''}
    </div>
    ${song ? songHtml(song) : `<p class="song-comment">Welchen Song müssen deine Freunde unbedingt gehört haben?</p>
    <button type="button" class="btn-sm primary" data-song-action="pick">${icon('plus')} Song auswählen</button>`}
    <p class="song-note">${deadlineText(month)}</p>
  </article>`;
}

const startHtml = month => `<div class="songs-start">
  <p>Für ${monthOnly(month)} hast du keinen Song. Einmalig kannst du ihn nachholen: Er ist sofort sichtbar und lässt sich danach nicht mehr ändern.</p>
  <button type="button" class="btn-sm" data-song-action="start">Song für ${monthOnly(month)} nachholen</button>
</div>`;

/** Karte eines feststehenden Songs. @param {any} song @param {string} [ownMonth] gesetzt beim eigenen Song */
function cardHtml(song, ownMonth = '') {
  return `<article class="song-card${ownMonth ? ' is-mine' : ''}">
    <div class="song-head">
      ${avatarHtml(song.person, { size: 28, decorative: true })}
      <span class="song-person">${ownMonth ? `Dein Song im ${monthOnly(ownMonth)}` : esc(song.person?.name)}</span>
      ${ownMonth ? iconBtn('delete', 'trash-2', 'Song löschen', ' delete') : ''}
    </div>
    ${songHtml(song)}
  </article>`;
}

/** Titel, Kommentar, Player und Link. Der Player muss direktes Kind der Karte sein (siehe syncCards). */
function songHtml(song) {
  const id = videoId(song.video_id);
  const name = songName(song);
  return `<p class="song-title">${esc(name)}</p>
    ${song.comment ? `<p class="song-comment">${esc(song.comment)}</p>` : ''}
    ${id ? playerHtml(id, name) : ''}
    <a href="${esc(id ? `https://www.youtube.com/watch?v=${id}` : searchUrl(song))}" target="_blank" rel="noopener">${id ? 'Auf YouTube öffnen' : 'Auf YouTube suchen'} ${icon('arrow-up-right')}</a>`;
}

/** Alle Klicks im Bereich und im Auswahl-Fenster. @param {any} e */
export function songClick(e) {
  const btn = e.target.closest('[data-song-action]');
  if (!btn) return;
  switch (btn.dataset.songAction) {
    case 'page':
      if (!btn.dataset.month) return;
      stopSong();
      _month = btn.dataset.month === _data.current ? '' : btn.dataset.month;
      renderSongs();
      break;
    case 'retry': renderSongs(); break;
    case 'pick': openSongModal(_data.next.month, _data.next.song); break;
    case 'start': openSongModal(_data.current); break;
    case 'delete': deleteSong(_data.month, _data.mine, `Deine Freunde sehen den Song dann nicht mehr, und für ${monthName(_data.month)} kannst du keinen neuen wählen.`); break;
    case 'delete-next': deleteSong(_data.next.month, _data.next.song, `Bis ${songDeadline(_data.next.month)} kannst du einen neuen wählen.`); break;
    case 'play': {
      // Gespeichert wird, was zuletzt angehört wurde.
      const radio = btn.closest('.song-candidate')?.querySelector('input');
      if (radio) { radio.checked = true; onSongChoice(); }
      play(btn.closest('.song-player'));
      break;
    }
    case 'fallback': showFallback(true); $('song-link').focus(); break;
  }
}

function deleteSong(month, song, consequence) {
  showConfirm(`„${songName(song)}“ (${monthName(month)}) löschen? ${consequence}`, async () => {
    try { await apiCall(`/api/songs/${month}`, 'DELETE'); } catch (err) { showAlert(err.message, 'Fehler'); }
    renderSongs();
  }, 'Song löschen');
}

// ── Auswahl-Fenster ───────────────────────────────────────────────────

const MESSAGES = {
  none: 'Kein passendes Video gefunden. Prüfe die Schreibweise oder füge selbst einen Link ein.',
  quota: 'Für heute sind alle Videosuchen aufgebraucht. Füge selbst einen Link ein oder versuch es morgen wieder.',
  no_key: 'Die Videosuche ist nicht eingerichtet. Füge selbst einen Link ein.',
  error: 'Die Videosuche klappt gerade nicht. Füge selbst einen Link ein oder versuch es später wieder.',
};

/** Fenster für einen Monat öffnen, mit dem vorhandenen Song, falls es einen gibt. @param {string} month @param {any} [song] */
function openSongModal(month, song = null) {
  stopSong();
  _picker = { month, search: null, saving: false };
  $('song-modal-title').textContent = `Song für ${monthName(month)}`;
  $('song-note').textContent = month === _data.next.month ? deadlineText(month)
    : 'Achtung: Dieser Song ist sofort für deine Freunde sichtbar und lässt sich danach nicht mehr ändern.';
  $('song-artist').value = song?.artist || '';
  $('song-title').value = song?.title || '';
  $('song-comment').value = song?.comment || '';
  $('song-artists').innerHTML = state.knownBands.map(b => `<option value="${esc(b)}"></option>`).join('');
  resetResults();
  if (song) {
    const id = videoId(song.video_id);
    drawResults(id
      ? { confident: true, candidates: [{ video_id: id, title: songName(song), channel: 'Bisher gewählt' }], current: true, search_url: searchUrl(song) }
      : { candidates: [], search_url: searchUrl(song) },
    id ? 'Für ein anderes Video neu suchen.' : 'Bisher ohne Video. Such danach oder füge selbst einen Link ein.');
  }
  openModal('song-modal');
  $('song-artist').focus();
}

/** Fenster schließen; Video und laufende Suche enden. */
export function closeSongModal() {
  if (!_picker) return;
  resetResults();
  _picker = null;
  closeModal('song-modal');
}

/** Treffer gelten nur für die gesuchten Angaben: nach jeder Änderung daran verwerfen. */
function resetResults() {
  stopSong();
  _picker.search = null;
  $('song-results').innerHTML = '';
  $('song-status').textContent = '';
  $('song-error').hidden = true;
  $('song-search').disabled = false;
  updateSave();
}

/** Eingabe bei Interpret oder Titel. */
export function onSongInput() { resetResults(); }

const fields = () => ({ artist: $('song-artist').value.trim(), title: $('song-title').value.trim() });

/** „Video suchen“ (auch per Enter). @param {Event} e */
export async function searchSong(e) {
  e.preventDefault();
  const song = fields();
  if (!song.artist || !song.title) return;
  resetResults();
  const picker = _picker;
  const search = picker.search = {};
  $('song-search').disabled = true;
  $('song-status').textContent = 'Suche das passende Video …';
  let result, message = '';
  try {
    result = await apiCall('/api/songs/search', 'POST', song);
  } catch (err) {
    result = { status: 'error' };
    message = `${err.message} Du kannst selbst einen Link einfügen.`;
  }
  // Inzwischen geschlossen, andere Eingabe oder neuere Suche: verwerfen.
  if (_picker !== picker || picker.search !== search) return;
  $('song-search').disabled = false;
  const candidates = (result.candidates || []).filter(c => videoId(c.video_id));
  message ||= !candidates.length ? MESSAGES[result.status] || MESSAGES.none
    : result.confident ? 'Hör kurz rein: Ist das die richtige Version?' : 'Bitte auswählen: Hör kurz rein, welche Version die richtige ist.';
  drawResults({ ...result, candidates, search_url: searchUrl({ ...song, search_url: result.search_url }) }, message);
}

function drawResults({ candidates, confident = false, current = false, search_url }, message) {
  const [first, ...others] = candidates;
  const list = confident && first
    ? candidateHtml(first, true, current ? '' : 'Vorschlag') + (others.length
      ? `<details class="song-others"><summary>Andere Version?</summary>${others.map(c => candidateHtml(c)).join('')}</details>` : '')
    : candidates.map(c => candidateHtml(c)).join('');
  $('song-status').textContent = message;
  $('song-results').innerHTML = `${list ? `<div role="radiogroup" aria-label="Videos">${list}</div>
    <button type="button" class="btn-sm" data-song-action="fallback" id="song-fallback-btn">Nicht dabei? Eigenen Link einfügen</button>` : ''}
    <div class="song-fallback" id="song-fallback" hidden>
      <a href="${esc(search_url)}" target="_blank" rel="noopener">Auf YouTube suchen ${icon('arrow-up-right')}</a>
      <div class="form-group">
        <label for="song-link">YouTube-Link (optional)</label>
        <input type="text" id="song-link" inputmode="url" maxlength="500" autocomplete="off" placeholder="https://www.youtube.com/watch?v=…" aria-describedby="song-link-hint">
        <span class="acc-row-sub" id="song-link-hint">Ohne Link führt die Karte zur YouTube-Suche.</span>
      </div>
    </div>`;
  showFallback(!list);
}

function candidateHtml(c, checked = false, badge = '') {
  const meta = [c.channel, fmtDuration(c.duration), c.official ? 'Offiziell' : ''].filter(Boolean).join(' · ');
  return `<div class="song-candidate">
    <label><input type="radio" name="song-video" value="${esc(c.video_id)}"${checked ? ' checked' : ''}>
      <span>${badge ? `<span class="acc-chip">${badge}</span>` : ''}
        <span class="song-candidate-title">${esc(c.title)}</span><span class="acc-row-sub">${esc(meta)}</span></span></label>
    ${playerHtml(c.video_id, c.title, 'Reinhören')}
  </div>`;
}

const chosen = () => $('song-results').querySelector('input[name="song-video"]:checked');
const fallbackOpen = () => $('song-fallback')?.hidden === false;

/** Eigener Link statt Treffer, oder zurück zu den Treffern. */
function showFallback(open) {
  $('song-fallback').hidden = !open;
  const btn = $('song-fallback-btn');
  if (btn) btn.hidden = open;
  if (open) {
    stopSong();
    const radio = chosen();
    if (radio) radio.checked = false;
  }
  updateSave();
}

/** Eingabe in den Treffern: Auswahl eines Videos oder eigener Link. */
export function onSongChoice() {
  const radio = chosen();
  if (radio) {
    // Zu hören sein soll nur das ausgewählte Video.
    if (_player && !radio.closest('.song-candidate').contains(_player)) stopSong();
    showFallback(false);
  }
  updateSave();
}

function updateSave() {
  const btn = $('song-save');
  const fallback = fallbackOpen();
  btn.disabled = _picker.saving || !(chosen() || fallback);
  btn.textContent = !fallback ? 'Das ist der richtige Song' : $('song-link').value.trim() ? 'Mit diesem Link speichern' : 'Ohne Video speichern';
}

/** Auswahl speichern. */
export async function saveSong() {
  const picker = _picker;
  if (!picker || picker.saving) return;
  const link = fallbackOpen() ? $('song-link').value.trim() : '';
  const body = { ...fields(), comment: $('song-comment').value.trim(), ...(link ? { link } : { video_id: chosen()?.value ?? null }) };
  picker.saving = true;
  $('song-error').hidden = true;
  updateSave();
  try {
    await apiCall(`/api/songs/${picker.month}`, 'PUT', body);
  } catch (err) {
    if (_picker !== picker) { showAlert(err.message, 'Fehler'); return; }
    picker.saving = false;
    $('song-error').textContent = err.message;
    $('song-error').hidden = false;
    updateSave();
    renderSongs(); // vielleicht hat inzwischen der Monat gewechselt
    return;
  }
  if (_picker === picker) closeSongModal();
  renderSongs();
}
