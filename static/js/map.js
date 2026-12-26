// ══════════════════════════════════════════════════════════════════════
// map.js — Karte: Marker je Venue, Suche nach Positionen, Setzen von Hand
//
// Die Positionen liegen am Venue-Katalog und gelten für alle Konten. Bei
// Nominatim fragt nur der Server nach (geocoding.py). Hier kommt zuerst alles
// Bekannte in einer Anfrage, danach wird Fehlendes Ort für Ort gesucht, solange
// der Tab offen ist. Jeder Aufbau erhöht `mapRun`; ein überholter hört nach
// seinem nächsten `await` auf.
//
// `L` ist das Global von Leaflet, das `initMap()` über vendor.js lädt. Die
// Inline-`onclick`s der Popups laufen über globals.js.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, jsArg } from './utils.js';
import { eventVisible } from './filters.js';
import { sharingEnabled } from './access.js';
import { icon } from './icons.js';
import { apiCall } from './api.js';
import { showAlert, showConfirm } from './ui.js';
import { loadLeaflet, showNotice } from './vendor.js';

/** @typedef {{lat: number, lon: number}} Position */
/**
 * Ein Ort mit seinen Events. `id` fehlt, solange er nicht im Katalog steht,
 * `search` heißt: Die Position ist unbekannt und wurde noch nicht gesucht.
 * @typedef {{venue: string, city: string, concerts: {title: string, date: string, type: string}[],
 *   id: string|null, lat: number|null, lon: number|null, search: boolean}} Place
 */

/** Zu viele Suchen gleichzeitig (429): so oft und in diesem Abstand erneut versuchen. */
const SEARCH_TRIES = 20;
const SEARCH_RETRY_MS = 3000;

let mapInstance = null;
let mapRun = 0;
/** Was die Karte gerade zeigt. @type {Place[]} */
let shown = [];
/** Marker nach Position; Orte an derselben Stelle teilen sich einen. @type {Map<string, {marker: any, places: Place[]}>} */
const markers = new Map();
/** Hat jemand die Karte bewegt, verschiebt sie sich nicht mehr von selbst. */
let mapTouched = false;

/** Verschieben eines Markers oder Setzen eines neuen (`isNew`), bis zum Speichern.
 *  @type {{place: Place, marker: any, isNew: boolean, onClick: (e: any) => void, onDragEnd: () => void}|null} */
let editing = null;

const isStale = run => run !== mapRun || state.currentTab !== 'map';

// ── Suche ────────────────────────────────────────────────────────────

/** @param {string} url @param {any} [body] @returns {Promise<any>} */
async function searchPosition(url, body = undefined) {
  for (let i = 1; ; i++) {
    try { return await apiCall(url, 'POST', body); } catch (err) {
      if (err.status !== 429 || i === SEARCH_TRIES) throw err;
    }
    await new Promise(r => setTimeout(r, SEARCH_RETRY_MS));
  }
}

/** Positionen von Städten, solange die Seite offen ist. @type {Map<string, Position|null>} */
const cities = new Map();
const cityKey = city => (city || '').trim().toLowerCase();

/**
 * Bekannte Positionen von Städten in einer Anfrage, ohne zu suchen. Schlüssel
 * ist der kleingeschriebene Name; `null` heißt nicht gefunden.
 * @param {string[]} names
 * @returns {Promise<Record<string, Position|null>>}
 */
export async function knownCities(names) {
  const keys = [...new Set(names.map(cityKey))].filter(Boolean);
  const unknown = keys.filter(k => !cities.has(k));
  if (unknown.length) {
    try {
      const found = await apiCall('/api/city-locations', 'POST', { cities: unknown });
      Object.entries(found).forEach(([key, pos]) => cities.set(key, pos));
    } catch (e) { console.error('Positionen der Städte:', e); }
  }
  return Object.fromEntries(keys.filter(k => cities.has(k)).map(k => [k, cities.get(k)]));
}

/**
 * Position einer Stadt, wenn nötig über die Suche des Servers.
 * @param {string} city
 * @returns {Promise<Position|null>} `null`: nicht gefunden
 * @throws {ApiError} die Suche ist nicht möglich
 */
export async function geocodeCity(city) {
  const key = cityKey(city);
  if (!key) return null;
  if (!(key in await knownCities([city]))) {
    cities.set(key, await searchPosition('/api/city-locations/locate', { city: city.trim() }));
  }
  return cities.get(key) ?? null;
}

/** Id des Ortes im Katalog. Fehlt er dort (z. B. gelöscht), wird er angelegt. @param {Place} place */
async function venueUrl(place) {
  if (!place.id) {
    place.id = (await apiCall('/api/venues-catalogue', 'POST', { name: place.venue, city: place.city })).id;
  }
  return '/api/venues-catalogue/' + encodeURIComponent(place.id);
}

// ── Aufbau ───────────────────────────────────────────────────────────

/** Orte der gefilterten Events, noch ohne Position. @returns {Place[]} */
function visiblePlaces() {
  /** @type {Map<string, Place>} */
  const places = new Map();
  const add = (venue, city, concert) => {
    if (!venue || !city) return;
    const key = `${venue}|${city}`;
    if (!places.has(key)) places.set(key, { venue, city, concerts: [], id: null, lat: null, lon: null, search: true });
    places.get(key).concerts.push(concert);
  };
  for (const ev of state.allEvents.filter(e => eventVisible(e))) {
    if (ev.event_type === 'festival') {
      add(ev.venue, ev.city, { title: ev.name, date: ev.date, type: 'festival' });
    } else {
      const title = Array.isArray(ev.artist) ? ev.artist.join(' + ') : ev.artist;
      for (const c of ev.concerts || []) add(c.venue, c.city, { title, date: c.date, type: 'tour' });
    }
  }
  return [...places.values()];
}

/**
 * Karte beim Öffnen des Tabs anlegen oder auf den aktuellen Stand bringen
 * (Filter, Events, Positionen) und fehlende Positionen suchen. Kann Leaflet
 * nicht geladen werden, bleibt eine Meldung, und der nächste Aufruf versucht es
 * erneut.
 */
export async function initMap() {
  const mapEl = document.getElementById('map');
  if (!mapEl) return;
  const run = ++mapRun;
  if (!mapInstance) {
    try {
      await loadLeaflet();
    } catch (e) {
      console.error('Leaflet:', e);
      if (run === mapRun) showNotice(mapEl, 'Die Karte konnte nicht geladen werden. Prüfe die Verbindung und öffne den Tab erneut.');
      return;
    }
    if (isStale(run) || !createMap(mapEl)) return;
  }
  mapInstance.invalidateSize();
  await showPlaces(run, false);
}

/** Nach einer Änderung der Filter. */
export function resetMap() {
  if (state.currentTab === 'map') initMap();
}

function createMap(mapEl) {
  try {
    mapEl.innerHTML = ''; // „Lade Karte...“ schiene sonst durch ladende Kacheln
    mapInstance = L.map('map').setView([51.1657, 10.4515], 6);
  } catch (e) {
    console.error('Karte:', e);
    showNotice(mapEl, 'Die Karte konnte nicht angezeigt werden.');
    return false;
  }
  try {
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap',
      maxZoom: 18
    }).addTo(mapInstance);
  } catch (e) {
    console.error('Error adding tile layer:', e);
  }
  ['pointerdown', 'wheel'].forEach(type =>
    mapEl.addEventListener(type, () => { mapTouched = true; }, { passive: true }));
  return true;
}

/**
 * Bekannte Positionen laden und zeichnen, danach die fehlenden suchen.
 * @param {number} run
 * @param {boolean} keepView Ausschnitt behalten
 */
async function showPlaces(run, keepView) {
  const places = visiblePlaces();
  if (places.length) {
    try {
      /** @type {any[]} */
      const known = await apiCall('/api/venue-locations');
      const byName = new Map(known.map(k => [`${k.venue}|${k.city}`, k]));
      for (const place of places) {
        const k = byName.get(`${place.venue}|${place.city}`);
        if (k) Object.assign(place, { id: k.id, lat: k.lat, lon: k.lon, search: k.search });
      }
    } catch (e) {
      console.error('Positionen:', e);
      if (!isStale(run)) showStatus('Die Positionen konnten nicht geladen werden.');
      return;
    }
  }
  if (isStale(run)) return;

  // Unverändert: Ausschnitt, offene Popups und begonnene Änderungen bleiben.
  if (JSON.stringify(places) !== JSON.stringify(shown)) {
    stopEditing();
    markers.forEach(g => g.marker.remove());
    markers.clear();
    shown = places;
    shown.forEach(addMarker);
    if (!keepView) fitMarkers();
  }
  showUnrecognized(false);
  await searchMissing(run);
}

/** Einen Ort nach dem anderen suchen, bis der Tab verlassen oder neu aufgebaut wird. */
async function searchMissing(run) {
  const missing = shown.filter(p => p.search);
  let failed = false;
  for (const [i, place] of missing.entries()) {
    const left = missing.length - i;
    showStatus(left === 1 ? 'Suche noch einen Ort …' : `Suche noch ${left} Orte …`);
    try {
      const found = await searchPosition(await venueUrl(place) + '/locate');
      if (shown.includes(place)) {
        Object.assign(place, { lat: found.lat, lon: found.lon, search: false });
        addMarker(place);
      }
    } catch (e) {
      failed = true;
      // 404: Der Eintrag wurde inzwischen gelöscht. Sonst träfe es auch die übrigen.
      if (e.status !== 404) {
        console.error('Ortssuche:', e);
        break;
      }
    }
    if (isStale(run)) return;
    showUnrecognized(false);
  }
  if (isStale(run)) return;
  showStatus(failed ? 'Nicht alle Orte konnten gesucht werden. Öffne den Tab später erneut.' : '');
  if (failed) showUnrecognized(true);
  if (missing.length && !mapTouched) fitMarkers();
}

function fitMarkers() {
  mapTouched = false;
  if (!markers.size) return;
  const group = L.featureGroup([...markers.values()].map(g => g.marker));
  mapInstance.fitBounds(group.getBounds().pad(0.1), { maxZoom: 15 });
}

/** Hinweis neben der Legende. @param {string} text */
function showStatus(text) {
  let el = document.getElementById('map-status');
  if (!el) {
    el = document.createElement('div');
    el.id = 'map-status';
    el.className = 'map-legend-item';
    el.setAttribute('role', 'status');
    document.getElementById('map-legend')?.append(el);
  }
  el.textContent = text;
}

/** Orte ohne Position auflisten. @param {boolean} all auch die, deren Suche nicht möglich war */
function showUnrecognized(all) {
  const places = shown.filter(p => p.lat === null && (all || !p.search));
  document.getElementById('unrecognized-venues').style.display = places.length ? 'block' : 'none';
  const html = places.map(v =>
    `<div class="unrecognized-item">
      <div class="unrecognized-info"><span>${esc(v.venue)}</span> <span>${esc(v.city)}</span></div>
      <button class="btn-sm" onclick="addUnrecognizedVenueMarker(${jsArg(v.venue)}, ${jsArg(v.city)})">${icon('map-pin')} Markieren</button>
    </div>`
  ).join('');
  const list = document.getElementById('unrecognized-venues-list');
  // Nur bei Änderungen, sonst verlöre ein Knopf während der Suche den Fokus.
  if (list.dataset.html !== html) {
    list.dataset.html = html;
    list.innerHTML = html;
  }
}

// ── Marker ───────────────────────────────────────────────────────────

function markerIcon(places) {
  const types = new Set(places.flatMap(p => p.concerts.map(c => c.type)));
  const typeClass = types.size > 1 ? 'mixed' : [...types][0];
  const count = places.reduce((n, p) => n + p.concerts.length, 0);
  return L.divIcon({
    className: 'venue-marker',
    html: `<div class="venue-marker-inner ${typeClass}"><span>${count}</span></div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });
}

function markerPopup(places) {
  const { venue, city } = places[0];
  const concertsList = places.flatMap(p => p.concerts).map(c =>
    `<div class="venue-popup-concert">
      <span class="venue-popup-type ${c.type}">${c.type === 'festival' ? icon('disc') : icon('music')}</span>
      <span class="venue-popup-title">${esc(c.title)}</span>
      <span class="venue-popup-date">${esc(c.date)}</span>
    </div>`
  ).join('');
  return `
    <div class="venue-popup">
      <div class="venue-popup-header">${esc(venue)}</div>
      <div class="venue-popup-city">${icon('map-pin')} ${esc(city)}</div>
      <div class="venue-popup-list">${concertsList}</div>
      <div style="display: flex; gap: 8px; margin-top: 10px;">
        <button class="venue-popup-edit" onclick="editVenueMarker(this, ${jsArg(venue)}, ${jsArg(city)})">${icon('map-pin')} Bearbeiten</button>
        <button class="venue-popup-delete" onclick="deleteVenueMarker(${jsArg(venue)}, ${jsArg(city)})">${icon('trash-2')} Löschen</button>
      </div>
    </div>
  `;
}

/** Einen Ort einzeichnen, bei gleicher Position in den vorhandenen Marker. @param {Place} place */
function addMarker(place) {
  if (place.lat === null) return;
  const key = `${place.lat},${place.lon}`;
  const group = markers.get(key);
  if (group) {
    group.places.push(place);
    group.marker.setIcon(markerIcon(group.places));
    if (editing?.marker !== group.marker) group.marker.setPopupContent(markerPopup(group.places));
    return;
  }
  const marker = L.marker([place.lat, place.lon], { icon: markerIcon([place]) }).addTo(mapInstance);
  marker.bindPopup(markerPopup([place]));
  markers.set(key, { marker, places: [place] });
}

const findPlace = (venue, city) => shown.find(p => p.venue === venue && p.city === city);

// ── Position von Hand ────────────────────────────────────────────────

/** Marker zum Ziehen freigeben; ein Klick auf die Karte setzt ihn dorthin. */
function startEditing(place, marker, isNew) {
  const onClick = e => { marker.setLatLng(e.latlng).openPopup(); };
  const onDragEnd = () => { marker.openPopup(); }; // ohne Argument: das wäre die Position
  editing = { place, marker, isNew, onClick, onDragEnd };
  marker.dragging.enable();
  marker.on('dragend', onDragEnd);
  mapInstance.on('click', onClick);
  marker.unbindPopup().bindPopup(`
    <div style="min-width: 150px; text-align: center;">
      <b>${esc(place.venue)}</b><br>
      <span style="color: #666; font-size: 12px;">${esc(place.city)}</span><br><br>
      <span style="font-size: 11px; color: var(--muted);">Ziehe den Marker oder klicke auf die Karte</span><br><br>
      <button class="btn-save-marker" onclick="${isNew ? 'saveUnrecognizedVenueMarker' : 'saveEditedVenueMarker'}()">${icon('save')} Speichern</button>
    </div>
  `, { closeOnClick: false }).openPopup();
}

/** Bearbeiten beenden: ein neuer Marker verschwindet, ein vorhandener kehrt zurück. */
function stopEditing() {
  if (!editing) return;
  const { place, marker, isNew, onClick, onDragEnd } = editing;
  editing = null;
  mapInstance.off('click', onClick);
  if (isNew) { marker.remove(); return; }
  marker.off('dragend', onDragEnd);
  marker.dragging.disable();
  marker.setLatLng([place.lat, place.lon]);
  const group = [...markers.values()].find(g => g.marker === marker);
  marker.unbindPopup();
  if (group) marker.bindPopup(markerPopup(group.places));
}

/**
 * Knopf „Bearbeiten“ im Popup eines Markers.
 * @param {HTMLButtonElement} _btn
 * @param {string} venue
 * @param {string} city
 */
export function editVenueMarker(_btn, venue, city) {
  const place = findPlace(venue, city);
  const group = place && [...markers.values()].find(g => g.places.includes(place));
  if (!group) return;
  stopEditing();
  startEditing(place, group.marker, false);
}

/**
 * Knopf „Markieren“ in der Liste der unbekannten Orte: neuer Marker in der
 * Stadt oder, wenn auch sie unbekannt ist, in der Mitte der Karte.
 * @param {string} venue
 * @param {string} city
 */
export async function addUnrecognizedVenueMarker(venue, city) {
  const place = findPlace(venue, city);
  if (!mapInstance || !place) return;
  stopEditing();
  const run = mapRun;
  /** @type {Position|null} */
  let start = null;
  try { start = await geocodeCity(city); } catch (e) { console.error('Ortssuche:', e); }
  if (isStale(run) || !shown.includes(place)) return;
  stopEditing(); // inzwischen einen anderen Ort begonnen
  mapTouched = true;
  if (start) mapInstance.setView([start.lat, start.lon], 13);
  startEditing(place, L.marker(start ? [start.lat, start.lon] : mapInstance.getCenter()).addTo(mapInstance), true);
}

async function saveEditing() {
  if (!editing) return;
  const { place, marker } = editing;
  const { lat, lng } = marker.getLatLng().wrap(); // die Karte wiederholt sich seitlich
  try {
    await apiCall(await venueUrl(place) + '/location', 'PUT', { lat, lon: lng });
  } catch (err) { showAlert(err.message, 'Fehler'); return; }
  stopEditing();
  showAlert(`Position von "${place.venue}" gespeichert:\n${lat.toFixed(5)}, ${lng.toFixed(5)}`);
  await showPlaces(++mapRun, true);
}

/** Knopf „Speichern“ beim Verschieben. */
export function saveEditedVenueMarker() { return saveEditing(); }

/** Knopf „Speichern“ beim Setzen eines unbekannten Ortes. */
export function saveUnrecognizedVenueMarker() { return saveEditing(); }

/**
 * Knopf „Löschen“ im Popup: Der Ort kommt zurück in die Liste der unbekannten.
 * Der Server sucht ihn nicht erneut, sonst käme dieselbe Position wieder.
 * @param {string} venue
 * @param {string} city
 */
export function deleteVenueMarker(venue, city) {
  const forAll = sharingEnabled() ? ' Das gilt für alle Konten.' : '';
  showConfirm(`Möchtest du den Marker für "${venue}" in ${city} wirklich löschen? Der Veranstaltungsort wird wieder in die Liste der unbekannten Orte aufgenommen.${forAll}`, async () => {
    const place = findPlace(venue, city);
    if (!place) return;
    try {
      await apiCall(await venueUrl(place) + '/location', 'DELETE');
    } catch (err) { showAlert(err.message, 'Fehler'); return; }
    await showPlaces(++mapRun, true);
  });
}
