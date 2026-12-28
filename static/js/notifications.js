// ══════════════════════════════════════════════════════════════════════
// notifications.js — Glocke mit Zähler und Liste
//
// Die Liste mischt zwei Quellen nach Datum:
//   • `state.serverNotifs`: geteilte Events, Ticket-Anfragen, verlegte und
//     abgesagte Konzerte (`event_change`) und neue Termine gefolgter Artists
//     (`new_dates`, beides gefunden vom Server), geladen von notif-sync.js; Anfragen lassen sich direkt beantworten.
//   • `state.notifications`: ältere Hinweise auf neue Termine, die noch der
//     Browser gefunden hat. Neue kommen nicht hinzu; gespeichert sind sie in
//     localStorage (`kp-notifs`, höchstens 50) und im KV-Speicher.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, parseDate, fmtDateShort, fmtDateLong, safeUrl, localIso, daysBetween } from './utils.js';
import { venueMapHtml } from './venue-map.js';
import { openModal, closeModal, showAlert } from './ui.js';
import { fetchAll, saveKv, apiCall, reloadEvents } from './api.js';
import { icon } from './icons.js';
import { avatarHtml } from './avatar.js';
import { loadNotifications } from './notif-sync.js';
import { openMergeModal } from './sharing.js';
import { openDetail } from './list.js';
import { friendAction, openFriendsTab } from './friends.js';
import { openSongs, openNextSong, monthOnly, songDeadline } from './songs.js';
import { changeSteps, changeTitle } from './event-change.js';
import { eventimId } from './event-convert.js';
import { pop } from './motion.js';

let _notifImportData = null;
let _lastUnread = 0;
/** So viele neue Termine zeigt eine Benachrichtigung zuerst. */
const SHOWN_DATES = 5;
/** Benachrichtigungen, deren Termine alle gezeigt werden. @type {Set<string>} */
const _expanded = new Set();

/** Cap `state.notifications` to the most recent 50 and persist to localStorage
 *  (instant UI cache) plus the server KV store (debounced) for cross-device sync. */
export function saveNotifications() {
  state.notifications = state.notifications.slice(-50);
  localStorage.setItem('kp-notifs', JSON.stringify(state.notifications));
  saveKv('notifications', state.notifications);
}

/** Zähler an der Glocke aus beiden Quellen. */
export function updateNotifBadge() {
  const unread = [...state.notifications, ...state.serverNotifs].filter(n => !n.read).length;
  const badge = document.getElementById('notif-badge');
  badge.textContent = unread>9?'9+':String(unread);
  badge.classList.toggle('visible', unread>0);
  if (unread > _lastUnread) pop(badge);
  _lastUnread = unread;
  document.getElementById('notif-btn').setAttribute('aria-label', unread ? `Benachrichtigungen, ${unread} ungelesen` : 'Benachrichtigungen');
}

/** Toggle the notification dropdown panel open/closed, rendering on open. */
export function toggleNotifPanel() {
  const p = document.getElementById('notif-panel');
  p.classList.toggle('open');
  if (p.classList.contains('open')) { renderNotifPanel(); loadNotifications(); }
}

const isPanelOpen = () => document.getElementById('notif-panel').classList.contains('open');

/** Nach neuen Daten vom Server: Zähler und, falls offen, die Liste. */
export function refreshNotifs() {
  updateNotifBadge();
  if (isPanelOpen()) renderNotifPanel();
}

/** Zeitpunkt einer Benachrichtigung in ms; ältere Favoriten-Hinweise tragen ihn nur in der ID. */
function notifTime(n) {
  if (n.created_at) {
    const v = String(n.created_at);
    return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : v + 'Z') || 0;
  }
  return Number(/-(\d{13})$/.exec(n.id)?.[1]) || 0;
}

/**
 * Beide Quellen gemischt, neueste zuerst.
 * @param {any[]} server @param {any[]} favourites
 * @returns {Array<{source: 'server'|'fav', n: any}>}
 */
export function mergeNotifs(server, favourites) {
  return [...server.map(n => ({ source: 'server', n })), ...[...favourites].reverse().map(n => ({ source: 'fav', n }))]
    .map(x => ({ x, t: notifTime(x.n) }))
    .sort((a, b) => b.t - a.t)
    .map(({ x }) => /** @type {any} */ (x));
}

/**
 * Überschrift einer Server-Benachrichtigung. Nicht HTML-escaped.
 * @param {any} n
 * @param {string} [todayIso]
 * @returns {string}
 */
export function notifTitle(n, todayIso = localIso(new Date())) {
  const who = n.actor?.name || 'Ein gelöschtes Konto';
  switch (n.type) {
    case 'share': return `${who} hat ein Event mit dir geteilt`;
    case 'ticket_request': return `${who} hat Tickets für dich eingetragen`;
    case 'ticket_accepted': return `${who} hat deine Ticket-Anfrage angenommen`;
    case 'ticket_declined': return `${who} hat deine Ticket-Anfrage abgelehnt`;
    case 'friend_request': return `${who} möchte mit dir befreundet sein`;
    case 'friend_accepted': return `${who} hat deine Freundschaftsanfrage angenommen`;
    case 'songs_ready': return `Die Songs des Monats ${monthOnly(n.month)} sind da`;
    case 'song_reminder': return `Wähle deinen Song für ${monthOnly(n.month)}`;
    case 'concert_tomorrow': {
      // Die Zeile bleibt länger stehen als einen Tag.
      const days = n.event?.date ? daysBetween(todayIso, n.event.date) : -1;
      return days === 1 ? 'Morgen geht’s los' : days === 0 ? 'Heute geht’s los' : 'Erinnerung an dein Konzert';
    }
    case 'rate_concert': return 'Wie war’s? Jetzt bewerten';
    case 'event_change': return changeTitle(n.change) || 'Änderung laut Eventim';
    case 'new_dates': return n.artist?.name || 'Neue Termine';
    default: return `Neuigkeit von ${who}`;
  }
}

/** Kommt von der App, nicht von einer Person: `actor` ist leer. */
const isSongNotif = n => n.type === 'songs_ready' || n.type === 'song_reminder';
/** Symbol statt Avatar, wenn die Nachricht von der App kommt. */
const APP_ICONS = { songs_ready: 'music', song_reminder: 'music', concert_tomorrow: 'calendar', rate_concert: 'star', event_change: 'calendar' };
const isFriendNotif = n => n.type === 'friend_request' || n.type === 'friend_accepted' || isSongNotif(n);

/** Zeile unter dem Titel einer Benachrichtigung zum Tab „Freunde“. */
function friendNotifHtml(n) {
  if (isSongNotif(n)) return `<span class="notif-event">${n.type === 'song_reminder' ? `Noch bis ${songDeadline(n.month)}` : 'Hör rein, was deine Freunde empfehlen.'}</span>`;
  if (n.type === 'friend_accepted') return '<span class="notif-event">Ihr seht jetzt gegenseitig eure Events.</span>';
  if (n.friend_status === 'accepted') return '<span class="notif-event">Ihr seid befreundet.</span>';
  if (n.friend_status !== 'pending' || !n.actor) return '<span class="notif-event">Die Anfrage ist nicht mehr offen.</span>';
  return '';
}

function friendActionsHtml(n) {
  if (n.type !== 'friend_request' || n.friend_status !== 'pending' || !n.actor) return '';
  return `<div class="notif-actions">
    <button type="button" class="btn-sm primary" data-friend-action="accept" data-user="${esc(n.actor.id)}">${icon('check')} Annehmen</button>
    <button type="button" class="btn-sm" data-friend-action="decline" data-user="${esc(n.actor.id)}">Ablehnen</button>
  </div>`;
}

/** Event einer Benachrichtigung `event_change`, darunter alt → neu. */
function changeNotifHtml(n) {
  const { same, steps } = changeSteps(n.change);
  return `<span class="notif-event"><strong>${esc(n.event.title)}</strong>${same ? ` · ${esc(same)}` : ''}</span>
        ${steps.map(({ from, to }) => `<span class="notif-event">${from ? `<s><span class="sr-only">bisher </span>${esc(from)}</s> ${icon('arrow-right')} <span class="sr-only">neu </span>` : ''}<strong>${esc(to)}</strong></span>`).join('')}`;
}

function serverRowHtml(n) {
  const ev = n.event;
  const friend = isFriendNotif(n);
  const where = ev ? [[ev.date, ev.end_date].filter(Boolean).map(fmtDateLong).join(' – '), [ev.venue, ev.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ') : '';
  const status = n.request?.status;
  let actions = '';
  if (n.type === 'ticket_request') {
    if (status === 'pending') {
      actions = `<div class="notif-actions" data-request="${esc(n.request.id)}">
        <button type="button" class="btn-sm primary" data-request-action="accept">${icon('check')} Annehmen</button>
        <button type="button" class="btn-sm" data-request-action="decline">Ablehnen</button>
      </div>`;
    } else {
      actions = `<div class="notif-event">${status === 'accepted' ? 'Angenommen' : status === 'declined' ? 'Abgelehnt' : 'Die Anfrage ist nicht mehr offen.'}</div>`;
    }
  }
  if (ev?.visible && n.duplicates?.length) {
    actions += `<div class="notif-event">Du hast dieses Event doppelt.</div>
      <div class="notif-actions"><button type="button" class="btn-sm" data-notif-merge>Zusammenlegen</button></div>`;
  }
  return `<div class="notif-item notif-server ${n.read?'':'unread'}" data-notif-id="${esc(n.id)}" data-source="server">
    ${APP_ICONS[n.type] ? `<span class="notif-icon">${icon(APP_ICONS[n.type])}</span>` : avatarHtml(n.actor, { size: 32, decorative: true })}
    <div class="notif-body">
      <button class="unstyled notif-open" type="button">
        <span class="notif-artist">${esc(notifTitle(n))}</span>
        ${friend ? friendNotifHtml(n) : ev && n.type === 'event_change' ? changeNotifHtml(n) : `<span class="notif-event">${ev ? `<strong>${esc(ev.title)}</strong>${where ? ` · ${esc(where)}` : ''}` : 'Das Event gibt es nicht mehr.'}</span>`}
      </button>
      ${n.request?.message ? `<div class="request-message">${esc(n.request.message)}</div>` : ''}
      ${friend ? friendActionsHtml(n) : actions}
    </div>
  </div>`;
}

const dateHtml = d => `${icon('calendar')} ${d.date?fmtDateShort(d.date):'?'} · ${esc(d.venue||'')}${d.city?', '+esc(d.city):''}`;

const datesItemHtml = (n, source, body) => `<div class="notif-item notif-server ${n.read?'':'unread'}" data-notif-id="${esc(n.id)}" data-source="${source}">
    <div class="notif-body">${body}</div>
  </div>`;

/** Artist und ein Termin; die ganze Zeile öffnet ihn. */
const oneDateHtml = (artist, d) => `<button class="unstyled notif-open" type="button" data-date-index="0">
      <span class="notif-artist">${icon('star-filled')} ${esc(artist)}</span>
      <span class="notif-event">${dateHtml(d)}</span>
    </button>`;

/** Neue Termine eines Artists; mehrere sind einzeln anklickbar. */
function newDatesRowHtml(n) {
  const dates = n.dates || [];
  if (dates.length === 1) return datesItemHtml(n, 'server', oneDateHtml(notifTitle(n), dates[0]));
  // Eine einzelne weitere Zeile braucht genauso viel Platz wie der Knopf dafür.
  const shown = _expanded.has(n.id) || dates.length <= SHOWN_DATES + 1 ? dates : dates.slice(0, SHOWN_DATES);
  const more = (n.total || dates.length) - shown.length;
  const line = (attrs, html) => `<button class="unstyled notif-open" type="button" style="padding:4px 0" ${attrs}><span class="notif-event">${html}</span></button>`;
  return datesItemHtml(n, 'server', `<div class="notif-artist">${icon('star-filled')} ${esc(notifTitle(n))}</div>
      ${shown.map((d, i) => line(`data-date-index="${i}"`, dateHtml(d))).join('')}
      ${more <= 0 ? '' : shown.length < dates.length ? line('data-all-dates', `und ${more} weitere`)
        : `<div class="notif-event">und ${more} weitere</div>`}`);
}

const favRowHtml = n => datesItemHtml(n, 'fav', oneDateHtml(n.artistName, n));

/** Liste in `#notif-list` zeichnen, neueste zuerst. */
export function renderNotifPanel() {
  const el = document.getElementById('notif-list');
  el.onclick = onPanelClick;
  const rows = mergeNotifs(state.serverNotifs, state.notifications);
  el.innerHTML = rows.length
    ? rows.map(({ source, n }) => (source === 'fav' ? favRowHtml(n) : n.type === 'new_dates' ? newDatesRowHtml(n) : serverRowHtml(n))).join('')
    : `<div class="empty-state"><div class="icon">${icon('bell')}</div><h3>Keine Benachrichtigungen</h3><p>Geteilte Events, Ticket-Anfragen, Freundschaftsanfragen, Erinnerungen, verlegte und abgesagte Konzerte und neue Termine gefolgter Artists erscheinen hier.</p></div>`;
}

function onPanelClick(e) {
  const item = e.target.closest('[data-notif-id]');
  if (!item) return;
  const id = item.dataset.notifId;
  if (item.dataset.source === 'fav') {
    if (e.target.closest('.notif-open')) onNotifClick(id);
    return;
  }
  const n = state.serverNotifs.find(x => x.id === id);
  if (!n) return;
  if (n.type === 'new_dates') { onDatesClick(n, e.target); return; }
  markServerRead([id]);
  const friendBtn = e.target.closest('[data-friend-action]');
  if (friendBtn) friendAction(friendBtn.dataset.friendAction, friendBtn.dataset.user);
  else if (isFriendNotif(n) && e.target.closest('.notif-open')) openFriendNotif(n);
  else if (e.target.closest('[data-notif-merge]')) openMergeModal(id);
  else if (e.target.closest('.notif-open')) openNotifEvent(n);
}

function openFriendNotif(n) {
  openFriendsTab();
  if (n.type === 'songs_ready') openSongs(n.month);
  else if (n.type === 'song_reminder') openNextSong();
}

/**
 * Ziel einer angetippten Push-Nachricht öffnen. Was sich erst in der Liste
 * beantworten oder auswählen lässt, öffnet die Liste.
 * @param {string} id
 */
export async function openNotification(id) {
  await loadNotifications();
  const n = state.serverNotifs.find(x => x.id === id);
  const inList = !n || (n.type === 'new_dates' ? n.dates?.length !== 1 : n.request?.status === 'pending');
  if (inList) {
    if (n) _expanded.add(n.id);
    if (!isPanelOpen()) toggleNotifPanel();
    return;
  }
  markServerRead([id]);
  if (n.type === 'new_dates') openNotifEventModal(n.dates[0], n.artist?.name || '');
  else if (isFriendNotif(n)) openFriendNotif(n);
  else await openNotifEvent(n);
}

/** Klick auf einen neuen Termin oder „und N weitere“. @param {any} n @param {Element} target */
function onDatesClick(n, target) {
  const showAll = !!target.closest('[data-all-dates]');
  if (showAll) _expanded.add(n.id);
  markServerRead([n.id]);
  if (showAll) { renderNotifPanel(); return; }
  const index = /** @type {HTMLElement|null} */ (target.closest('[data-date-index]'))?.dataset.dateIndex;
  const date = index && n.dates[Number(index)];
  if (!date) return;
  openNotifEventModal(date, n.artist?.name || '');
  document.getElementById('notif-panel').classList.remove('open');
}

/** Event einer Benachrichtigung mit frischen Daten öffnen. @param {any} n */
async function openNotifEvent(n) {
  // Vor der Annahme gehört das Event noch nicht zur eigenen Liste; alle Angaben stehen in der Zeile.
  if (!n.event || (!n.event.visible && n.request?.status === 'pending')) return;
  document.getElementById('notif-panel').classList.remove('open');
  try {
    if (await reloadEvents()) window.dispatchEvent(new CustomEvent('datachange'));
  } catch { /* offline: den letzten bekannten Stand zeigen */ }
  if (getEvent(n.event.id)) openDetail(n.event.id);
  else showAlert('Das Event ist nicht in deiner Liste.');
}

/** Als gelesen markieren. @param {string[]|null} ids null = alle */
async function markServerRead(ids) {
  const open = state.serverNotifs.filter(n => !n.read && (!ids || ids.includes(n.id)));
  if (!open.length) return;
  open.forEach(n => { n.read = true; });
  refreshNotifs();
  try { await apiCall('/api/notifications/read', 'POST', { ids }); } catch { /* bleibt beim nächsten Abruf ungelesen */ }
}

/**
 * Click handler for a favourites notification: mark it read, refresh
 * badge/list, open the event-import modal, then close the dropdown panel.
 * @param {string} notifId
 */
export function onNotifClick(notifId) {
  const notif = state.notifications.find(n=>n.id===notifId);
  if (!notif) return;
  notif.read=true; saveNotifications(); refreshNotifs();
  openNotifEventModal(notif.concertData, notif.artistName);
  document.getElementById('notif-panel').classList.remove('open');
}

/** Mark every notification as read, persist and refresh badge + panel. */
export function markAllNotifRead() {
  if (state.notifications.some(n => !n.read)) {
    state.notifications.forEach(n=>n.read=true);
    saveNotifications();
  }
  refreshNotifs();
  markServerRead(null);
}

/**
 * Open the "Event speichern" modal for a discovered concert, stashing
 * the concert/artist pair in `_notifImportData` for `importNotifEvent`.
 * @param {any} concertData
 * @param {string} artistName
 */
export function openNotifEventModal(concertData, artistName) {
  _notifImportData = {concertData, artistName};
  const d = parseDate(concertData.date);
  document.getElementById('notif-event-title').textContent = `${artistName} – Event speichern`;
  document.getElementById('notif-event-body').innerHTML = `
    <div style="display:grid;grid-template-columns:72px 1fr;gap:14px;padding:4px 0 16px">
      <div class="date-block" style="padding-top:0">
        <div class="date-day">${d.day}</div><div class="date-month">${d.month}</div><div class="date-year">${d.year}</div>
      </div>
      <div class="concert-info">
        <div class="concert-venue" style="font-size:15px">${esc(concertData.venue||concertData.name||'–')}</div>
        <div class="concert-city">${icon('map-pin')} ${esc(concertData.city||'')}</div>
        ${concertData.venue ? venueMapHtml(concertData.venue, concertData.city) : ''}
        ${concertData.time?`<div class="concert-time">${icon('clock')} ${esc(concertData.time)} Uhr</div>`:''}
        ${concertData.inStock!==undefined?`<div style="margin-top:6px;font-size:12px;color:${concertData.inStock?'var(--tickets-color)':'#f87171'}">${concertData.inStock?icon('check')+' Verfügbar':icon('circle-x')+' Ausverkauft'}</div>`:''}
      </div>
    </div>
    ${safeUrl(concertData.link)?`<a href="${esc(safeUrl(concertData.link))}" target="_blank" rel="noopener" class="ticket-link-btn" style="margin-bottom:10px;display:inline-flex">${icon('arrow-up-right')} Auf Eventim ansehen</a>`:''}`;
  openModal('notif-event-modal');
}

/**
 * POST the stashed notification concert as a single-concert tour to the
 * server, close the modal and reload all state.
 */
export async function importNotifEvent() {
  if (!_notifImportData) return;
  const {concertData:c, artistName} = _notifImportData;
  try {
    await apiCall('/api/events', 'POST', {event_type:'tour',artist:artistName,tour_name:c.name||artistName,
      support:[],poster:null,comment:'',concerts:[{date:c.date||'',time:c.time||null,end_date:null,
      city:c.city||'',venue:c.venue||c.name||'',price:null,ticket_link:c.link||null,eventim_id:eventimId(c.productId),
      tags:[],support_present:[]}]});
  } catch (err) { showAlert(err.message, 'Fehler'); return; }
  closeModal('notif-event-modal');
  await fetchAll();
  window.dispatchEvent(new CustomEvent('datachange'));
}
