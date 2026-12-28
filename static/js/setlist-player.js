// ══════════════════════════════════════════════════════════════════════
// setlist-player.js — Setlist einer Band als YouTube-Liste anhören
//
// Eigenes Fenster statt Player in der Detailansicht: die wird bei jeder
// Änderung neu gezeichnet und würde das laufende Video dabei neu laden.
// Die Videos sucht der Server. Der Browser verbindet sich erst mit YouTube,
// wenn man etwas abspielt.
// Songtitel sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { esc } from './utils.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { openModal, closeModal } from './ui.js';
import { stopSong } from './songs.js';

const $ = id => document.getElementById(id);
const VIDEO_ID = /^[\w-]{11}$/;

/**
 * Offenes Fenster; neu bei jedem Öffnen, damit ältere Antworten verfallen.
 * @type {{artist: string, songs: any[], videos: string[], opener: any}|null}
 */
let _open = null;

/** Fenster öffnen und die Videos suchen lassen. @param {any} act Band aus der Antwort von `/setlists` */
export function openSetlistPlayer(act) {
  stopSong();
  _open = { artist: act.name, songs: act.songs, videos: [], opener: document.activeElement };
  $('setlist-player-title').textContent = `${act.name} anhören`;
  openModal('setlist-player-modal');
  $('setlist-player-close').focus();
  load(_open);
}

/** Fenster schließen; das Video endet. */
export function closeSetlistPlayer() {
  if (!_open) return;
  const { opener } = _open;
  _open = null;
  $('setlist-player-video').innerHTML = '';
  closeModal('setlist-player-modal');
  if (opener?.isConnected) opener.focus({ preventScroll: true });
}

async function load(open) {
  const video = $('setlist-player-video');
  video.hidden = true;
  video.innerHTML = '';
  $('setlist-player-songs').innerHTML = '';
  $('setlist-player-status').textContent = 'Videos werden gesucht … Beim ersten Mal kann das einen Moment dauern.';
  let result, message = '';
  try {
    result = await apiCall('/api/setlist-videos', 'POST', {
      artist: open.artist, songs: open.songs.map(s => ({ name: s.name, cover: !!s.cover })),
    });
  } catch (err) {
    result = { status: 'failed', videos: [] };
    message = err.message;
  }
  if (_open !== open) return;
  open.videos = open.songs.map((_, i) => (VIDEO_ID.test(result.videos[i] ?? '') ? result.videos[i] : ''));
  draw(open, result.status, message);
}

function draw({ artist, songs, videos }, status, message) {
  const found = videos.filter(Boolean).length;
  const info = message || [
    found === songs.length ? '' : found ? `${found} von ${songs.length} Songs gefunden.` : 'Keine Videos gefunden.',
    status === 'quota' ? 'Für heute sind alle Videosuchen aufgebraucht. Morgen werden die übrigen Songs gesucht, wenn du das Fenster wieder öffnest.' : '',
    status === 'error' ? 'YouTube antwortet gerade nicht auf alle Anfragen.' : '',
  ].filter(Boolean).join(' ');
  const retry = status === 'error' || status === 'failed';
  $('setlist-player-status').innerHTML = esc(info)
    + (retry ? ' <button type="button" class="btn-sm" data-player-action="retry">Erneut versuchen</button>' : '');
  const video = $('setlist-player-video');
  video.hidden = !found;
  video.innerHTML = found ? `<button type="button" class="song-thumb" data-player-action="play" data-index="${videos.findIndex(Boolean)}" aria-label="Alle abspielen"><span class="song-play">${icon('play')}</span></button>` : '';
  $('setlist-player-songs').innerHTML = songs.map((song, i) => `<li>${videos[i]
    ? `<button type="button" data-player-action="play" data-index="${i}" aria-label="${esc(`Ab hier abspielen: ${song.name}`)}"><span>${esc(song.name)}</span>${icon('play')}</button>`
    : `<span>${esc(song.name)}</span><a href="${esc(searchUrl(artist, song.name))}" target="_blank" rel="noopener">Auf YouTube suchen ${icon('arrow-up-right')}</a>`}</li>`).join('');
}

const searchUrl = (artist, title) => `https://www.youtube.com/results?search_query=${encodeURIComponent(`${artist} ${title}`)}`;

/** Adresse des Players: ab einem Song, danach die übrigen. @param {string[]} videos @param {number} index */
export function playlistUrl(videos, index) {
  const [first, ...rest] = videos.slice(index).filter(Boolean);
  return `https://www.youtube-nocookie.com/embed/${first}?autoplay=1${rest.length ? `&playlist=${rest.join(',')}` : ''}`;
}

/** Alle Klicks im Fenster. @param {any} e */
export function setlistPlayerClick(e) {
  const btn = e.target.closest('[data-player-action]');
  if (!btn || !_open) return;
  if (btn.dataset.playerAction === 'retry') { load(_open); return; }
  const video = $('setlist-player-video');
  video.innerHTML = `<iframe src="${esc(playlistUrl(_open.videos, Number(btn.dataset.index)))}" title="${esc(`Setlist von ${_open.artist}`)}"
    referrerpolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
  video.firstElementChild.focus({ preventScroll: true });
  video.scrollIntoView?.({ block: 'nearest' });
}
