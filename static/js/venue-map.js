// ══════════════════════════════════════════════════════════════════════
// venue-map.js — Google-Maps-Karte zu einer Venue in den Event-Details
//
// Google erfährt erst etwas, wenn man „Karte anzeigen“ antippt. Danach laden
// Karten bis zum Neuladen der Seite direkt.
// ══════════════════════════════════════════════════════════════════════

import { icon } from './icons.js';

let allowed = false;

/** @param {string} query schon URL-kodiert @param {number} zoom */
const embedUrl = (query, zoom) => `https://maps.google.com/maps?q=${query}&t=&z=${zoom}&ie=UTF8&iwloc=&output=embed`;

/** @param {string} query @param {number} zoom */
const frameHtml = (query, zoom) =>
  `<iframe src="${embedUrl(query, zoom)}" title="Google Maps" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe>`;

/**
 * Karte oder Platzhalter, dazu Zoom (nur mit Karte) und der Link zu Google Maps.
 * Der Name steht nur URL-kodiert im HTML, die Handler lesen ihn aus `data-query`.
 */
export function venueMapHtml(venue, city, zoom = 15) {
  if (!venue) return '';
  const query = encodeURIComponent(`${venue}, ${city || ''}`.replace(/,\s*$/, ''));
  const map = allowed ? frameHtml(query, zoom) : `<div class="venue-map-ph">
      <button type="button" class="unstyled venue-map-show" onclick="event.stopPropagation();showVenueMap(this)">${icon('map-pin')} Karte anzeigen</button>
      <small>Dafür wird Google Maps geladen.</small>
    </div>`;
  return `<div class="venue-map" data-zoom="${zoom}" data-query="${query}">
    ${map}
    <div class="venue-map-controls">
      <button type="button" class="unstyled venue-map-zoom" onclick="event.stopPropagation();zoomVenueMap(this,-1)">− Zoom out</button>
      <button type="button" class="unstyled venue-map-zoom" onclick="event.stopPropagation();zoomVenueMap(this,1)">+ Zoom in</button>
      <a class="venue-map-link" href="https://www.google.com/maps/search/?api=1&query=${query}" target="_blank">In Google Maps öffnen ${icon('arrow-right')}</a>
    </div>
  </div>`;
}

/** Ersetzt den Platzhalter durch die Karte. @param {HTMLElement} button */
export function showVenueMap(button) {
  allowed = true;
  const map = /** @type {HTMLElement} */ (button.closest('.venue-map'));
  map.querySelector('.venue-map-ph').outerHTML = frameHtml(map.dataset.query, Number(map.dataset.zoom));
  // Der Knopf ist weg: Die Tastatur macht beim Zoom weiter.
  /** @type {HTMLElement} */ (map.querySelector('.venue-map-zoom')).focus({ preventScroll: true });
}

/** @param {HTMLElement} button @param {number} step */
export function zoomVenueMap(button, step) {
  const map = /** @type {HTMLElement} */ (button.closest('.venue-map'));
  const zoom = Math.min(20, Math.max(3, Number(map.dataset.zoom) + step));
  map.dataset.zoom = String(zoom);
  map.querySelector('iframe').src = embedUrl(map.dataset.query, zoom);
}
