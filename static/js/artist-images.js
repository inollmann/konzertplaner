// ══════════════════════════════════════════════════════════════════════
// artist-images.js — Bildvorschläge in der Artist-Karte
//
// Logos und Fotos kommen über den eigenen Server aus TheAudioDB und Deezer.
// Die Karte (catalogues.js) übergibt, was mit einem gewählten Bild passiert.
// Dazu der Knopf "Bild einfügen" für Geräte ohne Strg+V.
// ══════════════════════════════════════════════════════════════════════

import { esc } from './utils.js';
import { apiCall } from './api.js';
import { showAlert } from './ui.js';
import { icon } from './icons.js';

/** @typedef {{url: string, preview: string, artist: string, source: string}} Suggestion */
/** @typedef {(slot: 'logo' | 'photo', image: File) => void} OnPick */

let _run = 0; // nur die letzte Suche darf zeichnen
let _name = '';
/** @type {OnPick} */
let _onPick = () => {};

const box = () => document.getElementById('adm-suggest');
const fileUrl = url => '/api/artist-images/file?url=' + encodeURIComponent(url);

/** Links zur Google-Bildersuche; einbetten lässt sie sich nicht. */
function googleLinks() {
  const link = (label, words) => `<a class="btn-sm" target="_blank" rel="noopener noreferrer"
    href="https://www.google.com/search?tbm=isch&q=${encodeURIComponent(`${_name} ${words}`)}">${icon('search')} ${label}</a>`;
  return `<div class="adm-suggest-links">${link('Logo googeln', 'band logo')}${link('Foto googeln', 'band')}</div>`;
}

/** @param {string} title @param {'logo' | 'photo'} slot @param {Suggestion[]} images */
function rowHtml(title, slot, images) {
  if (!images.length) return '';
  const tiles = images.map(i => {
    const label = `${slot === 'logo' ? 'Logo' : 'Foto'} von ${i.artist || _name} übernehmen (${i.source})`;
    return `<button type="button" class="adm-suggest-img is-${slot}" data-slot="${slot}" data-url="${esc(i.url)}"
      title="${esc(label)}" aria-label="${esc(label)}"><img src="${esc(fileUrl(i.preview))}" alt="" loading="lazy"></button>`;
  }).join('');
  return `<div class="adm-suggest-title">${title}</div><div class="adm-suggest-row">${tiles}</div>`;
}

/**
 * Bereich für `name` vorbereiten. `auto` sucht sofort, sonst erst auf Knopfdruck:
 * Bei vollständigen Karten muss kein fremder Dienst gefragt werden.
 * @param {string} name
 * @param {boolean} auto
 * @param {OnPick} onPick
 */
export function initImageSuggestions(name, auto, onPick) {
  _run++;
  _name = name;
  _onPick = onPick;
  box().onclick = onClick;
  if (auto) loadImageSuggestions();
  else box().innerHTML = `<button type="button" class="btn-sm" data-search>${icon('search')} Bilder vorschlagen</button>`;
}

export async function loadImageSuggestions() {
  const run = ++_run;
  box().innerHTML = '<div class="fav-loading">Suche Logos und Fotos…</div>';
  let html;
  try {
    const { logos, photos } = await apiCall('/api/artist-images?q=' + encodeURIComponent(_name));
    const found = [...logos, ...photos];
    const other = found.find(i => i.artist && i.artist.toLowerCase() !== _name.toLowerCase());
    html = rowHtml('Logo-Vorschläge', 'logo', logos) + rowHtml('Foto-Vorschläge', 'photo', photos)
      + (other ? `<div class="adm-suggest-note">Gefunden unter „${esc(other.artist)}“</div>` : '')
      + (found.length ? '<div class="adm-suggest-note">Quellen: TheAudioDB, Deezer</div>'
        : '<div class="adm-suggest-note">Keine Vorschläge gefunden.</div>');
  } catch (err) {
    html = `<div class="adm-suggest-note">${esc(err.message)}</div>`;
  }
  if (run === _run) box().innerHTML = html + googleLinks();
}

async function onClick(e) {
  if (e.target.closest('[data-search]')) { loadImageSuggestions(); return; }
  const btn = e.target.closest('[data-url]');
  if (!btn || btn.classList.contains('is-loading')) return;
  const run = _run;
  btn.classList.add('is-loading');
  try {
    const res = await fetch(fileUrl(btn.dataset.url));
    if (!res.ok) throw new Error((await res.json()).error);
    const blob = await res.blob();
    const file = new File([blob], blob.type === 'image/png' ? 'bild.png' : blob.type === 'image/webp' ? 'bild.webp' : 'bild.jpg', { type: blob.type });
    // Inzwischen kann die Karte eines anderen Artists offen oder alles zu sein.
    if (run === _run && document.getElementById('artist-detail-modal').classList.contains('open')) _onPick(btn.dataset.slot, file);
  } catch (err) {
    showAlert(err.message || 'Das Bild konnte nicht geladen werden.', 'Fehler');
  } finally {
    btn.classList.remove('is-loading');
  }
}

/** Ob der Browser Bilder auf Knopfdruck aus der Zwischenablage lesen kann (nur über HTTPS). */
export const canReadClipboard = () => typeof navigator.clipboard?.read === 'function';

/**
 * Bild aus der Zwischenablage holen; der Browser fragt dabei um Erlaubnis.
 * @returns {Promise<File | null>}
 */
export async function readClipboardImage() {
  let items;
  try {
    items = await navigator.clipboard.read();
  } catch {
    showAlert('Der Browser hat den Zugriff auf die Zwischenablage nicht erlaubt.');
    return null;
  }
  for (const item of items) {
    const type = item.types.find(t => t.startsWith('image/'));
    if (type) return new File([await item.getType(type)], `bild.${type.split('/')[1]}`, { type });
  }
  showAlert('In der Zwischenablage ist kein Bild. Halte das Bild im Browser gedrückt und wähle „Bild kopieren“.');
  return null;
}
