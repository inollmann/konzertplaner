// ══════════════════════════════════════════════════════════════════════
// ticket-offline.js — anstehende Tickets für den Einlass ohne Netz
//
// Liegt im Cache des Browsers: eine Liste der anstehenden Tickets und die
// PDFs und Codes dazu, keine Sammlungsfotos. Der Service Worker liefert die
// Dateien von dort. Das ist nur über HTTPS möglich.
//
// Wer den Code hat, kann das Ticket nutzen: Beim Abmelden und beim Wechsel des
// Kontos verschwindet alles (session.js, login.js), ebenso nach dem Konzert.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { localIso } from './utils.js';

/** Derselbe Name steht in service-worker.js und login.js. */
export const TICKET_CACHE = 'konzertplaner-tickets';
const INDEX = '/offline/tickets';

export const ticketFileUrl = id => `/api/ticket-files/${encodeURIComponent(id)}`;

/** Ohne HTTPS gibt es weder Cache noch Service Worker. */
export const offlineSupported = () => 'caches' in window && !!navigator.serviceWorker;

/** Dateien, die auf diesem Gerät liegen. @type {Set<string>} */
let _stored = new Set();
/** Steigt mit jedem Leeren: ein laufender Abgleich schreibt danach nichts mehr. */
let _generation = 0;
/** @type {Promise<void>} */
let _queue = Promise.resolve();

/** @param {any[]} files */
export const allStored = files => files.length > 0 && files.every(f => _stored.has(f.id));

/**
 * @typedef {{eventId: string, concertId: string, title: string, date: string, end_date: string,
 *   time: string, venue: string, city: string, bought: boolean, status: string, place: string, files: any[]}} OwnTicket
 */

/**
 * Alle Termine mit gekauftem oder hinterlegtem Ticket, nach Datum; ohne Datum zuletzt.
 * @param {any[]} events
 * @returns {OwnTicket[]}
 */
export function ownTickets(events) {
  const result = [];
  for (const ev of events) {
    const festival = ev.event_type === 'festival';
    for (const c of festival ? [ev] : ev.concerts || []) {
      const bought = (c.tags || []).includes('tickets');
      if (!bought && !c.ticket) continue;
      result.push({
        eventId: ev.id, concertId: festival ? '' : c.id,
        title: (festival ? ev.name : [].concat(ev.artist || []).join(' + ')) || 'Event',
        date: c.date || '', end_date: c.end_date || '', time: c.time || '', venue: c.venue || '', city: c.city || '',
        bought, status: c.ticket?.status || '', place: c.ticket?.place || '', files: c.ticket?.files || [],
      });
    }
  }
  return result.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));
}

/** Ob das Ticket noch gebraucht wird; bis zum Tag danach, falls es nach Mitternacht losgeht. @param {OwnTicket} t */
export function isUpcoming(t) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return !t.date || (t.end_date || t.date) >= localIso(yesterday);
}

/** Tickets auf diesem Gerät auf den Stand der eigenen Events bringen. */
export function syncOfflineTickets() {
  const user = state.user?.id;
  if (!user || !offlineSupported()) return _queue;
  const items = ownTickets(state.allEvents).filter(isUpcoming)
    .map(t => ({ ...t, files: t.files.filter(f => f.kind === 'entry') }));
  const generation = _generation;
  _queue = _queue.then(() => sync(user, items, generation)).catch(() => { /* offline oder Speicher voll: nächstes Mal */ });
  return _queue;
}

async function sync(user, items, generation) {
  const outdated = () => generation !== _generation || state.user?.id !== user;
  if (outdated()) return;
  if (!items.length) { _stored = new Set(); await caches.delete(TICKET_CACHE); return; }
  const cache = await caches.open(TICKET_CACHE);
  const wanted = new Map(items.flatMap(t => t.files).map(f => [ticketFileUrl(f.id), f.id]));
  const stored = new Set();
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (wanted.has(path)) stored.add(wanted.get(path));
    else if (path !== INDEX) await cache.delete(request);
  }
  if (outdated()) return;
  await cache.put(INDEX, new Response(JSON.stringify({ user, items }), { headers: { 'Content-Type': 'application/json' } }));
  try {
    for (const [url, id] of wanted) {
      if (stored.has(id)) continue;
      const response = await fetch(url);
      if (outdated()) return;
      if (response.status !== 200) continue;
      await cache.put(url, response);
      stored.add(id);
    }
  } finally {
    if (!outdated()) {
      const changed = stored.size !== _stored.size || [...stored].some(id => !_stored.has(id));
      _stored = stored;
      if (changed) window.dispatchEvent(new CustomEvent('ticketsoffline'));
    }
  }
  keepApp();
}

/**
 * Den Service Worker bitten, auch die App selbst vollständig aufzuheben. Von
 * allein merkt er sich nur, was seit seinem Start geladen wurde.
 */
async function keepApp() {
  const paths = performance.getEntriesByType('resource').map(e => new URL(e.name))
    .filter(url => url.origin === location.origin && url.pathname.startsWith('/static/')).map(url => url.pathname + url.search);
  const registration = await navigator.serviceWorker.ready;
  registration.active?.postMessage({ type: 'keep-app', urls: ['/', ...new Set(paths)] });
}

/** Alles von diesem Gerät löschen. */
export function clearOfflineTickets() {
  _generation++;
  _stored = new Set();
  if ('caches' in window) caches.delete(TICKET_CACHE).catch(() => { /* Speicher gesperrt */ });
}

/**
 * Tickets, wie sie auf diesem Gerät liegen, wenn der Server nicht erreichbar ist.
 * @returns {Promise<OwnTicket[]|null>} `null`, wenn hier nichts liegt
 */
export async function readOfflineTickets() {
  try {
    const response = await caches.match(INDEX, { cacheName: TICKET_CACHE });
    const { user, items } = await response.json();
    if (user !== localStorage.getItem('kp-user')) return null;
    const cache = await caches.open(TICKET_CACHE);
    const paths = new Set((await cache.keys()).map(r => new URL(r.url).pathname));
    _stored = new Set(items.flatMap(t => t.files).filter(f => paths.has(ticketFileUrl(f.id))).map(f => f.id));
    return items.filter(isUpcoming);
  } catch { return null; }
}

// Neue Version der App übernommen: ihr Speicher ist noch leer.
navigator.serviceWorker?.addEventListener?.('controllerchange', () => { if (_stored.size) keepApp(); });
