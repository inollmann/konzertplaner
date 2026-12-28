// ══════════════════════════════════════════════════════════════════════
// band-data.js — die eigene Geschichte mit einer Band, ohne DOM
//
// Welche Termine als besucht zählen, legt recap-data.js fest (vorbei, mit
// eigenem Ticket oder Bewertung). Hier zählen davon die, bei denen die Band
// eingetragen ist. Alles stammt aus den eigenen Events des Kontos.
// ══════════════════════════════════════════════════════════════════════

import { artistKey, localIso, ratableActs } from './utils.js';
import { attendedShows } from './recap-data.js';

/** @typedef {import('./recap-data.js').RecapShow & {rating: number|null}} BandShow */

/** Bands eines Termins; beim Festival auch die im Spielplan selbst gewählten. */
function lineup({ ev, fest, c }) {
  if (!fest) return ratableActs(ev, c);
  const picks = new Set(ev.schedule_picks || []);
  return [...(ev.bands_to_watch || []), ...(ev.schedule || []).filter(a => picks.has(a.id)).map(a => a.band)];
}

/** Die eigenen Abende mit einer Band, der neueste zuerst. @param {string} name @returns {BandShow[]} */
export function bandShows(name, now = new Date()) {
  const key = artistKey(name);
  if (!key) return [];
  return attendedShows(localIso(now))
    .filter(show => lineup(show).some(act => artistKey(act) === key))
    .map(show => ({ ...show, rating: show.acts.find(a => artistKey(a.act) === key)?.rating ?? null }))
    .reverse();
}

/** Mittlere Bewertung über alle bewerteten Abende. @param {BandShow[]} shows @returns {number|null} */
export function averageRating(shows) {
  const ratings = shows.flatMap(s => s.rating ?? []);
  return ratings.length ? ratings.reduce((sum, r) => sum + r, 0) / ratings.length : null;
}

/** In welchem Rahmen die Band gespielt hat: eigene Tour, „mit <Headliner>“ oder Festival. @param {BandShow} show */
export function showContext({ ev, fest, title }, name) {
  if (fest) return title;
  const key = artistKey(name), heads = [].concat(ev.artist || []).filter(Boolean);
  if (heads.some(h => artistKey(h) === key)) return ev.tour_name || '';
  return heads.length ? `mit ${heads.join(' + ')}` : ev.tour_name || '';
}
