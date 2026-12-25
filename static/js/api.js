// ══════════════════════════════════════════════════════════════════════
// api.js — data-fetch / state-mutation helpers (no render)
//
// Every function here talks to the Flask backend and writes results into
// the shared `state` object from ./state.js. Apart from error dialogs none
// of them touch the DOM or call render functions; orchestration (re-render, detail-panel refresh)
// is the caller's job — typically main.js or globals.js wrappers.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { fetchAuthStatus, writesRunning } from './auth.js';
import { showAlert } from './ui.js';

const STATUS_TEXT = {
  403: 'Dafür fehlt dir die Berechtigung.',
  404: 'Der Eintrag wurde gelöscht oder ist nicht mehr in deiner Liste.',
  409: 'Das Event wurde inzwischen geändert.',
  413: 'Die Datei ist zu groß.',
};

export class ApiError extends Error {
  /** @param {string} message @param {number} status */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * Anfrage an das Backend (JSON oder FormData); wirft bei jedem Fehler einen
 * `ApiError` mit deutscher Meldung.
 * @param {string} url
 * @param {string} [method]
 * @param {any} [body]
 * @returns {Promise<any>}
 */
export async function apiCall(url, method = 'GET', body = undefined) {
  /** @type {RequestInit} */
  const init = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  let r;
  try { r = await fetch(url, init); } catch { throw new ApiError('Der Server ist nicht erreichbar.', 0); }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(data?.error || STATUS_TEXT[r.status] || `Serverfehler (${r.status})`, r.status);
  return data;
}

// Antworten können sich überholen: eine ältere Liste darf weder eine neuere
// noch eine zwischenzeitliche eigene Änderung (Tag gesetzt) überschreiben.
let _eventsRequested = 0;
let _eventsApplied = 0;
let _localEdits = 0;

/**
 * Nur die Event-Liste neu laden.
 * @returns {Promise<boolean>} ob sich dadurch etwas geändert hat
 */
export async function reloadEvents() {
  const seq = ++_eventsRequested;
  let data, edits;
  do {
    edits = _localEdits;
    data = await apiCall('/api/events');
  } while (edits !== _localEdits);
  if (seq < _eventsApplied) return false;
  _eventsApplied = seq;
  const changed = JSON.stringify(data) !== JSON.stringify(state.allEvents);
  if (changed) state.allEvents = data;
  return changed;
}

/** Ein vom Server geliefertes Event in der Liste ersetzen. @param {any} ev */
export function replaceEvent(ev) {
  _localEdits++;
  state.allEvents = state.allEvents.map(e => e.id === ev.id ? ev : e);
}

/**
 * Fehler einer Event-Aktion anzeigen und die Liste auf den Serverstand bringen,
 * damit nichts Veraltetes stehen bleibt.
 * @param {any} err
 * @param {string} [hint]
 */
export async function handleEventError(err, hint = '') {
  // Bei 409 nicht den Servertext („Bitte neu laden“): das passiert hier von selbst.
  const msg = err.status === 409 ? STATUS_TEXT[409] : err.message;
  showAlert([msg, hint].filter(Boolean).join(' '), 'Fehler');
  try { await reloadEvents(); } catch { /* offline: alter Stand bleibt sichtbar */ }
  window.dispatchEvent(new CustomEvent('datachange'));
}

/**
 * Load all server data in parallel into `state`: events, known bands/venues
 * and the artist/venue catalogue. Also pulls the syncable client-state
 * blobs (ratings, notifications, location, venue geocoding cache) from the
 * KV store; on first ever sync (key missing server-side) the existing
 * localStorage value is uploaded so existing users don't lose their data.
 */
export async function fetchAll() {
  await Promise.all([reloadEvents(), reloadCatalogue()]);

  await Promise.all([
    syncKv('ratings', 'kp-ratings', 'ratings'),
    syncKv('notifications', 'kp-notifs', 'notifications'),
    syncKv('location', 'kp-location', 'locationSettings'),
    syncKv('venueCache', 'kp-venue-cache'),
  ]);
}

/**
 * Pull one KV key from the server into `state[stateKey]` (when given) and
 * the matching localStorage slot. If the key has never been written
 * server-side (404), upload the current localStorage value once so it
 * becomes the seed. localStorage is always kept in sync with the
 * authoritative server value.
 * @param {string} kvKey     server key ('ratings' | 'notifications' | …)
 * @param {string} lsKey     localStorage key ('kp-ratings' | …)
 * @param {string} [stateKey] field on `state` to write (omit for pure
 *                           localStorage-backed caches like venueCache)
 */
async function syncKv(kvKey, lsKey, stateKey) {
  if (!state.user) return; // erst nach adoptAccount(), sonst fremde Werte
  try {
    const r = await fetch(`/api/kv/${kvKey}`);
    if (kvBusy(kvKey)) return; // die eigene, neuere Änderung ist noch unterwegs
    if (r.status === 404) {
      const lsVal = JSON.parse(localStorage.getItem(lsKey) || 'null');
      if (lsVal !== null) {
        if (stateKey) state[stateKey] = lsVal;
        saveKv(kvKey, lsVal);
      }
      return;
    }
    if (!r.ok) return;
    const serverVal = await r.json();
    if (kvBusy(kvKey)) return;
    if (stateKey) state[stateKey] = serverVal;
    localStorage.setItem(lsKey, JSON.stringify(serverVal));
  } catch (e) {
    // network/server error: keep localStorage value already in state
  }
}

// ── KV sync: debounced per-key PUT ─────────────────────────────────────────────

const RETRY_MS = 30_000;

/** `patch`: `blob` enthält nur geänderte Bewertungen statt des ganzen Werts.
 *  @typedef {{timer: any, blob: any, uid: string, patch: boolean}} KvEntry */
/** @type {Record<string, KvEntry>} */
const _kvPending = {};
/** @type {Map<string, Promise<boolean>>} laufende PUTs je Schlüssel */
const _kvSending = new Map();

/** Ob gerade etwas gespeichert wird; solange lädt update.js die Seite nicht neu. */
export const savesRunning = () =>
  writesRunning() || _kvSending.size > 0 || Object.keys(_kvPending).length > 0;

const kvBusy = key => key in _kvPending || _kvSending.has(key);

/**
 * Persist `blob` under server key `kvKey`, debounced 400ms per key so a
 * burst of rating/notification changes results in one PUT. Fire-and-forget
 * on error (localStorage is already updated by the caller, so the UI
 * stays correct; next boot's syncKv will reconcile).
 * @param {string} kvKey
 * @param {any} blob
 */
export function saveKv(kvKey, blob) {
  queueKv(kvKey, blob, false);
}

/**
 * Eine Bewertung speichern (`null` löscht sie). Nur die Änderung wird gesendet,
 * damit ein Gerät mit altem Stand keine neueren Bewertungen überschreibt.
 * @param {string} eventId
 * @param {string} act
 * @param {number | null} value
 */
export function saveRating(eventId, act, value) {
  queueKv('ratings', { [eventId]: { [act]: value } }, true);
}

/** @param {string} kvKey @param {any} blob @param {boolean} patch */
function queueKv(kvKey, blob, patch, delay = 400) {
  const uid = state.user?.id;
  if (!uid) return;
  const before = _kvPending[kvKey];
  clearTimeout(before?.timer);
  if (patch && before?.uid === uid) {
    blob = mergeRatings(before.blob, blob);
    patch = before.patch;
  }
  _kvPending[kvKey] = { timer: setTimeout(() => sendKv(kvKey), delay), blob, uid, patch };
}

/** `changes` über `base` legen; beide `{eventId: {act: value}}`. */
function mergeRatings(base, changes) {
  const out = { ...base };
  for (const [id, acts] of Object.entries(changes)) {
    out[id] = { ...(Object.hasOwn(out, id) ? out[id] : {}), ...acts };
  }
  return out;
}

/** Bewertungen nach einem Ausfall erneut versuchen; inzwischen neuere gehen vor. @param {KvEntry} entry */
function retryRatings(entry) {
  const newer = _kvPending.ratings;
  if (newer && !newer.patch) return; // ersetzt ohnehin alles
  delete _kvPending.ratings;
  clearTimeout(newer?.timer);
  queueKv('ratings', newer ? mergeRatings(entry.blob, newer.blob) : entry.blob, true, RETRY_MS);
}

/**
 * Ausstehenden Wert eines Schlüssels jetzt senden, nach einem laufenden PUT.
 * @param {string} kvKey
 * @returns {Promise<boolean>} ob der Server den Wert hat
 */
async function sendKv(kvKey) {
  const before = _kvSending.get(kvKey);
  if (!_kvPending[kvKey]) return before ?? true;
  clearTimeout(_kvPending[kvKey].timer);
  const run = (async () => {
    const ok = await before;
    // Erst jetzt entnehmen: Scheitert der laufende PUT, ist seine Änderung hier mit drin.
    const entry = _kvPending[kvKey];
    if (!entry) return ok ?? true;
    clearTimeout(entry.timer);
    delete _kvPending[kvKey];
    try {
      // Das Cookie gilt für alle Tabs: anderswo kann sich inzwischen ein
      // anderes Konto angemeldet haben, dem diese Daten nicht gehören.
      const { user } = await fetchAuthStatus();
      if (state.user?.id !== entry.uid) return false;
      if (user?.id !== entry.uid) { location.reload(); return false; }
      const r = await fetch(`/api/kv/${kvKey}`, {
        method: entry.patch ? 'PATCH' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry.blob),
      });
      if (r.status >= 500 && entry.patch) retryRatings(entry);
      return r.ok;
    } catch {
      if (entry.patch) retryRatings(entry);
      return false; /* offline — keep going, sync next boot */
    }
  })();
  _kvSending.set(kvKey, run);
  const ok = await run;
  if (_kvSending.get(kvKey) === run) _kvSending.delete(kvKey);
  return ok;
}

/**
 * Aktion ausführen, bei der der Server die eigenen Bewertungen umschreibt
 * (Zusammenlegen, Umbenennen, Event verlassen). Vorher gehen ausstehende
 * Bewertungen raus, danach gilt der Serverstand; sonst würde der alte Stand
 * des Browsers die Umstellung beim nächsten Speichern überschreiben.
 * @template T
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withServerRatings(action) {
  if (!await sendKv('ratings')) {
    throw new ApiError('Deine Bewertungen konnten nicht gespeichert werden. Bitte versuche es erneut.', 0);
  }
  const result = await action();
  clearTimeout(_kvPending.ratings?.timer);
  delete _kvPending.ratings;
  try {
    await reloadRatings();
  } catch {
    location.reload(); // nie mit dem alten Stand weiterarbeiten
  }
  return result;
}

/** Bewertungen vom Server übernehmen. */
async function reloadRatings() {
  const r = await fetch('/api/kv/ratings');
  if (!r.ok && r.status !== 404) throw new ApiError('', r.status);
  state.ratings = r.ok ? await r.json() : {};
  localStorage.setItem('kp-ratings', JSON.stringify(state.ratings));
  window.dispatchEvent(new CustomEvent('ratingchange', { detail: {} }));
}

/** Bewertungen von anderen Geräten nachholen, sofern hier nichts aussteht. */
export async function syncRatings() {
  await syncKv('ratings', 'kp-ratings', 'ratings');
}

/**
 * Ausstehende saveKv-Aufrufe verwerfen (vor dem Abmelden).
 * @returns {Record<string, KvEntry>} die nicht gesendeten Werte je Schlüssel
 */
export function cancelPendingKv() {
  const out = {};
  for (const [key, entry] of Object.entries(_kvPending)) {
    clearTimeout(entry.timer);
    delete _kvPending[key];
    out[key] = entry;
  }
  return out;
}

/** Verworfene Aufrufe doch senden (Abmelden fehlgeschlagen). @param {Record<string, KvEntry>} entries */
export function restorePendingKv(entries) {
  for (const [key, { blob, patch }] of Object.entries(entries)) queueKv(key, blob, patch);
}

/**
 * Event aus der eigenen Liste entfernen; ohne weitere Beteiligte löscht es der
 * Server. Die Rückfrage stellt der Aufrufer.
 * @param {string} id
 */
export async function deleteEvent(id) {
  try {
    await withServerRatings(() => apiCall('/api/events/' + encodeURIComponent(id), 'DELETE'));
    await fetchAll();
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) { await handleEventError(err); }
}

/**
 * Event ohne vom Server berechnete, kontobezogene Angaben.
 * @param {any} ev
 * @returns {any}
 */
export function eventPayload(ev) {
  const strip = ({ members, attendees, requests, ...rest }) => rest;
  const out = strip(ev);
  if (Array.isArray(out.concerts)) out.concerts = out.concerts.map(strip);
  return out;
}

/**
 * PUT an event to the server (including its `rev`, so concurrent changes are
 * rejected with 409), reload `state.allEvents` and return the fresh event.
 * @param {any} ev
 * @returns {Promise<any|undefined>} the updated event (or undefined if gone)
 * @throws {ApiError}
 */
export async function patchEvent(ev) {
  await apiCall(`/api/events/${encodeURIComponent(ev.id)}`, 'PUT', eventPayload(ev));
  await reloadEvents();
  return getEvent(ev.id);
}

/**
 * Reload only the catalogue half of state: artists, venue catalogue, and
 * the derived known-bands/known-venues lists.
 */
export async function reloadCatalogue() {
  [state.artists, state.venuesCat, state.knownBands, state.knownVenues] = await Promise.all([
    apiCall('/api/artists'), apiCall('/api/venues-catalogue'),
    apiCall('/api/bands'), apiCall('/api/venues'),
  ]);
}

/**
 * Eigene Tags eines Events/Konzerts sofort anzeigen und speichern; bei einem
 * Fehler zurücknehmen. Tags gehören zum Konto, nicht zum Event.
 * @param {string} eventId
 * @param {string|null} concertId null = Festival
 * @param {any} target Event oder Konzert mit `tags`
 * @param {string} tag
 * @param {boolean} add
 */
async function saveTags(eventId, concertId, target, tag, add) {
  const before = target.tags || [];
  target.tags = before.filter(t => t !== tag).concat(add ? [tag] : []);
  _localEdits++;
  try {
    replaceEvent(await apiCall(`/api/events/${encodeURIComponent(eventId)}/tags`, 'PUT',
      { concert_id: concertId, tags: target.tags }));
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) {
    target.tags = before;
    await handleEventError(err);
  }
}

/**
 * Add or remove a tag on a single concert of a tour, then persist.
 * @param {string} eventId
 * @param {string} concertId
 * @param {string} tag
 * @param {boolean} add
 */
export async function setConcertTag(eventId, concertId, tag, add) {
  const ev = getEvent(eventId);
  if (!ev || ev.event_type !== 'tour') return;
  const conc = (ev.concerts || []).find(c => c.id === concertId);
  if (!conc) return;
  await saveTags(eventId, concertId, conc, tag, add);
}

/**
 * Add or remove a tag on a festival (whole-event tag), then persist.
 * @param {string} eventId
 * @param {string} tag
 * @param {boolean} add
 */
export async function setFestivalTag(eventId, tag, add) {
  const ev = getEvent(eventId);
  if (!ev || ev.event_type !== 'festival') return;
  await saveTags(eventId, null, ev, tag, add);
}

/**
 * Prompt for a support-act name and append it to the concert's
 * `support_present` list, then persist. No-op if the prompt is cancelled.
 * @param {string} eventId
 * @param {string} concertId
 */
export async function promptAddSupport(eventId, concertId) {
  const name = prompt('Support-Act Name:');
  if (!name || !name.trim()) return;
  const ev = structuredClone(getEvent(eventId));
  if (!ev || ev.event_type !== 'tour') return;
  const conc = (ev.concerts || []).find(c => c.id === concertId);
  if (!conc) return;
  if (!conc.support_present) conc.support_present = [];
  if (!conc.support_present.includes(name.trim())) {
    conc.support_present.push(name.trim());
  }
  conc.no_support = false;
  try {
    await patchEvent(ev);
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) { await handleEventError(err, `„${name.trim()}“ wurde nicht gespeichert, bitte erneut hinzufügen.`); }
}

/**
 * Prompt for a band name and append it to the festival's `bands_to_watch`
 * list, then persist. No-op if the prompt is cancelled.
 * @param {string} eventId
 */
export async function promptAddFestivalBand(eventId) {
  const name = prompt('Band Name:');
  if (!name || !name.trim()) return;
  const ev = structuredClone(getEvent(eventId));
  if (!ev || ev.event_type !== 'festival') return;
  if (!ev.bands_to_watch) ev.bands_to_watch = [];
  if (!ev.bands_to_watch.includes(name.trim())) {
    ev.bands_to_watch.push(name.trim());
  }
  try {
    await patchEvent(ev);
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) { await handleEventError(err, `„${name.trim()}“ wurde nicht gespeichert, bitte erneut hinzufügen.`); }
}

/**
 * Toggle the followed-state of an artist on the server and refresh the
 * catalogue. UI re-render (artist list / favourites) is left to the caller.
 * @param {string} artistId
 * @param {boolean} follow
 */
export async function toggleFollow(artistId, follow) {
  if (!artistId) return;
  try {
    await apiCall('/api/artists/' + encodeURIComponent(artistId), 'PUT', { followed: follow });
    await reloadCatalogue();
    window.dispatchEvent(new CustomEvent('datachange')); // Hervorhebung in Lineups
  } catch (err) { showAlert(err.message, 'Fehler'); }
}

/**
 * Upload an artist logo/photo blob and return the stored filename.
 * @param {Blob} blob
 * @param {string|null} [artistName] human-readable name for the file
 * @param {string} [imgType='logo'] 'logo' | 'photo' | 'logo-mono'
 * @param {string} [filename] explicit filename (canvas Blobs have none);
 *   falls back to `blob.name` then 'upload.png'. A named extension is
 *   required — the backend's allowed_file() rejects extensionless blobs.
 * @returns {Promise<string|null>} filename, or null if no blob was given
 */
export async function uploadArtistImg(blob, artistName = null, imgType = 'logo', filename = undefined) {
  if (!blob) return null;
  // `Blob` has no `name` (only `File` does); cast so the fallback works for
  // File uploads while canvas Blobs pass an explicit filename.
  const name = /** @type {any} */ (blob).name;
  const fd = new FormData(); fd.append('logo', blob, filename || name || 'upload.png');
  if (artistName) fd.append('artist', artistName);
  fd.append('type', imgType);
  const r = await fetch('/api/upload-logo', { method: 'POST', body: fd });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(data?.error || STATUS_TEXT[r.status] || 'Upload fehlgeschlagen.', r.status);
  return data.id;
}
