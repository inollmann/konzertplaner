// ══════════════════════════════════════════════════════════════════════
// songs.js — „Song des Monats“ oben im Tab „Freunde“ (plans/song-des-monats.md)
//
// Zeigt je Monat den eigenen Song und die der Freunde; das Auswahl-Fenster
// sucht das passende YouTube-Video. Der Player lädt erst nach einem Klick,
// vorher geht nichts an Google, und es spielt immer nur ein Video. Beim
// Neuzeichnen bleibt die Karte mit laufendem Video unangetastet im Dokument:
// schon ein Verschieben würde den iframe neu laden.
// Alle Texte der Antworten sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, safeUrl, localIso, fmtMonthHeader } from './utils.js';
import { openModal, closeModal, showAlert, showConfirm } from './ui.js';
import { apiCall } from './api.js';
import { avatarHtml } from './avatar.js';
import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const VIDEO_ID = /^[\w-]{11}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Gewählter Monat (`YYYY-MM`), leer = der laufende. */
let _month = '';
/** Letzte Antwort samt Monat, für den sie gilt. */
let _data = /** @type {any} */ (null);
let _error = '';
/** Jüngste Abfrage; ältere Antworten verfallen. */
let _request = /** @type {object|null} */ (null);
/** Element mit dem laufenden Video. */
let _player = /** @type {any} */ (null);
/** Offenes Auswahl-Fenster; `search` ist die jüngste Suche, ältere verfallen. */
let _picker = /** @type {{month: string, search: object|null, saving: boolean}|null} */ (null);
/** Gezeichneter Inhalt je Karte. */
const _html = new WeakMap();

const currentMonth = () => localIso(new Date()).slice(0, 7);
const monthName = month => fmtMonthHeader(`${month}-01`);
const videoId = v => (VIDEO_ID.test(String(v ?? '')) ? String(v) : '');
const songName = s => `${s.artist} – ${s.title}`;
const searchUrl = s => safeUrl(s.search_url) || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${s.artist} ${s.title}`)}`;

/**
 * Nächster Monat mit Songs in eine Richtung, leer am Ende; der laufende zählt immer mit.
 * @param {string[]} months @param {string} from @param {number} dir -1 = älter, 1 = neuer
 * @returns {string}
 */
export function neighbourMonth(months, from, dir) {
  const all = [...months.filter(m => MONTH.test(m)), currentMonth()].sort();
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

/** Songs des gewählten Monats laden und zeichnen. */
export async function renderSongs() {
  const section = $('friends-songs');
  if (!section) return;
  section.hidden = !state.features.songs;
  if (section.hidden) return;
  const month = _month || currentMonth();
  const request = _request = {};
  _error = '';
  draw();
  try {
    const data = await apiCall(`/api/songs?month=${month}`);
    if (_request !== request) return;
    _data = { mine: data.mine, friends: data.friends || [], months: data.months || [], month };
  } catch (err) {
    if (_request !== request) return;
    _error = err.message;
  }
  draw();
}

/** Bereich mit einem bestimmten Monat zeigen, z. B. aus einer Benachrichtigung. @param {string} month */
export async function openSongs(month) {
  _month = MONTH.test(month) ? month : '';
  await renderSongs();
  $('friends-songs').scrollIntoView?.({ block: 'nearest' });
}

function draw() {
  const month = _month || currentMonth();
  $('songs-month').textContent = monthName(month);
  for (const dir of [-1, 1]) {
    const btn = $(dir < 0 ? 'songs-prev' : 'songs-next');
    btn.dataset.month = neighbourMonth(_data?.months || [], month, dir);
    btn.setAttribute('aria-disabled', String(!btn.dataset.month));
  }
  syncCards($('songs-grid'), cards(month));
}

/** @returns {{key: string, html: string}[]} */
function cards(month) {
  if (_data?.month !== month) {
    return [{ key: 'info', html: _error
      ? `<p class="songs-info">${esc(_error)} <button type="button" class="btn-sm" data-song-action="retry">Erneut versuchen</button></p>`
      : '<p class="songs-info">Lade Songs …</p>' }];
  }
  const { mine, friends } = _data;
  const out = friends.map(s => ({ key: `${s.person?.id}|${s.video_id}`, html: cardHtml(s) }));
  if (mine) out.unshift({ key: `mine|${mine.video_id}`, html: cardHtml(mine, true) });
  else if (month === currentMonth()) out.unshift({ key: 'choose', html: chooseHtml() });
  if (!friends.length) {
    out.push({ key: 'info', html: `<p class="songs-info">${mine || month === currentMonth()
      ? 'Von deinen Freunden ist noch nichts dabei.' : 'In diesem Monat hat niemand einen Song gewählt.'}</p>` });
  }
  return out;
}

/** Nur geänderte Karten ersetzen; die mit laufendem Video bleibt stehen, solange es sie noch gibt. */
function syncCards(grid, wanted) {
  const old = new Map([...grid.children].map(el => [el.dataset.key, el]));
  const playing = [...grid.children].find(el => _player && el.contains(_player));
  const nodes = wanted.map(({ key, html }) => {
    const known = old.get(key);
    if (known && (known === playing || _html.get(known) === html)) return known;
    const box = document.createElement('div');
    box.innerHTML = html;
    const el = /** @type {any} */ (box.firstElementChild);
    el.dataset.key = key;
    _html.set(el, html);
    return el;
  });
  if (nodes.length === grid.children.length && nodes.every((n, i) => n === grid.children[i])) return;
  const at = nodes.indexOf(playing);
  if (at < 0) {
    if (playing) _player = null;
    grid.replaceChildren(...nodes);
    return;
  }
  for (const el of [...grid.children]) if (el !== playing) el.remove();
  playing.before(...nodes.slice(0, at));
  playing.after(...nodes.slice(at + 1));
}

const chooseHtml = () => `<article class="song-card is-mine">
  <h3 class="song-title">Dein Song für ${monthName(currentMonth()).split(' ')[0]}</h3>
  <p class="song-comment">Welchen Song sollten deine Freunde einmal gehört haben?</p>
  <div class="song-foot"><button type="button" class="btn-sm primary" data-song-action="pick">${icon('plus')} Song auswählen</button></div>
</article>`;

function cardHtml(song, mine = false) {
  const id = videoId(song.video_id);
  const name = songName(song);
  return `<article class="song-card${mine ? ' is-mine' : ''}">
    <div class="song-head">
      ${avatarHtml(song.person, { size: 28, decorative: true })}
      <span class="song-person">${mine ? 'Dein Song' : esc(song.person?.name)}</span>
      ${mine && song.editable ? `<button type="button" class="btn-icon" data-song-action="pick" data-edit aria-label="Song ändern" title="Ändern">${icon('pencil')}</button>` : ''}
      ${mine ? `<button type="button" class="btn-icon delete" data-song-action="delete" aria-label="Song löschen" title="Löschen">${icon('trash-2')}</button>` : ''}
    </div>
    <h3 class="song-title">${esc(name)}</h3>
    ${song.comment ? `<p class="song-comment">${esc(song.comment)}</p>` : ''}
    <div class="song-foot">
      ${id ? playerHtml(id, name) : ''}
      <a href="${esc(id ? `https://www.youtube.com/watch?v=${id}` : searchUrl(song))}" target="_blank" rel="noopener">${id ? 'Auf YouTube öffnen' : 'Auf YouTube suchen'} ${icon('arrow-up-right')}</a>
    </div>
  </article>`;
}

/** Alle Klicks im Bereich und im Auswahl-Fenster. @param {any} e */
export function songClick(e) {
  const btn = e.target.closest('[data-song-action]');
  if (!btn) return;
  switch (btn.dataset.songAction) {
    case 'page':
      if (!btn.dataset.month) return;
      stopSong();
      _month = btn.dataset.month === currentMonth() ? '' : btn.dataset.month;
      renderSongs();
      break;
    case 'retry': renderSongs(); break;
    case 'pick': openSongModal('edit' in btn.dataset ? _data : null); break;
    case 'delete': deleteSong(_data); break;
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

function deleteSong({ mine, month }) {
  showConfirm(`„${songName(mine)}“ (${monthName(month)}) löschen? Deine Freunde sehen den Song dann nicht mehr.`, async () => {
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

/** Fenster öffnen, bei `edit` mit dem vorhandenen Song. @param {any} edit */
function openSongModal(edit) {
  stopSong();
  const mine = edit?.mine;
  _picker = { month: edit?.month || currentMonth(), search: null, saving: false };
  $('song-modal-title').textContent = `Song für ${monthName(_picker.month)}`;
  $('song-artist').value = mine?.artist || '';
  $('song-title').value = mine?.title || '';
  $('song-comment').value = mine?.comment || '';
  $('song-artists').innerHTML = state.knownBands.map(b => `<option value="${esc(b)}"></option>`).join('');
  resetResults();
  if (mine) {
    const id = videoId(mine.video_id);
    drawResults(id
      ? { confident: true, candidates: [{ video_id: id, title: songName(mine), channel: 'Bisher gewählt' }], current: true, search_url: searchUrl(mine) }
      : { candidates: [], search_url: searchUrl(mine) },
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
    return;
  }
  if (_picker === picker) closeSongModal();
  renderSongs();
}
