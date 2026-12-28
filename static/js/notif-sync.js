// ══════════════════════════════════════════════════════════════════════
// notif-sync.js — Benachrichtigungen vom Server holen
//
// Fragt alle 60 s bei sichtbarem Tab und beim Zurückkehren ab, nie parallel.
// Kommt Neues, werden auch die Events geladen. Offene Formulare bleiben
// unberührt: neu gezeichnet werden nur Listen und die Detailansicht, und nur
// wenn sich etwas geändert hat. Im Lokalmodus gibt es nur Hinweise auf neue,
// verlegte und abgesagte Termine; nur die letzten beiden ändern dort Events.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { apiCall, reloadEvents, syncRatings } from './api.js';
import { sharingEnabled } from './access.js';

const INTERVAL = 60_000;
/** Nach so langer Abwesenheit werden Events und Bewertungen mitgeladen. */
const AWAY = 60_000;

let _running = null;
let _again = false;
let _timer = null;
let _lastPoll = 0;
let _hiddenSince = 0;
/** Verlegt oder abgesagt: Der Hinweis steht erst nach neuem Laden am Event. */
let _eventChange = false;

/** Woran eine Neuigkeit zu erkennen ist: neue Einträge und entschiedene Anfragen. */
const signature = n => `${n.id}|${n.request?.status || ''}|${n.friend_status || ''}`;

async function fetchNotifications() {
  const uid = state.user?.id;
  const list = await apiCall('/api/notifications');
  if (!Array.isArray(list) || !uid || state.user?.id !== uid) return false;
  const known = new Set(state.serverNotifs.map(signature));
  const fresh = list.filter(n => !known.has(signature(n)));
  if (fresh.some(n => n.type === 'event_change')) _eventChange = true;
  if (JSON.stringify(list) !== JSON.stringify(state.serverNotifs)) {
    state.serverNotifs = list;
    window.dispatchEvent(new CustomEvent('notifchange'));
  }
  return fresh.length > 0;
}

/**
 * Benachrichtigungen laden. Läuft schon eine Abfrage, folgt genau eine weitere,
 * damit der Stand nach der eigenen Aktion sicher ankommt.
 * @returns {Promise<boolean>} ob etwas Neues dabei war
 */
export function loadNotifications() {
  if (!state.user) return Promise.resolve(false);
  if (_running) { _again = true; return _running; }
  _lastPoll = Date.now();
  _running = (async () => {
    let news = false;
    try {
      do { _again = false; news = await fetchNotifications() || news; } while (_again);
    } catch { /* offline: beim nächsten Mal */ } finally { _running = null; }
    return news;
  })();
  return _running;
}

async function refreshEvents() {
  try {
    if (await reloadEvents()) window.dispatchEvent(new CustomEvent('datachange'));
  } catch { /* offline: alter Stand bleibt */ }
}

/** Regelmäßige Abfrage; bei verstecktem Tab passiert nichts. */
export async function pollNotifications() {
  if (document.hidden || _running) return;
  const news = await loadNotifications();
  if (!(news && sharingEnabled()) && !_eventChange) return;
  _eventChange = false;
  await refreshEvents();
}

async function onReturn() {
  if (document.hidden || !state.user) return;
  const away = _hiddenSince && Date.now() - _hiddenSince >= AWAY;
  _hiddenSince = 0;
  if (away && sharingEnabled()) {
    await Promise.all([loadNotifications(), refreshEvents(), syncRatings()]);
    window.dispatchEvent(new CustomEvent('ratingchange', { detail: {} }));
  } else if (Date.now() - _lastPoll > 5000) await pollNotifications();
}

/** Abfrage starten (einmalig). */
export function startNotifPolling() {
  if (_timer || !state.user) return;
  _timer = setInterval(pollNotifications, INTERVAL);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) _hiddenSince = Date.now();
    else onReturn();
  });
  window.addEventListener('focus', onReturn);
}
