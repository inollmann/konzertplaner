// ══════════════════════════════════════════════════════════════════════
// news.js — neue Kern-Features jedem Konto einmal vorstellen
//
// Neues Feature: Eintrag an NEWS anhängen, die id danach nie mehr ändern. Der Titel
// muss allein verständlich sein und auf dem Handy in eine Zeile passen (etwa 26
// Zeichen), denn der Text ist zugeklappt.
// Was schon gesehen wurde, liegt im Konto (/api/kv/news) und bewusst nicht im
// localStorage, damit das Popup auf allen Geräten zusammen nur einmal kommt.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, isEventPast, localIso } from './utils.js';
import { sharingEnabled } from './access.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { openModal, closeModal } from './ui.js';
import { recapYears } from './recap-data.js';

/**
 * `impact`: entscheidet über die Reihenfolge im Popup, bei Gleichstand steht Neueres oben.
 *   3 = betrifft fast jedes Konzert oder bewahrt vor einer bösen Überraschung
 *   2 = eigenständiges Feature, das man ab und zu oder nur teilweise nutzt
 *   1 = Ergänzung zu einem anderen Feature
 * `feature`: Schlüssel aus `state.features`; solange er fehlt, wartet der Eintrag.
 * `when`: Bedingung; solange sie nicht zutrifft, wartet der Eintrag ebenso.
 * @type {{id: string, impact: 1|2|3, feature?: string, when?: () => boolean, icon: string, title: string, text: string}[]}
 */
export const NEWS = [
  {
    id: 'setlists',
    impact: 3,
    feature: 'setlists',
    icon: 'music',
    title: 'Setlists zu Konzerten',
    text: 'Öffne ein Event und tippe beim Termin auf „Setlists“. Dort steht, was gespielt wurde, '
      + 'oder vor dem Konzert, was voraussichtlich kommt, passend zur Spielzeit jeder Band.\n'
      + 'Tipp: Dafür zählt die Reihenfolge der Support Acts im Event, Haupt-Support zuerst.',
  },
  {
    id: 'songs',
    impact: 2,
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
    impact: 3,
    feature: 'push',
    icon: 'bell',
    title: 'Push-Benachrichtigungen',
    text: 'Neue Termine, Ticket-Anfragen oder geteilte Events: Dein Gerät meldet sich jetzt auch, wenn die App zu ist.\n'
      + 'Schalte es unter „Mein Konto“ auf jedem Gerät ein, auf dem du es möchtest, und wähle aus, was dich interessiert.\n'
      + 'Auf iPhone und iPad geht das nur, wenn die App auf dem Home-Bildschirm liegt.',
  },
  {
    id: 'reminders',
    impact: 1,
    feature: 'push',
    icon: 'calendar',
    title: 'Erinnerung ans Konzert',
    text: 'Am Tag vorher meldet sich dein Gerät mit Ort und erwarteter Setlist, am Tag danach fragt es, wie es war.\n'
      + 'Das gilt für Termine, bei denen du „Tickets gekauft“ markiert hast, und nur mit eingeschaltetem Push. '
      + 'Unter „Mein Konto“ lässt sich beides abschalten.',
  },
  {
    id: 'calendar',
    impact: 2,
    feature: 'calendar',
    icon: 'calendar',
    title: 'Konzerte im Handy-Kalender',
    text: 'Deine Konzerte erscheinen jetzt auch im Kalender auf deinem Handy und bleiben dort von selbst aktuell.\n'
      + 'Erstelle dafür unter „Mein Konto“ einen Abo-Link und füge ihn in deiner Kalender-App hinzu.',
  },
  {
    id: 'recap',
    impact: 2,
    when: () => recapYears().length > 0,
    icon: 'star',
    title: 'Jahresrückblick',
    text: 'Dein Konzertjahr zum Durchwischen: Shows, bester Abend, Städte und Ausgaben, dazu ein Bild zum Teilen.\n'
      + 'Du findest ihn im Tab „Shows“ und im Menü.',
  },
  {
    id: 'tickets',
    impact: 3,
    icon: 'ticket',
    title: 'Meine Tickets',
    text: 'Ist das Papierticket schon da, und wo liegt es? Halte es beim Termin fest und fotografiere es für deine Sammlung.\n'
      + 'Gibt es ein PDF oder einen QR-Code, kannst du ihn für den Einlass dazulegen. Alles zusammen findest du im Menü unter „Meine Tickets“, und nur du siehst es.',
  },
  {
    id: 'setlist-videos',
    impact: 1,
    feature: 'setlist_videos',
    icon: 'play',
    title: 'Setlist anhören',
    text: 'Hör dich vor dem Konzert ein: Tippe unter „Setlists“ bei einer Band auf „Anhören“, dann laufen die Songs der Reihe nach als YouTube-Liste.\n'
      + 'Tippst du auf einen Song, geht es ab dort weiter.',
  },
  {
    id: 'event-changes',
    impact: 3,
    icon: 'clock',
    title: 'Verlegt oder abgesagt?',
    text: 'Die App vergleicht deine Konzerte regelmäßig mit Eventim und meldet Absagen, neue Termine und neue Orte in der Glocke.\n'
      + 'Neue Angaben übernimmst du beim Termin mit einem Klick, von selbst ändert sich nichts.\n'
      + 'Das klappt bei Terminen, die von Eventim stammen oder einen Eventim-Ticketlink haben.',
  },
  {
    id: 'schedule',
    impact: 2,
    icon: 'list',
    title: 'Festival-Spielplan',
    text: 'Lege beim Festival den Spielplan an und tippe an, wen du sehen willst. Überschneidet sich etwas, siehst du es sofort.\n'
      + 'Abtippen musst du ihn nicht: Wähle das Bild mit dem Zeitplan, und die App liest Bands, Bühnen und Zeiten aus. '
      + 'Prüfe das Ergebnis vor dem Speichern, denn einzelne Zeiten können falsch gelesen sein.',
  },
  {
    id: 'ticket-stack',
    impact: 2,
    icon: 'ticket',
    title: 'Dein Ticket-Stapel',
    text: 'Fotografierst du ein Ticket, schneidet die App es aus dem Foto aus und zieht es gerade, auch mit Knick oder Biegung. '
      + 'Sitzt der Rahmen nicht, schiebst du die Ecken selbst zurecht.\n'
      + 'Durch deinen Stapel blätterst du im Menü unter „Meine Tickets“. Ältere Fotos kannst du beim Termin nachträglich zuschneiden.',
  },
  {
    id: 'band-card',
    impact: 2,
    when: () => state.allEvents.some(ev => isEventPast(ev, localIso(new Date()))),
    icon: 'mic',
    title: 'Deine Zeit mit einer Band',
    text: 'Tippe in einem Event auf einen Bandnamen: Die Bandkarte zeigt alle deine Abende mit ihr und deine Bewertungen.\n'
      + 'Mit eingerichteten Setlists steht dort auch, welche Songs du schon live gehört hast und wie oft.',
  },
  {
    id: 'schedule-friends',
    impact: 1,
    when: sharingEnabled,
    icon: 'users',
    title: 'Festival mit Freunden',
    text: 'Seht im Spielplan, welche Acts ihr zusammen schaut und wo ihr euch trennt.\n'
      + 'Dafür gibst du dort deine Auswahl für deine Freunde frei. Von allein sieht sie niemand, und du kannst es jederzeit wieder ausschalten.\n'
      + 'Es klappt auch, wenn jeder das Festival selbst angelegt hat.',
  },
  {
    id: 'shared-shows',
    impact: 1,
    when: sharingEnabled,
    icon: 'users',
    title: 'Gemeinsame Konzerte',
    text: 'Wo wart ihr zusammen, und was steht als Nächstes an? Im Tab „Freunde“ zeigt „Gemeinsam“ es für jeden Freund.\n'
      + 'Es zählen Konzerte, für die ihr beide „Tickets gekauft“ markiert habt. Vorgemerkte stehen unter „Vielleicht zusammen“.',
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
  const fresh = available.filter(n => !seen[n.id]).reverse().sort((a, b) => b.impact - a.impact);
  if (!fresh.length || document.querySelector('.open')) return;
  _seen = seen;
  _shown = fresh;
  document.getElementById('news-list').innerHTML = fresh.map(n => `<details class="news-item"${fresh.length === 1 ? ' open' : ''}>
    <summary><span class="news-icon">${icon(n.icon)}</span><h3>${esc(n.title)}</h3>${icon('chevron-right', { cls: 'news-chevron' })}</summary>
    <p>${esc(n.text)}</p>
  </details>`).join('');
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
