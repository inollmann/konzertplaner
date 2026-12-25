// ══════════════════════════════════════════════════════════════════════
// ratings.js — per-event act ratings (1–10) and rendering helpers
//
// Ratings live in `state.ratings` (persisted to localStorage under
// `kp-ratings`) as `ratings[eventId][actName] = 1..10 | null`. Mutations
// go through `setRating`/`resetRating`, which dispatch a `ratingchange`
// CustomEvent on `window` so the UI layer (main.js) can re-render the
// affected views. `refreshAfterRating` is kept as a thin wrapper that
// dispatches the same event, so legacy inline callers keep working via
// the window globals.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { artistKey, esc, eventActs, fmtDateShort, jsArg, localIso, pipColor, ratedConcert } from './utils.js';
import { icon } from './icons.js';
import { saveRating } from './api.js';
import { play, SPRING } from './motion.js';

/** Persist `state.ratings` to localStorage (instant UI cache) and push the
 *  changed rating to the server (debounced) so it syncs across devices. */
function persistRating(eventId, act, val) {
  localStorage.setItem('kp-ratings', JSON.stringify(state.ratings));
  saveRating(eventId, act, val);
}

/**
 * Read the stored rating for `act` on event `eventId`, or `null` if unset.
 * @param {string} eventId
 * @param {string} act
 * @returns {number|null}
 */
export function getRating(eventId, act) {
  // hasOwn: IDs und Namen fremder Events könnten „constructor“ o. ä. heißen.
  const own = Object.hasOwn(state.ratings, eventId) ? state.ratings[eventId] : null;
  return own && Object.hasOwn(own, act) ? own[act] ?? null : null;
}

/**
 * Store `val` as the rating for `act` on event `eventId`, persist it, and
 * notify the UI via the `ratingchange` CustomEvent.
 * @param {string} eventId
 * @param {string} act
 * @param {number} val
 */
export function setRating(eventId, act, val) {
  if (!Object.hasOwn(state.ratings, eventId)) state.ratings[eventId] = {};
  state.ratings[eventId][act] = val;
  persistRating(eventId, act, val);
  refreshAfterRating(eventId);
  springPips(act, val);
}

/** Gewählte Balken der gerade bewerteten Band federn der Reihe nach hoch. */
function springPips(act, val) {
  for (const row of document.querySelectorAll('#detail-panel .rating-row')) {
    if (row.querySelector('.rating-label').textContent !== act) continue;
    [...row.querySelectorAll('.rating-pip')].slice(0, val).forEach((pip, i) => {
      play(pip, [{ scale: '1 .4' }, { scale: '1 1.5', offset: .5 }, { scale: '1 1' }], { duration: 200, delay: i * 15, easing: SPRING, fill: 'backwards' });
    });
  }
}

/**
 * Clear the rating for `act` on event `eventId`, persist, and notify the
 * UI via the `ratingchange` CustomEvent.
 * @param {string} eventId
 * @param {string} act
 */
export function resetRating(eventId, act) {
  if (Object.hasOwn(state.ratings, eventId)) delete state.ratings[eventId][act];
  persistRating(eventId, act, null);
  refreshAfterRating(eventId);
}

/**
 * Notify the UI that ratings for `eventId` changed. Dispatches a
 * `ratingchange` CustomEvent on `window` with `detail.eventId`; the
 * rendering layer is responsible for re-rendering the affected views.
 * @param {string} eventId
 */
export function refreshAfterRating(eventId) {
  window.dispatchEvent(new CustomEvent('ratingchange', { detail: { eventId } }));
}

/**
 * Build the HTML for a single act's rating bar (only rendered for past
 * events). The inline `onclick` handlers call the global `setRating` and
 * `resetRating`, exposed on `window` by globals.js.
 * @param {string} eventId
 * @param {string} actName
 * @param {boolean} isPast
 * @returns {string}
 */
export function ratingBarHtml(eventId, actName, isPast) {
  if (!isPast) return '';
  const val = getRating(eventId, actName);
  const pips = Array.from({length:10}, (_,i) => {
    const pos = i+1;
    const col = pipColor(val, pos);
    const style = col ? `background:${col};border-color:${col}` : '';
    return `<div class="rating-pip" style="${style}"
      onclick="event.stopPropagation();setRating(${jsArg(eventId)},${jsArg(actName)},${pos})"
      title="${pos}/10"></div>`;
  }).join('');
  const reset = val !== null
    ? `<button class="rating-reset" onclick="event.stopPropagation();resetRating(${jsArg(eventId)},${jsArg(actName)})" title="Zurücksetzen">${icon('x')}</button>`
    : '';
  return `<div class="rating-row">
    <span class="rating-label">${esc(actName)}</span>
    <div class="rating-bar">${pips}${reset}</div>
  </div>`;
}

/**
 * Render rating bars for a list of act names (detail / event-card view).
 * @param {string} eventId
 * @param {string[]} actNames
 * @returns {string}
 */
export function renderDetailRatings(eventId, actNames) {
  return actNames.map(a => ratingBarHtml(eventId, a, true)).join('');
}

/**
 * Bewertete Acts eines Events in dessen Reihenfolge, mit den Namen aus dem Event.
 * @param {any} ev
 * @returns {{act: string, rating: number}[]}
 */
export function ratedActs(ev) {
  return eventActs(ev)
    .map(act => ({ act, rating: Math.round(Number(getRating(String(ev.id), act))) }))
    .filter(a => a.rating >= 1 && a.rating <= 10);
}

/**
 * Bewertungen eines Artists, eine je Event, mit dem maßgeblichen Termin.
 * Groß- und Kleinschreibung im Namen ist egal.
 * @param {string} name
 * @returns {{title: string, fest: boolean, date: string, venue: string, rating: number}[]} nicht HTML-escaped
 */
function artistRatings(name) {
  const key = artistKey(name), todayIso = localIso(new Date());
  return state.allEvents.flatMap(ev => {
    const hit = ratedActs(ev).find(a => artistKey(a.act) === key);
    if (!hit) return [];
    const fest = ev.event_type === 'festival';
    const c = fest ? ev : ratedConcert(ev.concerts, todayIso);
    const title = fest ? ev.name : [].concat(ev.artist || []).filter(Boolean).join(' + ');
    return [{ title, fest, date: fmtDateShort(c.date), venue: c.venue, rating: hit.rating }];
  });
}

/**
 * Build a compact summary of an artist's ratings for the
 * catalogue view. Returns '' when the artist has no ratings.
 * @param {string} name
 * @returns {string}
 */
export function artistRatingsSummary(name) {
  const entries = artistRatings(name)
    .map(({ title, date, rating }) => ({ label: [esc(title), date].filter(Boolean).join(' · '), rating }));
  if (!entries.length) return '';
  return entries.map(e => {
    const pips = Array.from({length:10}, (_,i) => {
      const pos = i+1;
      const col = pipColor(e.rating, pos);
      const style = col ? `background:${col};border-color:${col}` : '';
      return `<div class="rating-pip" style="${style};width:14px;height:7px;cursor:default"></div>`;
    }).join('');
    const col = pipColor(e.rating, e.rating);
    return `<div style="display:flex;align-items:center;gap:8px;padding:3px 0;font-size:12px">
      <span style="color:var(--muted);min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${e.label}</span>
      <div style="display:flex;gap:2px;flex-shrink:0">${pips}</div>
      <strong style="color:${col};width:28px;text-align:right;flex-shrink:0">${e.rating}/10</strong>
    </div>`;
  }).join('');
}

/**
 * Build the ratings block for the artist detail popup, listing each rated
 * event once. Returns '' when the artist has no ratings.
 * @param {string} name
 * @returns {string}
 */
export function artistDetailRatingsHtml(name) {
  const entries = artistRatings(name).map(({ title, fest, date, venue, rating }) => (fest
    ? { label: esc(title), sublabel: date, rating }
    : { label: [esc(title), date].filter(Boolean).join(' – '), sublabel: esc(venue), rating }));
  if (!entries.length) return '';
  const rows = entries.map(e => {
    const pips = Array.from({length:10}, (_,i) => {
      const pos = i+1;
      const col = pipColor(e.rating, pos);
      const style = col ? `background:${col};border-color:${col}` : '';
      return `<div class="rating-pip" style="${style};cursor:default;flex:0 1 20px;min-width:0"></div>`;
    }).join('');
    const col = pipColor(e.rating, e.rating);
    return `<div style="display:flex;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid var(--border)">
      <div style="flex:1 1 45%;min-width:0;overflow-wrap:anywhere">
        <div style="font-size:13px;color:var(--text)">${e.label}</div>
        <div style="font-size:11px;color:var(--muted)">${e.sublabel}</div>
      </div>
      <div style="display:flex;gap:3px;flex:0 1 auto;min-width:0">${pips}</div>
      <strong style="color:${col};width:32px;text-align:right;flex-shrink:0;font-size:13px">${e.rating}/10</strong>
    </div>`;
  }).join('');
  return `<div>
    <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:1px;margin-bottom:6px">Bewertungen</div>
    ${rows}
  </div>`;
}
