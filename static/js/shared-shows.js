// ══════════════════════════════════════════════════════════════════════
// shared-shows.js — gemeinsame Konzerte mit Freunden, ohne DOM
//
// Der Server nennt zu eigenen Terminen die Freunde, die denselben Termin
// markiert haben und ihn zeigen (`/api/friends/shared`). Alles Übrige steht in
// den eigenen Events. Zusammen dort war man, wenn der Termin vorbei ist, der
// Freund ein Ticket hatte und man selbst dabei war wie im Jahresrückblick
// (eigenes Ticket oder Bewertung).
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { isDone } from './utils.js';
import { attendedShows } from './recap-data.js';

/** @typedef {{event_id: string, concert_id: string, friends: {id: string, status: 'tickets'|'watchlist'}[]}} SharedShow */
/**
 * Ein gemeinsamer Termin.
 * @typedef {object} Meeting
 * @property {any} ev eigenes Event
 * @property {any} c Termin (beim Festival das Event selbst)
 * @property {'past'|'sure'|'maybe'} kind erlebt, beide haben Tickets, mindestens einer nur vorgemerkt
 * @property {boolean} ticket eigenes Ticket
 * @property {boolean} friendTicket
 * @property {string[]} others IDs weiterer Freunde mit Ticket
 */
/** @typedef {{past: Meeting[], sure: Meeting[], maybe: Meeting[]}} Together */

/**
 * Gemeinsame Termine mit einem Freund: anstehende nach Datum, vergangene mit dem
 * neuesten zuerst. Abgesagte und undatierte Termine fehlen.
 * @param {SharedShow[]} shared
 * @param {string} friendId
 * @param {string} todayIso
 * @returns {Together}
 */
export function sharedWith(shared, friendId, todayIso) {
  const attended = new Set(attendedShows(todayIso).map(s => s.c));
  /** @type {Together} */ const out = { past: [], sure: [], maybe: [] };
  for (const { event_id, concert_id, friends } of shared) {
    const friend = friends.find(f => f.id === friendId);
    const ev = friend && state.allEvents.find(e => e.id === event_id);
    const c = ev && (concert_id ? (ev.concerts || []).find(x => x.id === concert_id) : ev);
    if (!c?.date || c.change?.cancelled) continue;
    const ticket = (c.tags || []).includes('tickets'), friendTicket = friend.status === 'tickets';
    const done = isDone(c, todayIso);
    if (done ? !(friendTicket && attended.has(c)) : !(c.tags || []).length) continue;
    const kind = done ? 'past' : ticket && friendTicket ? 'sure' : 'maybe';
    const others = friends.filter(f => f.id !== friendId && f.status === 'tickets').map(f => f.id);
    out[kind].push({ ev, c, kind, ticket, friendTicket, others });
  }
  const byDate = (a, b) => a.c.date.localeCompare(b.c.date);
  out.past.sort((a, b) => byDate(b, a));
  out.sure.sort(byDate);
  out.maybe.sort(byDate);
  return out;
}

/**
 * „3 zusammen erlebt · 1 steht an“, leer ohne Gemeinsames.
 * @param {Together} together
 * @returns {string}
 */
export function sharedSummary({ past, sure, maybe }) {
  return [
    past.length && `${past.length} zusammen erlebt`,
    sure.length && `${sure.length} ${sure.length === 1 ? 'steht' : 'stehen'} an`,
    !past.length && !sure.length && maybe.length && `${maybe.length} vielleicht`,
  ].filter(Boolean).join(' · ');
}
