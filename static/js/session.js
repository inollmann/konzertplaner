// ══════════════════════════════════════════════════════════════════════
// session.js — persönliche Browserdaten an das angemeldete Konto binden
//
// localStorage gehört zum Gerät, nicht zum Konto. `kp-user` merkt sich,
// wessen Daten dort liegen; adoptAccount() muss vor jedem syncKv laufen,
// damit nie Werte eines Kontos bei einem anderen landen.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { clearOfflineTickets } from './ticket-offline.js';

const USER_KEY = 'kp-user';
/** Nach dem Abmelden: gehört niemandem, auch nicht dem Admin. */
const NOBODY = '-';
const PERSONAL_KEYS = ['kp-ratings', 'kp-notifs', 'kp-location', 'kp-push'];
/** Versionshinweise bis 0.4.0; Koordinaten, die jetzt der Server speichert. */
const OBSOLETE_KEYS = ['kp-update-notifs', 'kp-update-check', 'kp-venue-cache', 'kp-city-cache'];

function readLocal(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
}

/** Persönliche Schlüssel und den zugehörigen State löschen. */
export function clearPersonalData() {
  PERSONAL_KEYS.forEach(k => localStorage.removeItem(k));
  clearOfflineTickets();
  loadPersonalState();
  state.favCardState = {};
  state.favSelectedId = null;
  state.statEvents = [];
}

function loadPersonalState() {
  state.ratings = readLocal('kp-ratings', {});
  state.notifications = readLocal('kp-notifs', []);
  state.serverNotifs = [];
  state.locationSettings = readLocal('kp-location', { city: '', preferred: [] });
}

/**
 * Browserdaten für `user` übernehmen oder verwerfen. Ohne `kp-user` (Stand vor
 * den Benutzerkonten) gehören vorhandene Werte dem Admin.
 * @param {import('./state.js').User} user
 */
export function adoptAccount(user) {
  OBSOLETE_KEYS.forEach(k => localStorage.removeItem(k));
  const stored = localStorage.getItem(USER_KEY);
  const own = stored ? stored === user.id : user.is_admin === true;
  if (own) loadPersonalState();
  else clearPersonalData();
  localStorage.setItem(USER_KEY, user.id);
  state.user = user;
}

/** Nach dem Abmelden: alles Persönliche aus Browser und Speicher entfernen. */
export function forgetAccount() {
  state.user = null;
  state.allEvents = [];
  clearPersonalData();
  localStorage.setItem(USER_KEY, NOBODY);
}

// Kontowechsel in einem anderen Tab: dieser Tab zeigt noch das alte Konto.
window.addEventListener('storage', e => {
  if (e.key === USER_KEY && state.user && e.newValue !== state.user.id) location.reload();
});

// Zurück-Taste nach dem Abmelden: keine Seite aus dem Back/Forward-Cache zeigen.
window.addEventListener('pageshow', e => {
  if (e.persisted && !state.user) location.reload();
});
