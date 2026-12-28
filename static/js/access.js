// ══════════════════════════════════════════════════════════════════════
// access.js — angemeldetes Konto und Beteiligte eines Events (nur Anzeige)
//
// Alle Beteiligten eines Events haben dieselben Rechte. Durchgesetzt wird der
// Zugriff auf dem Server; hier geht es nur darum, was erscheint.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';

/** @typedef {{id:string, name:string, avatar:string|null}} Person */

/** @returns {boolean} */
export function isAdmin() { return state.user?.is_admin === true; }

/** Teilen gibt es nur mit aktiver Anmeldung, im Lokalmodus nicht. */
export function sharingEnabled() { return state.authEnabled && !!state.user; }

/** @param {Person|null|undefined} person */
export function isMe(person) { return !!person && person.id === state.user?.id; }

/**
 * Alle Beteiligten außer dem eigenen Konto.
 * @param {any} ev
 * @returns {Person[]}
 */
export function otherMembers(ev) { return (ev?.members || []).filter(p => !isMe(p)); }

/**
 * Namen als Aufzählung: „Anna, Bo und Tim“. Nicht HTML-escaped.
 * @param {Person[]} people
 * @returns {string}
 */
export function nameList(people) {
  const names = people.map(p => p.name);
  return names.length < 2 ? (names[0] || '') : `${names.slice(0, -1).join(', ')} und ${names[names.length - 1]}`;
}

/**
 * Rückfrage vor „Aus meiner Liste entfernen“ samt Folge. Nicht HTML-escaped.
 * @param {any} ev
 * @returns {string}
 */
export function leaveConsequence(ev) {
  const others = otherMembers(ev);
  if (!others.length) return 'Niemand sonst hat dieses Event. Es wird mit deinen Notizen, Bewertungen und Ticketfotos endgültig gelöscht.';
  return `Das Event bleibt bei ${nameList(others)}. Deine Tags, Bewertungen, Ticketfotos und persönlichen Notizen dazu werden gelöscht. ` +
    'Zurückholen kannst du es nur, wenn es jemand erneut mit dir teilt.';
}
