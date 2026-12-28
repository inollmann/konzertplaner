// ══════════════════════════════════════════════════════════════════════
// backup.js — Regeln für Backup und Wiederherstellung, ohne DOM und Server
//
// Der Server vergibt beim Import neue Event- und Bild-IDs. Hier steht, was
// ein Backup enthält, woran ein schon vorhandenes Event erkannt wird und wie
// Bewertungen auf die neuen IDs umziehen. Ablauf und Anzeige: tools.js.
// ══════════════════════════════════════════════════════════════════════

import { eventPayload } from './api.js';

export const BACKUP_VERSION = 4;

export const EVENT_IMAGES = ['poster', 'logo'];
export const ARTIST_IMAGES = ['logo', 'photo', 'logo_mono'];

/** Bildtypen, die der Server annimmt, mit der dafür nötigen Dateiendung. */
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const list = v => Array.isArray(v) ? v : [];
const text = v => typeof v === 'string' ? v : '';

// ── Inhalt des Backups ────────────────────────────────────────────────

/** Event ohne kontobezogene Angaben, für Backup und Import. @param {any} ev */
export function portableEvent(ev) {
  const { owner, access, shares, rev, ...rest } = eventPayload(ev); // owner/access/shares: Backups aus 0.4.0
  return rest;
}

/**
 * Event aus einem Backup für den Import. Vor Version 3 gab es nur ein
 * Notizfeld, und das war persönlich gemeint: es darf beim späteren Teilen
 * nicht für andere sichtbar werden.
 * @param {any} ev
 * @param {number} version
 */
export function backupEvent(ev, version) {
  const out = portableEvent(ev);
  return version >= 3 || out.note ? out : { ...out, note: out.comment || '', comment: '' };
}

/** IDs aller Bilder von Events und Künstlern, jede einmal. @param {any[]} events @param {any[]} artists */
export function imageIds(events, artists) {
  const ids = [
    ...events.flatMap(e => EVENT_IMAGES.map(k => e[k])),
    ...artists.flatMap(a => ARTIST_IMAGES.map(k => a[k])),
  ];
  return [...new Set(ids.filter(id => id && typeof id === 'string'))];
}

/**
 * Backup-Datei prüfen und auf die Form der aktuellen Version bringen.
 * @param {any} data
 * @returns {{events: any[], artists: any[], venues: any[], images: Record<string, any>, ratings: any, settings: any, notifications: any[] | null, tickets: any[]}}
 */
export function readBackup(data) {
  if (!isObject(data) || !data.version || !Array.isArray(data.events)) {
    throw new Error('Ungültiges Backup-Format');
  }
  const version = Number(data.version) || 1;
  if (version > BACKUP_VERSION) {
    throw new Error('Das Backup stammt aus einer neueren Version der App. Bitte aktualisiere sie zuerst.');
  }
  return {
    events: data.events.filter(isObject).map(e => backupEvent(
      Array.isArray(e.concerts) ? { ...e, concerts: e.concerts.filter(isObject) } : e, version)),
    artists: list(data.artists).filter(a => isObject(a) && text(a.name)),
    venues: list(data.venues).filter(v => isObject(v) && text(v.name)),
    images: isObject(data.images) ? data.images : {},
    ratings: isObject(data.ratings) ? data.ratings : {},
    settings: isObject(data.settings) ? data.settings : {},
    notifications: Array.isArray(data.notifications) ? data.notifications : null,
    tickets: list(data.tickets).filter(t => isObject(t) && text(t.event)).map(t => ({
      event: t.event, concert: text(t.concert), status: text(t.status), place: text(t.place), files: list(t.files).filter(isObject),
    })),
  };
}

/**
 * Eingebettetes Bild als Datei zum Hochladen, `null` wenn es fehlt oder unbrauchbar ist.
 * @param {Record<string, any>} images
 * @param {string} id
 * @returns {{blob: Blob, filename: string} | null}
 */
export function embeddedImage(images, id) {
  const img = Object.hasOwn(images, id) ? images[id] : null;
  if (!isObject(img) || !Object.hasOwn(IMAGE_EXT, img.mime) || !text(img.data)) return null;
  try {
    const bytes = Uint8Array.from(atob(img.data), c => c.charCodeAt(0));
    return { blob: new Blob([bytes], { type: img.mime }), filename: `backup.${IMAGE_EXT[img.mime]}` };
  } catch { return null; }
}

// ── Eigene Tickets ────────────────────────────────────────────────────

/**
 * Hinterlegte Tickets eines Events, noch ohne Inhalt der Dateien. Dateien zu
 * entfernten Terminen kommen zum ersten, den es noch gibt.
 * @param {any} ev Event vom Server
 * @returns {{event: string, concert: string, status: string, place: string, files: any[]}[]}
 */
export function backupTickets(ev) {
  const targets = ev.event_type === 'festival' ? [{ id: '', ticket: ev.ticket }] : list(ev.concerts);
  const lost = list(ev.lost_tickets).flatMap(t => t.files);
  return targets.map((c, i) => ({
    event: ev.id, concert: c.id, status: c.ticket?.status || '', place: c.ticket?.place || '',
    files: [...(c.ticket?.files || []), ...(i ? [] : lost)],
  })).filter(t => t.status || t.files.length);
}

/**
 * Termin auf diesem Server zu einem Termin aus dem Backup: derselbe, sonst der
 * mit gleichem Datum und Ort.
 * @param {any} source Event aus dem Backup
 * @param {any} own Event vom Server
 * @param {string} concertId leer beim Festival
 * @param {CatalogueNames} names
 * @returns {any|null} Konzert oder Festival
 */
export function ticketTarget(source, own, concertId, names) {
  if (!concertId) return own.event_type === 'festival' ? own : null;
  const concerts = list(own.concerts);
  const same = concerts.find(c => c.id === concertId);
  if (same) return same;
  const old = list(source.concerts).find(c => c.id === concertId);
  const key = (c, n) => JSON.stringify([text(c.date), ...n.placeKey(c.venue, c.city)]);
  return (old && concerts.find(c => key(c, new CatalogueNames()) === key(old, names))) || null;
}

/** Eingebettete Ticketdatei, `null` wenn sie unbrauchbar ist. @param {any} file @returns {Blob|null} */
export function ticketBlob(file) {
  if (!text(file.data)) return null;
  try { return new Blob([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))], { type: text(file.mime) }); } catch { return null; }
}

// ── Vorhandene Events erkennen ────────────────────────────────────────

/** Vergleichsform eines Namens, wie `name_key` in catalogue.py. @param {any} name */
export function nameKey(name) {
  // Erst groß, dann klein: So gilt auch „ß“ gleich „ss“.
  return text(name).normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC')
    .split(/\s+/).filter(Boolean).join(' ');
}

/** Stadt am Anfang oder Ende des Venue-Namens weglassen: „palladium köln“ → „palladium“. */
function withoutCity(name, city) {
  if (!city) return name;
  for (const word of [`(${city})`, city]) {
    const free = word !== city; // in Klammern braucht es kein Trennzeichen
    let rest = '';
    if (name.endsWith(word) && (free || /[ ,\-–—/]$/.test(name.slice(0, -word.length)))) rest = name.slice(0, -word.length);
    else if (name.startsWith(word) && (free || /^[ ,\-–—/]/.test(name.slice(word.length)))) rest = name.slice(word.length);
    rest = rest.replace(/^[ ,\-–—/]+|[ ,\-–—/]+$/g, '');
    if (rest) return rest;
  }
  return name;
}

/**
 * Schreibweisen, die der Server für Namen aus dem Backup verwendet (z. B. nach
 * dem Zusammenlegen doppelter Katalogeinträge).
 */
export class CatalogueNames {
  constructor() {
    /** @type {Map<string, string>} */
    this._artists = new Map();
    /** @type {Map<string, {name: string, city: string}>} */
    this._venues = new Map();
  }

  /** @param {string} name @param {any} entry Antwort des Servers */
  addArtist(name, entry) {
    if (entry?.name) this._artists.set(nameKey(name), entry.name);
  }

  /** @param {any} venue @param {any} entry Antwort des Servers */
  addVenue(venue, entry) {
    if (entry?.name) this._venues.set(JSON.stringify([nameKey(venue.name), nameKey(venue.city)]), entry);
  }

  /** @param {any} name */
  artistKey(name) {
    const key = nameKey(name);
    return nameKey(this._artists.get(key) ?? key);
  }

  /** @param {any} name @param {any} city @returns {[string, string]} */
  placeKey(name, city) {
    const key = /** @type {[string, string]} */ ([nameKey(name), nameKey(city)]);
    const entry = this._venues.get(JSON.stringify(key));
    const [n, c] = entry ? [nameKey(entry.name), nameKey(entry.city)] : key;
    return [withoutCity(n, c), c];
  }
}

/**
 * Inhalt eines Events zum Vergleichen: Art, Künstler bzw. Name und alle
 * Termine mit Venue und Stadt.
 * @param {any} ev
 * @param {CatalogueNames} [names]
 */
export function eventKey(ev, names = new CatalogueNames()) {
  const day = d => [text(d.date), text(d.end_date), ...names.placeKey(d.venue, d.city)];
  if (ev.event_type === 'festival') return JSON.stringify(['festival', nameKey(ev.name), day(ev)]);
  const artists = Array.isArray(ev.artist) ? ev.artist : [ev.artist];
  const days = list(ev.concerts).filter(isObject).map(c => JSON.stringify(day(c))).sort();
  const acts = [...new Set(artists.map(a => names.artistKey(a)).filter(Boolean))].sort();
  // Ohne Termine unterscheidet nur der Tourname zwei Touren desselben Künstlers.
  return JSON.stringify(['tour', acts, days.length ? days : nameKey(ev.tour_name)]);
}

/**
 * Zu jedem Event aus dem Backup das Gegenstück in der eigenen Liste, sonst
 * `null`. Gibt es mehrere gleiche, bekommt möglichst jedes sein eigenes.
 * @param {any[]} backupEvents
 * @param {any[]} ownEvents
 * @param {CatalogueNames} [names]
 * @returns {(any|null)[]}
 */
export function matchEvents(backupEvents, ownEvents, names) {
  const byId = new Map(ownEvents.map(e => [e.id, e]));
  const matches = backupEvents.map(e => byId.get(e.id) ?? null);
  const taken = new Set(matches.filter(Boolean));
  const byKey = new Map();
  for (const e of ownEvents) {
    const key = eventKey(e);
    byKey.set(key, [...(byKey.get(key) ?? []), e]);
  }
  return backupEvents.map((e, i) => {
    if (matches[i]) return matches[i];
    const same = byKey.get(eventKey(e, names)) ?? [];
    const hit = same.find(o => !taken.has(o)) ?? same[0] ?? null;
    if (hit) taken.add(hit);
    return hit;
  });
}

/**
 * Bewertungen auf die IDs dieses Servers umschreiben. Bewertungen zu Events,
 * die es hier nicht gibt, fallen weg, ebenso gelöschte (`null`).
 * @param {any} ratings `{eventId: {act: value}}`
 * @param {Map<string, string>} ids alte Event-ID → neue
 * @returns {Record<string, Record<string, any>>}
 */
export function mapRatings(ratings, ids) {
  /** @type {Record<string, Record<string, any>>} */
  const out = {};
  for (const [oldId, acts] of Object.entries(ratings)) {
    const id = ids.get(oldId);
    if (!id || !isObject(acts)) continue;
    const rated = Object.entries(acts).filter(([, value]) => value !== null);
    if (rated.length) out[id] = { ...out[id], ...Object.fromEntries(rated) };
  }
  return out;
}

/**
 * Was einem vorhandenen Künstler fehlt und das Backup kennt. Vorhandenes bleibt.
 * @param {any} artist aus dem Backup
 * @param {any} entry auf dem Server
 * @returns {{images: string[], fields: Record<string, any>}}
 */
export function artistGaps(artist, entry) {
  /** @type {Record<string, any>} */
  const fields = {};
  if (artist.followed === true && !entry.followed) fields.followed = true;
  // Name und ID bei Eventim gehören zusammen.
  if (!entry.eventim_name && !entry.eventim_id) {
    for (const key of ['eventim_name', 'eventim_id']) if (artist[key]) fields[key] = artist[key];
  }
  return { images: ARTIST_IMAGES.filter(k => artist[k] && !entry[k]), fields };
}

// ── Ablauf ────────────────────────────────────────────────────────────

/**
 * `fn` für alle Einträge ausführen, höchstens `limit` gleichzeitig.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} fn
 */
export async function eachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {{imported: number, skipped: number, rejected: number, withoutImages: number, catalogue: number, tickets?: number, ratingsFailed: boolean}} r
 * @returns {{text: string, ok: boolean}}
 */
export function importSummary(r) {
  const parts = [
    `${count(r.imported, 'Event', 'Events')} importiert`,
    r.skipped && `${r.skipped} schon vorhanden und übersprungen`,
    r.rejected && `${count(r.rejected, 'Event', 'Events')} abgelehnt`,
    r.catalogue && `${count(r.catalogue, 'Künstler oder Venue', 'Künstler oder Venues')} abgelehnt`,
    r.withoutImages && `${count(r.withoutImages, 'Eintrag', 'Einträge')} ohne vollständige Bilder`,
    r.tickets && `${count(r.tickets, 'Ticket', 'Tickets')} nicht vollständig übernommen`,
    r.ratingsFailed && 'Bewertungen konnten nicht gespeichert werden, bitte erneut importieren',
  ].filter(Boolean);
  return {
    text: `Backup eingelesen: ${parts.join(', ')}.`,
    ok: !(r.rejected || r.catalogue || r.withoutImages || r.tickets || r.ratingsFailed),
  };
}
