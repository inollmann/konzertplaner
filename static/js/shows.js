// ══════════════════════════════════════════════════════════════════════
// shows.js — Tab „Shows“: bewertete Acts, Gruppen, Diagramme
//
// Vorgabe: plans/shows.md. Eine Bewertung gehört zu Event + Act
// (`state.ratings[eventId][act] = 1..10`) und erscheint genau einmal.
// `collectShows()` sammelt je Event den maßgeblichen Termin und die
// bewerteten Acts. Daraus entstehen Zeilen je Act oder, bei „Nach Event“,
// Karten je Show, dazu die Diagramme über der Liste. Vergangene Events ganz
// ohne Bewertung stehen im Hinweis unter der Bedienleiste.
//
// Art, Gruppierung und Sortierung liegen in filters.js. Die Filter der
// Konzertliste gelten hier nicht.
//
// Klicks laufen über Listener auf den Containern. Ein Event öffnet das
// globale `openEventModal(ev)` (globals.js), sonst entstünde ein
// Kreisimport; der Hinweis öffnet die Detailansicht (`openDetail`). `hideHistogramTooltip` ruft auch main.js auf (Klick
// daneben, Escape).
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, fmtDateLong, fmtDateShort, fmtPrice, favouriteCheck, imgUrl, localIso, parseDate, pipColor, eventActs, canRate, ratedConcert } from './utils.js';
import { getShowsType, getShowsCategory, getShowsSort } from './filters.js';
import { icon } from './icons.js';
import { ratedActs } from './ratings.js';
import { actHtml, actListHtml, favText, isRange } from './list.js';
import { expand, flip, play } from './motion.js';

/**
 * Ein Event mit Acts, die sich bewerten lassen.
 * @typedef {object} Show
 * @property {any} ev
 * @property {boolean} fest
 * @property {any} c maßgeblicher Termin (beim Festival das Event selbst)
 * @property {string[]} heads Headliner, beim Festival leer
 * @property {string} title
 * @property {number|null} price
 * @property {{act: string, rating: number}[]} acts bewertete, in der Reihenfolge des Events
 */
/** @typedef {{act: string, rating: number, show: Show}} Row */

let _unratedWired = false;
let _showsClickWired = false;
const _histClickWired = new Set();
/** Zuletzt gezeichnete Liste. @type {WeakMap<Element, string>} */
const _drawn = new WeakMap();
/** Einträge hinter den Balken, je Diagramm. @type {Record<string, Map<string, Row[]>>} */
const _histRows = {};
/** Balken, dessen Einträge gerade offen sind, und seine Lage beim Öffnen. */
let _histOpen = null;

const byText = (a, b) => a.localeCompare(b, 'de');
const OPEN_DATE = 'Datum offen';

/** Bewertbarer Termin mit eigenem Ticket? Ohne Ticket war man vermutlich nicht dort. */
function isUnrated(ev, todayIso) {
  return (ev.event_type === 'festival' ? [ev] : ev.concerts)
    .some(c => (c.tags || []).includes('tickets') && canRate(ev, c, todayIso));
}

/**
 * Events der gewählten Art: `rated` mit mindestens einer Bewertung, `unrated`
 * bewertbare mit eigenem Ticket ganz ohne.
 * @returns {{rated: Show[], unrated: Show[]}}
 */
function collectShows() {
  const type = getShowsType(), todayIso = localIso(new Date());
  /** @type {Show[]} */ const rated = [];
  /** @type {Show[]} */ const unrated = [];
  for (const ev of state.allEvents) {
    const fest = ev.event_type === 'festival';
    if (type !== 'both' && (type === 'festival') !== fest) continue;
    if (!eventActs(ev).length) continue;
    const heads = fest ? [] : [].concat(ev.artist || []).filter(Boolean);
    const acts = ratedActs(ev);
    const c = fest ? ev : ratedConcert(ev.concerts, todayIso);
    const price = parseFloat(c.price);
    const show = { ev, fest, c, heads, acts, title: (fest ? ev.name : heads.join(' + ')) || 'Ohne Titel', price: Number.isNaN(price) ? null : price };
    if (acts.length) rated.push(show);
    else if (isUnrated(ev, todayIso)) unrated.push(show);
  }
  return { rated, unrated };
}

/** Vergleich mit Richtung; fehlende Werte stehen immer hinten. */
function compare(a, b, desc) {
  const aE = a === null || a === '', bE = b === null || b === '';
  if (aE || bE) return Number(aE) - Number(bE);
  const d = typeof a === 'string' ? byText(a, b) : a - b;
  return desc ? -d : d;
}

/**
 * Sortiert nach dem gewählten Schlüssel, bei Gleichstand die neueste Show zuerst.
 * @template T
 * @param {T[]} items
 * @param {string} sort
 * @param {{show: (x: T) => Show, name: (x: T) => string, ratings: (x: T) => number[]}} get `ratings`: der Reihe nach verglichen
 * @returns {T[]}
 */
function sortItems(items, sort, { show, name, ratings }) {
  const [by, dir] = sort.split('-');
  const desc = dir === 'desc';
  const date = x => show(x).c.date || '';
  const keys = {
    rating: ratings,
    date: x => [date(x)],
    price: x => [show(x).price],
    alpha: x => [name(x)],
  }[by];
  return [...items].sort((a, b) => {
    const kb = keys(b);
    return keys(a).reduce((d, k, i) => d || compare(k, kb[i], desc), 0) || compare(date(a), date(b), true);
  });
}

const yearOf = show => (show.c.date || '').slice(0, 4);

/** Aufeinanderfolgende Einträge mit gleicher Überschrift zusammenfassen. */
function sections(items, titleOf) {
  const map = new Map();
  for (const x of items) {
    const title = titleOf(x);
    if (!map.has(title)) map.set(title, []);
    map.get(title).push(x);
  }
  return [...map];
}

/** Überschrift einer Zeile: Name der Gruppe oder, ohne Gruppen, passend zur Sortierung. */
function rowTitle({ act, rating, show }, category, sort) {
  switch (category) {
    case 'venue': return show.c.venue || 'Venue offen';
    case 'city': return show.c.city || 'Stadt offen';
    case 'artist': return act;
    case 'year': return yearOf(show) || OPEN_DATE;
  }
  if (sort.startsWith('rating')) return `${rating} von 10`;
  return sort.startsWith('date') ? yearOf(show) || OPEN_DATE : '';
}

/** Gruppen alphabetisch, Jahre mit dem neuesten zuerst; „… offen“ steht hinten. */
function sortGroups(groups, category) {
  const open = { venue: 'Venue offen', city: 'Stadt offen', year: OPEN_DATE }[category];
  return groups.sort(([a], [b]) => Number(a === open) - Number(b === open) || (category === 'year' ? byText(b, a) : byText(a, b)));
}

function headerHtml(title, n, one, many) {
  return title ? `<div class="list-month-header"><span>${esc(title)}</span><small>${n} ${n === 1 ? one : many}</small></div>` : '';
}

/**
 * Hinweis auf vergangene Events ohne jede Bewertung. Knopf und Liste bleiben beim
 * Neuzeichnen stehen, damit Aufklappen, Fokus und Scrollstand erhalten bleiben.
 * @param {Show[]} shows
 */
function renderUnrated(shows) {
  const box = document.getElementById('shows-unrated');
  const toggle = box.querySelector('button'), list = document.getElementById('shows-unrated-list');
  if (!_unratedWired) {
    _unratedWired = true;
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      expand(list, open);
    });
    list.addEventListener('click', e => {
      const row = /** @type {HTMLElement} */ (/** @type {Element} */ (e.target).closest('[data-event-id]'));
      if (row) window.openDetail?.(row.dataset.eventId);
    });
  }
  box.hidden = !shows.length;
  toggle.querySelector('.unrated-text').textContent = shows.length === 1
    ? '1 vergangenes Event ist noch nicht bewertet'
    : `${shows.length} vergangene Events sind noch nicht bewertet`;

  const rows = () => /** @type {HTMLElement[]} */ ([...list.children]);
  const active = /** @type {HTMLElement} */ (document.activeElement);
  const index = rows().indexOf(active);
  list.innerHTML = sortItems(shows, 'date-desc', { show: s => s, name: s => s.title, ratings: () => [] }).map(({ ev, c, title }) =>
    `<button class="unrated-row" type="button" data-event-id="${esc(ev.id)}" aria-label="${esc(`${title}. ${whenWhereText(c)}`)}">
      <span class="ur-title">${esc(title)}</span>
      <span class="ur-meta"><span>${dateText(c)}</span>${c.city ? `<span>${esc(c.city)}</span>` : ''}</span>
    </button>`).join('');
  if (index < 0) return;
  // Der Fokus bleibt auf dem Event oder rückt auf das nächste.
  const left = rows();
  (left.find(r => r.dataset.eventId === active.dataset.eventId) || left[Math.min(index, left.length - 1)])?.focus({ preventScroll: true });
}

/** Schlüssel in der Liste: Überschrift, der Kasten darunter, Zeile oder Karte. */
function showKey(el) {
  if (el.dataset.eventId) return JSON.stringify([el.dataset.eventId, el.querySelector('.sr-act')?.textContent]);
  const head = el.matches('.list-month-header') ? el : el.previousElementSibling;
  return `${el === head ? 'h' : 'b'}:${head?.firstElementChild?.textContent ?? ''}`;
}

/** Liste einsetzen: Zeilen und Karten gleiten an ihre neue Stelle; Unverändertes bleibt stehen. */
function drawShows(container, html) {
  if (_drawn.get(container) === html) return;
  _drawn.set(container, html);
  flip(container, '.list-month-header, .show-rows, .show-cards, [data-event-id]', showKey, () => { container.innerHTML = html; });
}

/** Render the Shows tab: hint, list (rows or cards) and histograms. */
export function renderShows() {
  const container = document.getElementById('shows-list');
  if (!_showsClickWired) {
    _showsClickWired = true;
    container.addEventListener('click', e => {
      const el = /** @type {Element} */ (e.target).closest('[data-event-id]');
      const ev = el && getEvent(/** @type {HTMLElement} */ (el).dataset.eventId);
      if (ev) window.openEventModal?.(ev);
    });
    window.addEventListener('scroll', closeMovedTooltip, { capture: true, passive: true });
  }
  hideHistogramTooltip();

  const { rated: shows, unrated } = collectShows();
  renderUnrated(unrated);
  const rows = shows.flatMap(show => show.acts.map(a => ({ ...a, show })));
  renderHistograms(rows);
  if (!rows.length) {
    drawShows(container, `<div class="empty-state"><div class="icon">${icon('star-filled')}</div><h3>Keine bewerteten Shows</h3><p>Bewerte vergangene Events, um sie hier zu sehen.</p></div>`);
    return;
  }

  const sort = getShowsSort(), category = getShowsCategory();
  const isFav = favouriteCheck(state.artists);
  if (category === 'event') {
    const sorted = sortItems(shows, sort, { show: s => s, name: s => s.title, ratings: bestAndAverage });
    drawShows(container, sections(sorted, s => (sort.startsWith('date') ? yearOf(s) || OPEN_DATE : ''))
      .map(([title, list]) => `${headerHtml(title, list.length, 'Show', 'Shows')}<div class="show-cards">${list.map(s => showCardHtml(s, isFav)).join('')}</div>`).join(''));
    return;
  }
  const sorted = sortItems(rows, sort, { show: r => r.show, name: r => r.act, ratings: r => [r.rating] });
  const groups = sections(sorted, r => rowTitle(r, category, sort));
  if (category !== 'none') sortGroups(groups, category);
  const withPrice = sort.startsWith('price');
  drawShows(container, groups
    .map(([title, list]) => `${headerHtml(title, list.length, 'Act', 'Acts')}<div class="show-rows${withPrice ? ' has-price' : ''}">${list.map(r => showRowHtml(r, isFav, withPrice)).join('')}</div>`).join(''));
}

/** Bester Act, dann Durchschnitt. @param {Show} show */
function bestAndAverage({ acts }) {
  const all = acts.map(a => a.rating);
  return [Math.max(...all), all.reduce((sum, n) => sum + n, 0) / all.length];
}

/** Datum mit Jahr, bei mehreren Tagen als Zeitraum. */
function dateText(c) {
  if (!c.date) return OPEN_DATE;
  const short = (iso, year = true) => fmtDateShort(iso, { year });
  if (!isRange(c)) return short(c.date);
  const from = parseDate(c.date), to = parseDate(c.end_date);
  if (from.year !== to.year) return `${short(c.date)} – ${short(c.end_date)}`;
  return from.month === to.month ? `${from.day}.–${short(c.end_date)}` : `${short(c.date, false)} – ${short(c.end_date)}`;
}

/** Datum und Ort als Text fürs aria-label. Nicht HTML-escaped. */
function whenWhereText(c) {
  const date = !c.date ? OPEN_DATE : fmtDateLong(c.date) + (isRange(c) ? ` bis ${fmtDateLong(c.end_date)}` : '');
  return [date, c.city, c.venue].filter(Boolean).join(', ');
}

/** In welchem Rahmen der Act gespielt hat: eigene Tour, „mit <Headliner>“ oder Festival. */
function contextText({ act, show }) {
  if (show.fest) return show.title;
  if (show.heads.includes(act)) return show.ev.tour_name || '';
  return show.heads.length ? `mit ${show.heads.join(' + ')}` : show.ev.tour_name || '';
}

/** Ansicht A: ein Act als Zeile. @param {Row} row */
function showRowHtml(row, isFav, withPrice) {
  const { act, rating, show: { ev, c, price: hasPrice } } = row;
  const context = contextText(row);
  const price = withPrice && hasPrice !== null ? fmtPrice(c.price) : '';
  const venue = c.venue ? `<span class="sr-venue">${c.city ? ' · ' : ''}${esc(c.venue)}</span>` : '';
  const label = [`${act}: ${rating} von 10`, context, whenWhereText(c), favText([act], isFav)].filter(Boolean).join('. ');
  return `<button class="show-row" type="button" data-event-id="${esc(ev.id)}" aria-label="${esc(label)}${price ? `. ${price}` : ''}">
    <span class="sr-rating" style="background:${pipColor(rating, rating)}">${rating}</span>
    <span class="sr-act">${actHtml(act, isFav)}</span>
    <span class="sr-meta"><span class="sr-date">${dateText({ date: c.date })}</span><span class="sr-place${c.city ? '' : ' no-city'}">${c.city ? `<b>${esc(c.city)}</b>` : ''}${venue}</span>${context ? `<span class="sr-context">${esc(context)}</span>` : ''}</span>
    ${price ? `<span class="sr-price">${price}</span>` : ''}
  </button>`;
}

/** Ansicht B: eine Show als Karte. @param {Show} show */
function showCardHtml({ ev, fest, c, heads, acts, title, price }, isFav) {
  const place = [c.city ? `<b>${esc(c.city)}</b>` : '', c.venue ? esc(c.venue) : ''].filter(Boolean).join(' · ') || 'Ort offen';
  const tour = fest ? '' : ev.tour_name;
  const priceText = price !== null ? fmtPrice(c.price) : '';
  const label = [fest ? 'Festival' : '', title, tour, whenWhereText(c), acts.map(a => `${a.act}: ${a.rating} von 10`).join(', '),
    favText([...new Set([...heads, ...acts.map(a => a.act)])], isFav)].filter(Boolean).join('. ');
  return `<button class="event-card ecard is-wide show-card" type="button" data-event-id="${esc(ev.id)}" aria-label="${esc(label)}${priceText ? `. ${priceText}` : ''}">
    <span class="ec-poster">${ev.poster ? `<img src="${imgUrl(ev.poster)}" alt="" loading="lazy">` : icon('music')}</span>
    <span class="ec-head">
      <span class="ec-eyebrow">${fest ? '<span class="ec-type">Festival</span> · ' : ''}${dateText(c)}</span>
      <span class="ec-title">${heads.length ? actListHtml(heads, isFav, ' +') : esc(title)}</span>
      ${tour ? `<span class="ec-sub">${esc(tour)}</span>` : ''}
      <span class="cr-place">${place}</span>
      ${priceText ? `<span class="cr-facts">${priceText}</span>` : ''}
    </span>
    <span class="show-acts">${acts.map(({ act, rating }) => `<span class="show-act">
      <span class="sa-name">${actHtml(act, isFav)}</span>
      <span class="sa-track"><span style="width:${rating * 10}%;background:${pipColor(rating, rating)}"></span></span>
      <b>${rating}</b>
    </span>`).join('')}</span>
  </button>`;
}

/** Die drei Diagramme (Bewertung, Jahr, Stadt) füllen. @param {Row[]} rows */
function renderHistograms(rows) {
  const down = (a, b) => Number(b) - Number(a);
  renderHistogramBars('histogram-ratings', rows, r => String(r.rating), down, key => `${key} ${icon('star-filled')}`);
  renderHistogramBars('histogram-years', rows.filter(r => r.show.c.date), r => yearOf(r.show), down);
  renderHistogramBars('histogram-cities', rows, r => r.show.c.city || 'Unbekannt', byText);
}

/** Balken wachsen von links, nur beim Öffnen des Tabs. */
export function growHistograms() {
  for (const box of document.querySelectorAll('.histogram-bars')) {
    [...box.querySelectorAll('.histogram-bar-fills')].forEach((bar, i) => {
      play(bar, [{ transform: 'scaleX(0)' }, { transform: 'none' }], { duration: 300, delay: Math.min(i * 15, 150), fill: 'backwards' });
    });
  }
}

/**
 * Balken eines Diagramms, unterteilt in Touren und Festivals. Die Länge
 * richtet sich nach dem größten Wert.
 * @param {string} containerId
 * @param {Row[]} rows
 * @param {(r: Row) => string} keyOf
 * @param {(a: string, b: string) => number} order
 * @param {(key: string) => string} [labelHtml]
 */
function renderHistogramBars(containerId, rows, keyOf, order, labelHtml = esc) {
  const container = document.getElementById(containerId);
  const bars = new Map(sections(rows, keyOf).sort(([a], [b]) => order(a, b)));
  _histRows[containerId] = bars;
  const max = Math.max(1, ...[...bars.values()].map(list => list.length));
  const fill = (n, type) => (n ? `<span class="histogram-bar-fill" style="width:${n / max * 100}%;background:var(--${type})"></span>` : '');
  container.innerHTML = [...bars].map(([key, list]) => {
    const fests = list.filter(r => r.show.fest).length;
    return `<button class="unstyled histogram-bar" type="button" data-hist-key="${esc(key)}">
      <span class="histogram-bar-label">${labelHtml(key)}</span>
      <span class="histogram-bar-track"><span class="histogram-bar-fills">${fill(list.length - fests, 'tour')}${fill(fests, 'festival')}</span></span>
      <span class="histogram-bar-count">${list.length}</span>
    </button>`;
  }).join('') || '<div class="empty-state" style="padding: 40px 0;"><h3>Keine Daten</h3><p>Bewerte Events, um Statistiken zu sehen.</p></div>';

  if (_histClickWired.has(containerId)) return;
  _histClickWired.add(containerId);
  container.addEventListener('click', e => {
    const bar = /** @type {HTMLElement} */ (/** @type {Element} */ (e.target).closest('[data-hist-key]'));
    if (!bar) return;
    if (_histOpen?.bar === bar) hideHistogramTooltip();
    else showHistogramTooltip(bar, bar.dataset.histKey, _histRows[containerId].get(bar.dataset.histKey) || []);
  });
}

/**
 * Die Einträge hinter einem Balken direkt unter ihm zeigen, bei zu wenig Platz
 * darüber. Das Fenster ist `position: fixed`: Es zählt nur die Lage im sichtbaren Bereich.
 * @param {HTMLElement} bar
 * @param {string} key
 * @param {Row[]} rows
 */
function showHistogramTooltip(bar, key, rows) {
  const tooltip = document.getElementById('histogram-tooltip');
  tooltip.innerHTML = `<div class="histogram-tooltip-title">${esc(key)}</div><div class="histogram-tooltip-list">${rows.map(({ act, show: { c } }) =>
    `<div class="histogram-tooltip-item">${[esc(act), dateText({ date: c.date }), esc(c.city)].filter(Boolean).join(' · ')}</div>`).join('')}</div>`;
  tooltip.style.display = 'block';
  tooltip.scrollTop = 0;
  const rect = bar.getBoundingClientRect(), gap = 8;
  const below = rect.bottom + gap;
  const fits = below + tooltip.offsetHeight + gap <= window.innerHeight;
  const top = fits ? below : rect.top - gap - tooltip.offsetHeight;
  tooltip.style.transformOrigin = fits ? 'left top' : 'left bottom';
  tooltip.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - tooltip.offsetWidth - gap))}px`;
  tooltip.style.top = `${Math.max(gap, top)}px`;
  _histOpen = { bar, left: rect.left, top: rect.top };
}

/** Beim Scrollen schließen, sobald der Balken nicht mehr dort ist, wo die Einträge stehen. */
function closeMovedTooltip() {
  if (!_histOpen) return;
  const { left, top } = _histOpen.bar.getBoundingClientRect();
  if (Math.abs(left - _histOpen.left) + Math.abs(top - _histOpen.top) > 4) hideHistogramTooltip();
}

/** Hide the histogram tooltip (also called by main.js on outside click and Escape). */
export function hideHistogramTooltip() {
  document.getElementById('histogram-tooltip').style.display = 'none';
  _histOpen = null;
}
