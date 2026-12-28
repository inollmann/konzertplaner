// ══════════════════════════════════════════════════════════════════════
// news.js — neue Kern-Features jedem Konto einmal vorstellen
//
// Neues Feature: Eintrag an NEWS anhängen, die id danach nie mehr ändern.
// Was schon gesehen wurde, liegt im Konto (/api/kv/news) und bewusst nicht im
// localStorage, damit das Popup auf allen Geräten zusammen nur einmal kommt.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc } from './utils.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { openModal, closeModal } from './ui.js';
import { recapYears } from './recap-data.js';

/**
 * `feature`: Schlüssel aus `state.features`; solange er fehlt, wartet der Eintrag.
 * `when`: Bedingung; solange sie nicht zutrifft, wartet der Eintrag ebenso.
 * @type {{id: string, feature?: string, when?: () => boolean, icon: string, title: string, text: string}[]}
 */
export const NEWS = [
  {
    id: 'setlists',
    feature: 'setlists',
    icon: 'music',
    title: 'Setlists',
    text: 'Öffne ein Event und tippe beim Termin auf „Setlists“. Dort steht, was gespielt wurde, '
      + 'oder vor dem Konzert, was voraussichtlich kommt, passend zur Spielzeit jeder Band.\n'
      + 'Tipp: Dafür zählt die Reihenfolge der Support Acts im Event, Haupt-Support zuerst.',
  },
  {
    id: 'songs',
    feature: 'songs',
    icon: 'disc',
    title: 'Song des Monats',
    text: 'Teile Geheimtipps mit deinen Freunden: Welchen Song müssen sie unbedingt gehört haben?\n'
      + 'Wähle ihn im Tab „Freunde“ für den nächsten Monat. Bis Monatsende kannst du ihn jederzeit ersetzen, '
      + 'ab dem 1. hören ihn deine Freunde.\n'
      + 'Interpret und Titel genügen, das YouTube-Video sucht die App.',
  },
  {
    id: 'push',
    feature: 'push',
    icon: 'bell',
    title: 'Push-Benachrichtigungen',
    text: 'Neue Termine, Ticket-Anfragen oder geteilte Events: Dein Gerät meldet sich jetzt auch, wenn die App zu ist.\n'
      + 'Schalte es unter „Mein Konto“ auf jedem Gerät ein, auf dem du es möchtest, und wähle aus, was dich interessiert.\n'
      + 'Auf iPhone und iPad geht das nur, wenn die App auf dem Home-Bildschirm liegt.',
  },
  {
    id: 'reminders',
    feature: 'push',
    icon: 'calendar',
    title: 'Erinnerung ans Konzert',
    text: 'Am Tag vorher meldet sich dein Gerät mit Ort und erwarteter Setlist, am Tag danach fragt es, wie es war.\n'
      + 'Das gilt für Termine, bei denen du „Tickets gekauft“ markiert hast, und nur mit eingeschaltetem Push. '
      + 'Unter „Mein Konto“ lässt sich beides abschalten.',
  },
  {
    id: 'calendar',
    feature: 'calendar',
    icon: 'calendar',
    title: 'Kalender-Abo',
    text: 'Deine Konzerte erscheinen jetzt auch im Kalender auf deinem Handy und bleiben dort von selbst aktuell.\n'
      + 'Erstelle dafür unter „Mein Konto“ einen Abo-Link und füge ihn in deiner Kalender-App hinzu.',
  },
  {
    id: 'recap',
    when: () => recapYears().length > 0,
    icon: 'star',
    title: 'Jahresrückblick',
    text: 'Dein Konzertjahr zum Durchwischen: Shows, bester Abend, Städte und Ausgaben, dazu ein Bild zum Teilen.\n'
      + 'Du findest ihn im Tab „Shows“ und im Menü.',
  },
  {
    id: 'tickets',
    icon: 'ticket',
    title: 'Meine Tickets',
    text: 'Ist das Papierticket schon da, und wo liegt es? Halte es beim Termin fest und fotografiere es für deine Sammlung.\n'
      + 'Gibt es ein PDF oder einen QR-Code, kannst du ihn für den Einlass dazulegen. Alles zusammen findest du im Menü unter „Meine Tickets“, und nur du siehst es.',
  },
  {
    id: 'setlist-videos',
    feature: 'setlist_videos',
    icon: 'play',
    title: 'Setlist anhören',
    text: 'Hör dich vor dem Konzert ein: Tippe unter „Setlists“ bei einer Band auf „Anhören“, dann laufen die Songs der Reihe nach als YouTube-Liste.\n'
      + 'Tippst du auf einen Song, geht es ab dort weiter.',
  },
];

/** Stand vom Server und die gerade gezeigten Einträge. */
let _seen = {};
let _shown = [];

/** Ungesehenes zeigen, sofern gerade nichts anderes offen ist; sonst beim nächsten Start. */
export async function showNews() {
  const available = NEWS.filter(n => (!n.feature || state.features[n.feature]) && (!n.when || n.when()));
  if (!available.length || document.querySelector('.open')) return;
  let seen;
  try {
    seen = (await apiCall('/api/kv/news'))?.seen || {};
  } catch (err) {
    if (err.status !== 404) return; // 404: noch nie gespeichert
    seen = {};
  }
  const fresh = available.filter(n => !seen[n.id]);
  if (!fresh.length || document.querySelector('.open')) return;
  _seen = seen;
  _shown = fresh;
  document.getElementById('news-list').innerHTML = fresh.map(n => `<div class="news-item">
    <span class="news-icon">${icon(n.icon)}</span>
    <div><h3>${esc(n.title)}</h3><p>${esc(n.text)}</p></div>
  </div>`).join('');
  openModal('news-modal');
  document.getElementById('news-ok').focus();
}

/** Popup schließen, egal auf welchem Weg, und als gesehen speichern. */
export function closeNews() {
  if (!_shown.length) return;
  closeModal('news-modal');
  const seen = { ..._seen, ...Object.fromEntries(_shown.map(n => [n.id, true])) };
  _shown = [];
  apiCall('/api/kv/news', 'PUT', { seen }).catch(() => { /* erscheint beim nächsten Start noch einmal */ });
}
