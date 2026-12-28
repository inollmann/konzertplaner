// ══════════════════════════════════════════════════════════════════════
// band-card.js — Bandkarte: eigene Abende mit einer Band, live gehörte Songs
//
// Die Abende kommen aus band-data.js, also nur aus den eigenen Events. Die Songs
// zählt der Server aus den Setlists dieser Abende (POST /api/heard-songs), erst
// beim Öffnen der Karte. Ohne API-Key entfällt der Abschnitt.
// Songtitel und Links sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { artistKey, artistLogoClass, artistLogoSrc, esc, fmtDateShort, imgUrl, pipColor, safeUrl } from './utils.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { closeModal, openModal, showAlert } from './ui.js';
import { averageRating, bandShows, showContext } from './band-data.js';
import { choicesHtml } from './setlists.js';

const FIRST_SONGS = 10;

/**
 * Offene Karte; `request` kennzeichnet die jüngste Anfrage.
 * @type {{name: string, artistId: string, shows: import('./band-data.js').BandShow[], songs: any, error: string, request: object|null, all: boolean}|null}
 */
let _open = null;
/** @type {any} Element, das den Fokus nach dem Schließen zurückbekommt */
let _opener = null;

const $ = id => /** @type {any} */ (document.getElementById(id));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const findArtist = name => state.artists.find(a => artistKey(a.name) === artistKey(name));
/** Welche Abende der Server nachsehen soll; beim Festival ohne Termin-ID. */
const showRefs = shows => shows.map(s => ({ event: String(s.ev.id), concert: s.fest ? '' : String(s.c.id) }));

/** @param {string} name */
export function openBandCard(name) {
  _opener = document.activeElement;
  _open = { name, artistId: findArtist(name)?.id || '', shows: bandShows(name), songs: null, error: '', request: null, all: false };
  if (canCount()) load();
  else draw();
  openModal('band-modal');
  $('band-close').focus();
}

export function closeBandCard() {
  if (!_open) return;
  _open = null;
  closeModal('band-modal');
  // Darunter kann noch die Detailansicht oder die Artist-Liste offen sein.
  if (document.querySelector('#detail-bd.open, .modal-backdrop.open')) document.body.style.overflow = 'hidden';
  if (_opener?.isConnected) _opener.focus({ preventScroll: true });
}

/** Name, Logo und Foto bearbeiten; die Karte bleibt darunter offen. */
export function editBand() {
  const artist = _open && state.artists.find(a => a.id === _open.artistId);
  if (artist) window.openArtistDetail?.(artist);
}

const canCount = () => !!state.features.setlists && _open.shows.length > 0;

async function load() {
  const card = _open, request = card.request = {};
  card.songs = null;
  card.error = '';
  draw();
  let songs = null, error = '';
  try {
    songs = await apiCall('/api/heard-songs', 'POST', { artist: card.name, shows: showRefs(card.shows) });
  } catch (err) { error = err.message; }
  if (_open !== card || card.request !== request) return;
  Object.assign(card, { songs, error, request: null });
  draw();
}

/** Alle Klicks in der Karte. @param {any} e */
export function bandCardClick(e) {
  const btn = e.target.closest('[data-band-action], [data-setlist-action="choose"]');
  if (!btn || !_open) return;
  switch (btn.dataset.bandAction) {
    case 'show': {
      const id = btn.dataset.eventId;
      closeBandCard();
      closeModal('artist-modal');
      window.openDetail?.(id);
      break;
    }
    case 'all': {
      _open.all = true;
      draw();
      const next = $('band-body').querySelectorAll('.band-songs li')[FIRST_SONGS];
      next.tabIndex = -1;
      next.focus({ preventScroll: true });
      break;
    }
    case 'retry': load(); break;
    default: chooseBand(btn);
  }
}

/** Welche von mehreren gleichnamigen Bands gemeint ist, danach neu zählen. */
async function chooseBand(btn) {
  const card = _open;
  btn.disabled = true;
  try {
    await apiCall(`/api/artists/${encodeURIComponent(btn.dataset.artist)}/setlistfm`, 'PUT', { mbid: btn.dataset.mbid });
  } catch (err) {
    btn.disabled = false;
    showAlert(err.message, 'Fehler');
    return;
  }
  if (_open === card) load();
}

/** Nach einer Änderung an Events, Katalog oder Bewertungen; neu gezählt wird nur bei anderen Abenden. */
function refresh() {
  if (!_open) return;
  const before = JSON.stringify([_open.name, showRefs(_open.shows)]);
  _open.name = state.artists.find(a => a.id === _open.artistId)?.name || _open.name;
  _open.shows = bandShows(_open.name);
  if (JSON.stringify([_open.name, showRefs(_open.shows)]) === before) { draw(); return; }
  Object.assign(_open, { songs: null, error: '', request: null });
  if (canCount()) load();
  else draw();
}
window.addEventListener('datachange', refresh);
window.addEventListener('ratingchange', refresh);

// ── Darstellung ───────────────────────────────────────────────────────

function draw() {
  const { name, artistId, shows } = _open;
  const artist = state.artists.find(a => a.id === artistId);
  const logo = artist && artistLogoSrc(artist);
  $('band-title').innerHTML = `${logo ? `<img class="band-logo ${artistLogoClass(artist)}" src="${imgUrl(logo)}" alt="">` : ''}<span>${esc(name)}</span>`;
  $('band-edit').hidden = !artist;
  $('band-body').innerHTML = shows.length
    ? `<p class="band-summary">${summaryHtml(shows)}</p>
      <section><h3>Deine Abende</h3><ul class="band-shows">${shows.map(showHtml).join('')}</ul></section>${songsHtml()}`
    : `<div class="empty-state"><div class="icon">${icon('music')}</div><h3>Noch kein Abend</h3><p>Hier stehen vergangene Konzerte dieser Band, für die du „Tickets gekauft“ markiert oder die du bewertet hast.</p></div>`;
}

/** @param {import('./band-data.js').BandShow[]} shows */
function summaryHtml(shows) {
  const festivals = shows.filter(s => s.fest).length;
  const average = averageRating(shows);
  const first = shows[shows.length - 1].c.date.slice(0, 4);
  return [
    `<b>${plural(shows.length, 'Abend', 'Abende')}</b>`,
    festivals && (festivals === shows.length ? 'nur auf Festivals' : `davon ${plural(festivals, 'Festival', 'Festivals')}`),
    shows.length > 1 && `zuerst ${esc(first)}`,
    average !== null && `Ø ${average.toLocaleString('de-DE', { maximumFractionDigits: 1 })} von 10`,
  ].filter(Boolean).join(' · ');
}

/** @param {import('./band-data.js').BandShow} show @param {number} index */
function showHtml(show, index) {
  const { ev, c, rating } = show;
  const place = [c.city, c.venue].filter(Boolean).join(' · ');
  const context = showContext(show, _open.name);
  const played = _open.songs?.shows?.[index];
  const badge = rating === null
    ? '<span class="sr-rating is-empty" aria-hidden="true">–</span>'
    : `<span class="sr-rating" style="background:${pipColor(rating, rating)}"><span class="sr-only">Bewertung </span>${rating}</span>`;
  return `<li>
    <button type="button" class="band-show" data-band-action="show" data-event-id="${esc(ev.id)}">
      ${badge}
      <span class="band-show-text"><b>${fmtDateShort(c.date, { year: true })}</b>${place ? ` ${esc(place)}` : ''}${context ? `<small>${esc(context)}</small>` : ''}</span>
    </button>
    ${played?.songs ? `<a href="${esc(safeUrl(played.url) || 'https://www.setlist.fm/')}" target="_blank" rel="noopener" aria-label="${esc(`Setlist vom ${fmtDateShort(c.date, { year: true })} auf setlist.fm`)}">${plural(Number(played.songs), 'Song', 'Songs')} ${icon('arrow-up-right')}</a>` : ''}
  </li>`;
}

/** Abschnitt „Live gehört“. */
function songsHtml() {
  if (!state.features.setlists) return '';
  return `<section><h3>Live gehört</h3>${songsBodyHtml()}</section>`;
}

const RETRY = '<button type="button" class="btn-sm" data-band-action="retry">Erneut versuchen</button>';

function songsBodyHtml() {
  const { songs: result, error, shows, all } = _open;
  if (error) return `<div class="setlist-info" role="alert">${esc(error)} ${RETRY}</div>`;
  if (!result) return `<div class="setlist-info" role="status">Setlists werden gesucht …${shows.length > 3 ? ' Beim ersten Mal kann das einen Moment dauern.' : ''}</div>`;
  if (result.status === 'ambiguous') return `<div class="setlist-info">Mehrere Bands heißen so. Welche ist gemeint?</div>${choicesHtml(result)}`;
  const songs = result.songs || [];
  const listed = all ? songs : songs.slice(0, FIRST_SONGS);
  const found = result.shows.filter(s => s?.songs).length;
  const often = songs.filter(s => s.count > 1).length;
  const head = songs.length
    ? [`${plural(songs.length, 'Song', 'verschiedene Songs')} aus ${plural(found, 'Setlist', 'Setlists')}`, often && `${often} davon mehrmals`].filter(Boolean).join(', ')
    : result.status === 'unknown' ? 'Diese Band steht nicht auf setlist.fm.' : result.error ? '' : 'Zu deinen Abenden gibt es noch keine Setlist.';
  const missing = result.shows.filter(s => s && !s.songs).length;
  const skipped = result.status === 'ok' ? result.shows.filter(s => !s).length : 0;
  const notes = [
    songs.length && missing && `Zu ${plural(missing, 'Abend', 'Abenden')} gibt es noch keine Setlist.`,
    result.error && `${esc(result.error)} ${plural(skipped, 'Abend fehlt', 'Abende fehlen')} noch. ${RETRY}`,
    !result.error && skipped && `${plural(skipped, 'Abend ist', 'Abende sind')} nicht mitgezählt.`,
  ].filter(Boolean).join(' ');
  return `${head ? `<div class="setlist-info">${head}</div>` : ''}
    ${songs.length ? `<ol class="band-songs">${listed.map(songHtml).join('')}</ol>` : ''}
    ${listed.length < songs.length ? `<button type="button" class="btn-sm" data-band-action="all">Alle ${songs.length} Songs zeigen</button>` : ''}
    ${notes ? `<div class="setlist-info">${notes}</div>` : ''}
    <div class="setlist-foot">
      <a href="${esc(safeUrl(result.url) || 'https://www.setlist.fm/')}" target="_blank" rel="noopener">Quelle: setlist.fm</a>
      ${result.choices?.length > 1 ? `<details><summary>Andere Band?</summary>${choicesHtml(result)}</details>` : ''}
    </div>`;
}

const songHtml = song => `<li><span>${esc(song.name)}${song.cover ? ` <span class="setlist-note">Cover von ${esc(song.cover)}</span>` : ''}</span><b>${Number(song.count)}×</b></li>`;
