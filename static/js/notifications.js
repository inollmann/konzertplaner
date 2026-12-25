// ══════════════════════════════════════════════════════════════════════
// notifications.js — Glocke mit Zähler und Liste, Termin-Suche für Favoriten
//
// Die Liste mischt zwei Quellen nach Datum:
//   • `state.serverNotifs`: geteilte Events und Ticket-Anfragen, geladen von
//     notif-sync.js; Anfragen lassen sich direkt beantworten.
//   • `state.notifications`: neue Termine gefolgter Artists. Die findet
//     `checkFavArtistEvents` alle 30 min im Browser; gespeichert werden sie in
//     localStorage (`kp-notifs`, höchstens 50) und im KV-Speicher.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, parseDate, fmtDateShort, fmtDateLong, venueMapHtml, safeUrl } from './utils.js';
import { openModal, closeModal, showAlert } from './ui.js';
import { fetchAll, saveKv, apiCall, reloadEvents } from './api.js';
import { icon } from './icons.js';
import { avatarHtml } from './avatar.js';
import { loadNotifications } from './notif-sync.js';
import { openMergeModal } from './sharing.js';
import { openDetail } from './list.js';
import { friendAction, openFriendsTab } from './friends.js';
import { openSongs, openNextSong, monthOnly, songDeadline } from './songs.js';
import { eventimId } from './event-convert.js';
import { pop } from './motion.js';

let _notifImportData = null;
let _lastEventimCheck = {};
let _pollInterval = null;
let _lastUnread = 0;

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
 * @returns {string}
 */
export function notifTitle(n) {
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
    default: return `Neuigkeit von ${who}`;
  }
}

/** Kommt von der App, nicht von einer Person: `actor` ist leer. */
const isSongNotif = n => n.type === 'songs_ready' || n.type === 'song_reminder';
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
    ${isSongNotif(n) ? `<span class="notif-icon">${icon('music')}</span>` : avatarHtml(n.actor, { size: 32, decorative: true })}
    <div class="notif-body">
      <button class="unstyled notif-open" type="button">
        <span class="notif-artist">${esc(notifTitle(n))}</span>
        ${friend ? friendNotifHtml(n) : `<span class="notif-event">${ev ? `<strong>${esc(ev.title)}</strong>${where ? ` · ${esc(where)}` : ''}` : 'Das Event gibt es nicht mehr.'}</span>`}
      </button>
      ${n.request?.message ? `<div class="request-message">${esc(n.request.message)}</div>` : ''}
      ${friend ? friendActionsHtml(n) : actions}
    </div>
  </div>`;
}

const favRowHtml = n => `
    <button class="unstyled notif-item ${n.read?'':'unread'}" type="button" data-notif-id="${esc(n.id)}" data-source="fav">
      <div class="notif-artist">${icon('star-filled')} ${esc(n.artistName)}</div>
      <div class="notif-event">${icon('calendar')} ${n.date?fmtDateShort(n.date):'?'} · ${esc(n.venue||'')}${n.city?', '+esc(n.city):''}</div>
    </button>`;

/** Liste in `#notif-list` zeichnen, neueste zuerst. */
export function renderNotifPanel() {
  const el = document.getElementById('notif-list');
  el.onclick = onPanelClick;
  const rows = mergeNotifs(state.serverNotifs, state.notifications);
  el.innerHTML = rows.length
    ? rows.map(({ source, n }) => (source === 'server' ? serverRowHtml(n) : favRowHtml(n))).join('')
    : `<div class="empty-state"><div class="icon">${icon('bell')}</div><h3>Keine Benachrichtigungen</h3><p>Geteilte Events, Ticket-Anfragen, Freundschaftsanfragen und neue Termine gefolgter Artists erscheinen hier.</p></div>`;
}

function onPanelClick(e) {
  const item = e.target.closest('[data-notif-id]');
  if (!item) return;
  const id = item.dataset.notifId;
  if (item.dataset.source === 'fav') { onNotifClick(id); return; }
  const n = state.serverNotifs.find(x => x.id === id);
  if (!n) return;
  markServerRead([id]);
  const friendBtn = e.target.closest('[data-friend-action]');
  if (friendBtn) friendAction(friendBtn.dataset.friendAction, friendBtn.dataset.user);
  else if (isFriendNotif(n) && e.target.closest('.notif-open')) {
    openFriendsTab();
    if (n.type === 'songs_ready') openSongs(n.month);
    else if (n.type === 'song_reminder') openNextSong();
  }
  else if (e.target.closest('[data-notif-merge]')) openMergeModal(id);
  else if (e.target.closest('.notif-open')) openNotifEvent(n);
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

/**
 * Install the 30-minute interval that polls followed artists' Eventim
 * concerts for new events. Idempotent: a no-op if already running.
 */
export function startFavPolling() {
  if (_pollInterval) return;
  _pollInterval = setInterval(checkFavArtistEvents, 30*60*1000);
}

/**
 * For each followed artist with an Eventim name, fetch upcoming concerts
 * and push a notification for every productId not seen in the previous
 * pass. Also refreshes any open fav card's cached concerts. Errors per
 * artist are swallowed so one failure doesn't abort the rest.
 */
export async function checkFavArtistEvents() {
  const followed = state.artists.filter(a=>a.followed&&a.id&&(a.eventim_name||a.name));
  for (const a of followed) {
    const searchName = a.eventim_name||a.name;
    try {
      const r = await fetch(`/api/eventim/artist-events?name=${encodeURIComponent(searchName)}`);
      const data = await r.json();
      if (data.error||!data.concerts) continue;
      const seen = _lastEventimCheck[a.id]||new Set();
      const newC = data.concerts.filter(c=>c.productId&&!seen.has(c.productId));
      if (newC.length && seen.size>0) {
        newC.forEach(c=>{
          state.notifications.push({id:`${a.id}-${c.productId}-${Date.now()}`,artistName:a.name,
            concertName:c.name||'',date:c.date,city:c.city,venue:c.venue,link:c.link,read:false,created_at:new Date().toISOString(),concertData:c});
        });
        saveNotifications(); updateNotifBadge();
        if (state.favCardState[a.id]) {state.favCardState[a.id].concerts=data.concerts;state.favCardState[a.id].loadedAt=Date.now();}
      }
      _lastEventimCheck[a.id] = new Set(data.concerts.map(c=>c.productId).filter(Boolean));
    } catch(e){}
  }
}
