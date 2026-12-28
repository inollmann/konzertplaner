// ══════════════════════════════════════════════════════════════════════
// list.js — event-list cards and the detail panel
//
// Owns the "list" tab rendering: renderList splits state.allEvents into
// upcoming/past and renders the active sub-tab (`state.listSubTab`), and
// renderTourCard / renderFestCard build the card HTML: Kopf mit Poster und
// Lineup, darunter je Termin eine Zeile (Vorgabe: plans/konzertliste.md).
// The detail panel (openDetail / closeDetail / closeDetailOnBg /
// buildDetailHTML) lives here too.
//
// Many buttons emit inline `onclick` handlers that call functions exposed
// on `window` by globals.js — openDetail, openLightbox,
// openEventModal, getEvent, confirmLeaveEvent, setConcertTag,
// setFestivalTag, applyEventChange, closeDetail. Keep those names stable or update globals.
//
// Tag-filter reads go through `state.activeFilters` (was the module-level
// `activeFilters` in the original single-file app.js).
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, localIso, parseDate, fmtDateShort, fmtDateLong, fmtPrice, wallLayout, eventLatestDate, eventEarliestDate, nextUpcomingDate, daysBetween, fmtCountdown, fmtMonthHeader, concertLineup, ratableActs, isDone, isEventPast, canRate, favouriteCheck, favouritesFirst, jsArg, safeUrl, imgUrl } from './utils.js';
import { venueMapHtml } from './venue-map.js';
import { isMe, nameList, otherMembers, sharingEnabled } from './access.js';
import { avatarStackHtml, concertPeople, eventPeople, peopleText, showsPeople } from './avatar.js';
import { ownRequestsHtml, duplicateHintHtml } from './sharing.js';
import { ticketHtml, lostTicketsHtml } from './tickets.js';
import { scheduleHtml } from './schedule.js';
import { changeMarkerHtml, changeNoticeHtml, changeTitle } from './event-change.js';
import { icon } from './icons.js';
import { getRating, ratingBarHtml, renderDetailRatings } from './ratings.js';
import { eventVisible, getListSort } from './filters.js';
import { setlistsHtml, drawSetlists, clearSetlists } from './setlists.js';
import { flip } from './motion.js';

let _listClickWired = false;
let _wallObserver = false;
/** Zuletzt gezeichneter Inhalt der Liste. @type {WeakMap<Element, {cls: string, html: string}>} */
const _drawn = new WeakMap();
/** Zuletzt gezeichneter Inhalt der Detailansicht. */
let _detailHtml = '';

/** Berechnet Spaltenzahl/Kachelbreite der Posterwand und setzt die CSS-Variablen (kein Re-Render). */
function applyWallLayout() {
  const el = document.getElementById('event-list');
  if (!el || !el.classList.contains('poster-wall')) return;
  const n = el.querySelectorAll('.poster-card').length;
  const cs = getComputedStyle(el);
  const gap = parseFloat(cs.columnGap) || 16;
  const padTop = parseFloat(cs.paddingTop) || 0;
  const width = el.clientWidth;
  // Der Innenabstand unten hält am Handy den Platz für die Leiste frei.
  const padEnd = parseFloat(getComputedStyle(el.parentElement).paddingBottom) || 24;
  // Lage ohne Verschiebung: Beim Tabwechsel gleitet die Liste gerade herein.
  const height = window.innerHeight - (el.offsetTop - window.scrollY) - padTop - padEnd;
  const { cols, tile } = wallLayout(width, height, n, gap);
  el.style.setProperty('--wall-cols', String(cols));
  el.style.setProperty('--wall-tile-max', `${Math.round(tile)}px`);
}

function eventMinPrice(ev) {
  if (ev.event_type === 'festival') {
    const p = parseFloat(ev.price);
    return isNaN(p) ? null : p;
  }
  if (!ev.concerts || !ev.concerts.length) return null;
  let min = null;
  for (const c of ev.concerts) {
    const p = parseFloat(c.price);
    if (!isNaN(p) && (min === null || p < min)) min = p;
  }
  return min;
}

function compareEvents(a, b, sort) {
  if (sort === 'date-asc' || sort === 'date-desc') {
    const ad = eventEarliestDate(a), bd = eventEarliestDate(b);
    const aE = !ad, bE = !bd;
    if (aE && bE) return 0;
    if (aE) return 1;
    if (bE) return -1;
    return sort === 'date-asc' ? ad.localeCompare(bd) : bd.localeCompare(ad);
  }
  const ap = eventMinPrice(a), bp = eventMinPrice(b);
  if (ap === null && bp === null) return 0;
  if (ap === null) return 1;
  if (bp === null) return -1;
  return sort === 'price-asc' ? ap - bp : bp - ap;
}

/** Schlüssel einer Karte oder Monatsüberschrift. */
const cardKey = el => el.dataset.eventId || el.textContent;

/**
 * Liste einsetzen: Karten gleiten an ihre neue Stelle, bei anderer Ansicht
 * blenden sie nur ein. Unveränderter Inhalt bleibt stehen.
 * @param {any} el
 * @param {string} cls '' | 'poster-wall' | 'event-rows'
 * @param {string} html
 */
function drawList(el, cls, html) {
  const last = _drawn.get(el);
  if (last?.cls === cls && last.html === html) { applyWallLayout(); return; }
  _drawn.set(el, { cls, html });
  flip(el, '.event-card, .poster-card, .list-month-header', cardKey, () => {
    el.className = cls;
    if (cls !== 'poster-wall') {
      el.style.removeProperty('--wall-cols');
      el.style.removeProperty('--wall-tile-max');
    }
    el.innerHTML = html;
    applyWallLayout();
  }, { enter: !!last?.cls && !!cls && last.cls !== cls });
}

/**
 * Render the event-list tab for the active sub-tab (`state.listSubTab`).
 * Filter `state.allEvents` via `eventVisible`, split into upcoming/past by
 * each event's latest date, sort the active group via `compareEvents` using
 * `getListSort()`, and write the card HTML to `#event-list`. Only the
 * active sub-view (upcoming or past) renders at a time.
 */
export function renderList() {
  const el = document.getElementById('event-list');
  if (!_listClickWired) {
    _listClickWired = true;
    el.addEventListener('click', e => {
      if (e.target.closest('a')) return; // Ticketlink
      const card = e.target.closest('[data-event-id]');
      if (card) window.openDetail?.(card.dataset.eventId);
    });
    el.addEventListener('keydown', e => {
      if ((e.key !== 'Enter' && e.key !== ' ') || e.target.closest('a')) return;
      const card = e.target.closest('[data-event-id]');
      if (card) { e.preventDefault(); window.openDetail?.(card.dataset.eventId); }
    });
  }
  if (!_wallObserver && typeof ResizeObserver !== 'undefined') {
    _wallObserver = true;
    new ResizeObserver(() => applyWallLayout()).observe(el);
    window.addEventListener('resize', applyWallLayout);
  }
  const vis = state.allEvents.filter(ev => eventVisible(ev));
  const todayIso = localIso(new Date());
  const upcoming = [], past = [];
  vis.forEach(ev => {
    const latest = eventLatestDate(ev);
    if (latest && latest < todayIso) past.push(ev);
    else upcoming.push(ev);
  });
  const sub = state.listSubTab;
  const group = sub === 'past' ? past : upcoming;
  if (!group.length) {
    const h3 = sub === 'past' ? 'Keine vergangenen Events' : 'Keine anstehenden Events';
    const p = sub === 'past' ? 'Besuchte Konzerte erscheinen hier.' : 'Leg dein erstes Event mit dem Plus oben rechts an.';
    drawList(el, '', `<div class="empty-state">
      <div class="icon">${icon('guitar')}</div><h3>${h3}</h3>
      <p>${p}</p></div>`);
    return;
  }
  const sort = getListSort();
  const isPast = sub === 'past';
  const dateSort = sort === 'date-asc' || sort === 'date-desc';
  // Bei Datums-Sortierung: Sortier- und Gruppierschlüssel = nächstes anstehendes
  // Datum (anstehend) bzw. frühestes Datum (vergangen), damit Monate zusammenhängen.
  const keyOf = new Map();
  if (dateSort) group.forEach(ev => keyOf.set(ev, isPast ? eventEarliestDate(ev) : nextUpcomingDate(ev, todayIso)));
  group.sort((a, b) => {
    if (!dateSort) return compareEvents(a, b, sort);
    const ad = keyOf.get(a), bd = keyOf.get(b);
    if (!ad && !bd) return 0;
    if (!ad) return 1;
    if (!bd) return -1;
    return sort === 'date-asc' ? ad.localeCompare(bd) : bd.localeCompare(ad);
  });
  if (state.listView === 'wall') {
    drawList(el, 'poster-wall', group.map(ev => renderWallCard(ev, isPast)).join(''));
  } else {
    let lastMonth = null;
    drawList(el, 'event-rows', group.map(ev => {
      let header = '';
      let headerYear = null;
      if (dateSort) {
        const key = (keyOf.get(ev) || '').slice(0, 7);
        headerYear = key.slice(0, 4);
        if (key !== lastMonth) {
          lastMonth = key;
          if (key) header = `<div class="list-month-header">${esc(fmtMonthHeader(keyOf.get(ev)))}</div>`;
        }
      }
      return header + (ev.event_type === 'festival' ? renderFestCard(ev, isPast, headerYear) : renderTourCard(ev, isPast, headerYear));
    }).join(''));
  }
}

/**
 * Switch between list and poster-wall views. Updates the toggle buttons,
 * stores the choice in `state.listView` and re-renders.
 * @param {'list'|'wall'} view
 */
export function switchListView(view) {
  state.listView = view;
  const btns = ['list', 'wall'].map(key => document.getElementById('lview-' + key));
  const focused = btns.find(btn => btn === document.activeElement);
  btns.forEach(btn => {
    const on = btn.id === 'lview-' + view;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  // Am Handy ist nur der Knopf zur anderen Ansicht da: der Fokus geht auf ihn über.
  if (focused && !focused.getClientRects().length) btns.find(btn => btn !== focused).focus();
  renderList();
}

/**
 * Build a poster-wall card: large poster (or generated placeholder), event
 * title, date and venue overlaid at the bottom. Clicking opens the detail
 * panel like a regular card.
 * @param {import('./state.js').Event} ev
 * @param {boolean} isPast
 * @returns {string}
 */
export function renderWallCard(ev, isPast) {
  const isFest = ev.event_type === 'festival';
  const title = isFest ? esc(ev.name) : (Array.isArray(ev.artist) ? esc(ev.artist.join(' + ')) : esc(ev.artist));
  const subtitle = isFest ? '' : esc(ev.tour_name || '');
  const earliest = eventEarliestDate(ev);
  const dateStr = earliest ? fmtDateShort(earliest, { weekday: true }) : '';
  const venue = isFest ? esc(ev.venue || '') : (ev.concerts && ev.concerts.length ? esc(ev.concerts[0].venue) : '');
  const typeClass = isFest ? 'festival' : 'tour';
  const typeLabel = isFest ? 'Festival' : 'Tour';
  const posterInner = ev.poster
    ? `<img src="${imgUrl(ev.poster)}" alt="" loading="lazy">`
    : `<div class="poster-wall-placeholder">${isFest ? icon('disc') : icon('music')}</div>`;
  const tags = (ev.tags || []).concat(isFest ? [] : (ev.concerts || []).flatMap(c => c.tags || []));
  const hasTickets = tags.includes('tickets');
  const hasWatch = tags.includes('watchlist');
  const stripe = hasTickets ? ' has-tickets' : (hasWatch ? ' has-watch' : '');
  return `<button class="unstyled poster-card${stripe}" type="button" data-event-id="${esc(ev.id)}">
    <div class="poster-card-img">${posterInner}</div>
    <div class="poster-card-overlay">
      <span class="type-badge ${typeClass}">${typeLabel}</span>
      <div class="poster-card-title">${title}</div>
      ${subtitle ? `<div class="poster-card-subtitle">${subtitle}</div>` : ''}
      <div class="poster-card-meta">
        ${dateStr ? `<span>${icon('calendar')} ${dateStr}</span>` : ''}
        ${venue ? `<span>${icon('map-pin')} ${venue}</span>` : ''}
        ${showsPeople(ev) ? avatarStackHtml(eventPeople(ev), { size: 22 }) : ''}
      </div>
    </div>
  </button>`;
}

/** Höchstens so viele Termine zeigt eine Karte. */
const MAX_ROWS = 4;
/** Ab so vielen Terminen liegen sie unter Poster und Kopf über die ganze Breite. */
const WIDE_ROWS = 3;

const FAV_HINT = 'In deinen Favoriten';
/** Hörbarer Hinweis in der Detailansicht; auf den Karten steht er im aria-label. */
const FAV_SR = `<span class="sr-only"> (${FAV_HINT})</span>`;

/** Name eines Acts; Favoriten in Akzentfarbe. */
export function actHtml(name, isFav, hint = '') {
  return isFav(name) ? `<span class="is-fav" title="${FAV_HINT}">${esc(name)}${hint}</span>` : esc(name);
}

/** Act als Chip; Favoriten in Akzentfarbe. */
function actChip(name, cls, isFav) {
  return isFav(name)
    ? `<span class="${cls} is-fav" title="${FAV_HINT}">${esc(name)}${FAV_SR}</span>`
    : `<span class="${cls}">${esc(name)}</span>`;
}

/** Name eines Acts als Knopf zur Bandkarte. @param {string} html Inhalt, bereits escaped */
function bandLink(name, html) {
  return `<button type="button" class="unstyled band-link" onclick="openBandCard(${jsArg(name)})" title="Deine Abende mit dieser Band">${html}</button>`;
}

/** Aufzählung von Acts; jeder Name bleibt samt Trennzeichen in einer Zeile. */
export function actListHtml(names, isFav, sep = ',') {
  return names.map((name, i) => `<span class="act-name">${actHtml(name, isFav)}${i < names.length - 1 ? sep : ''}</span>`).join(' ');
}

/** Supports, die bei mindestens einem der Termine dabei sind, in der Reihenfolge der Tour. */
function tourSupports(tour, concerts) {
  const support = [].concat(tour.support || []).filter(Boolean);
  if (!concerts.length) return support;
  const seen = new Set(concerts.flatMap(c => concertLineup(tour, c).supports));
  return [...new Set([...support.filter(s => seen.has(s)), ...seen])];
}

/**
 * Abweichung eines Termins von den Supports im Kopf der Karte. Ist zum Termin
 * nichts angegeben (`assumed`), wird auch keine behauptet.
 * @param {string[]} all Supports im Kopf
 * @param {{supports: string[], assumed: boolean}} lineup
 * @returns {{word: string, names: string[]}|null}
 */
function lineupDiff(all, { supports, assumed }) {
  const missing = all.filter(s => !supports.includes(s));
  if (assumed || !missing.length) return null;
  if (!supports.length) return { word: 'ohne Support', names: [] };
  return supports.length < missing.length ? { word: 'nur mit', names: supports } : { word: 'ohne', names: missing };
}

export const isRange = c => !!c.date && c.end_date > c.date;

/**
 * Termine für die Karte: mit eigenem Status zuerst, dann die nächsten
 * anstehenden, zuletzt die jüngsten vergangenen; zurückgegeben nach Datum.
 */
function pickConcerts(concerts, isPast) {
  const today = localIso(new Date());
  const done = c => !isPast && isDone(c, today);
  const rank = c => ((c.tags || []).length ? 0 : 2) + (done(c) ? 1 : 0);
  const byDate = (a, b) => (a.date || '9999').localeCompare(b.date || '9999');
  return [...concerts]
    .sort((a, b) => rank(a) - rank(b) || (done(a) ? byDate(b, a) : byDate(a, b)))
    .slice(0, MAX_ROWS).sort(byDate);
}

/** Datumsspalte einer Terminzeile. `headerYear`: Jahr der Monatsüberschrift, falls es eine gibt. */
function rowDateHtml(c, headerYear) {
  if (!c.date) return '<div class="cr-date" title="Datum offen"><b>?</b></div>';
  const from = parseDate(c.date), to = isRange(c) ? parseDate(c.end_date) : from;
  const span = key => (to[key] === from[key] ? from[key] : `${from[key]}–${to[key]}`);
  const year = to.year === from.year ? from.year : `${from.year}/${String(to.year).slice(2)}`;
  return `<div class="cr-date">
    <span class="cr-weekday">${from.weekday}${isRange(c) ? `<span class="cr-weekday-end">–${to.weekday}</span>` : ''}</span>
    <b>${isRange(c) ? `${from.day}–${to.day}` : from.day}</b>
    <span class="cr-month">${span('month')}</span>
    ${String(from.year) === headerYear ? '' : `<span class="cr-year">${year}</span>`}
  </div>`;
}

/** Höchstens ein eigener Status: Tickets vor Merkliste. */
function statusHtml(tags) {
  if (tags.includes('tickets')) return `<span class="cr-tag is-tickets" title="Tickets gekauft">${icon('check')}<span>Tickets</span></span>`;
  return tags.includes('watchlist') ? `<span class="cr-tag is-watchlist" title="Merkliste">${icon('star')}<span>Merkliste</span></span>` : '';
}

/**
 * Ein Termin als Zeile: Datum | Ort, Uhrzeit, Preis, Abweichung | Freunde, Status.
 * @param {any} c Konzert oder Festival
 * @param {{people: import('./avatar.js').Attendee[], isPast: boolean, headerYear: string|null, isFav: (name: string) => boolean, diff?: ReturnType<typeof lineupDiff>}} opts
 */
function concertRowHtml(c, { people, isPast, headerYear, isFav, diff = null }) {
  const done = !isPast && isDone(c, localIso(new Date()));
  const others = people.filter(a => !isMe(a));
  const status = statusHtml(c.tags || []);
  const link = safeUrl(c.ticket_link);
  const price = c.price ? fmtPrice(c.price) : '';
  const ticket = link ? `<a href="${esc(link)}" target="_blank" rel="noopener" title="Ticketlink">${price || 'Tickets'} ${icon('arrow-up-right')}</a>` : price;
  const facts = [c.time ? `${esc(c.time)} Uhr` : '', ticket].filter(Boolean).join(' · ') || (isPast || done ? '' : 'Zeit offen');
  const place = [c.city ? `<b>${esc(c.city)}</b>` : '', c.venue ? esc(c.venue) : ''].filter(Boolean).join(' · ') || 'Ort offen';
  // „ohne X“ bleibt ungefärbt: Akzentfarbe heißt, dass ein Favorit spielt.
  const names = diff ? diff.names.map(n => (diff.word === 'ohne' ? esc(n) : actHtml(n, isFav))).join(', ') : '';
  return `<div class="crow${done ? ' is-done' : ''}">
    ${rowDateHtml(c, headerYear)}
    <div class="cr-main">
      <div class="cr-place">${place}</div>
      ${facts ? `<div class="cr-facts">${facts}</div>` : ''}
      ${changeMarkerHtml(c.change)}
      ${diff ? `<div class="cr-diff">${[diff.word, names].filter(Boolean).join(' ')}</div>` : ''}
    </div>
    ${others.length || status ? `<div class="cr-side"><div class="cr-people">${avatarStackHtml(others, { size: 22 })}</div><div class="cr-status">${status}</div></div>` : ''}
  </div>`;
}

/** Ein Termin als Text fürs aria-label der Karte. Nicht HTML-escaped. */
function concertRowText(c, diff = null) {
  const day = iso => `${parseDate(iso).weekday}, ${fmtDateLong(iso)}`;
  const date = !c.date ? 'Datum offen' : isRange(c) ? `${day(c.date)} bis ${day(c.end_date)}` : day(c.date);
  const tags = c.tags || [];
  return [date, changeTitle(c.change), c.city, c.venue, c.time ? `${c.time} Uhr` : '',
    diff ? [diff.word, diff.names.join(' und ')].filter(Boolean).join(' ') : '',
    tags.includes('tickets') ? 'Tickets gekauft' : tags.includes('watchlist') ? 'Merkliste' : ''].filter(Boolean).join(', ');
}

/**
 * Karte: Poster, Kopf (Countdown, Titel, Tour, Acts) und Terminzeilen.
 * Das aria-label ersetzt für Screenreader den ganzen Inhalt.
 * @param {any} ev
 * @param {{title: string, sub?: string, acts: string, rows: string[], more?: number, countdown: string, range: boolean, label: string[]}} parts `label` ist Text, alles andere HTML
 */
function cardHtml(ev, { title, sub = '', acts, rows, more = 0, countdown, range, label }) {
  const isFest = ev.event_type === 'festival';
  const eyebrow = [isFest ? '<span class="ec-type">Festival</span>' : '', countdown].filter(Boolean).join(' · ');
  const people = showsPeople(ev) ? peopleText(eventPeople(ev)) : '';
  const moreText = more ? `+ ${more} ${more === 1 ? 'weiterer Termin' : 'weitere Termine'}` : '';
  const cls = [isFest && 'festival', rows.length >= WIDE_ROWS && 'is-wide', range && 'has-range'].filter(Boolean).map(c => ` ${c}`).join('');
  return `<div class="event-card ecard${cls}" role="button" tabindex="0" data-event-id="${esc(ev.id)}" aria-label="${esc([...label, moreText, people].filter(Boolean).join('. '))}">
    <div class="ec-poster">${ev.poster ? `<img src="${imgUrl(ev.poster)}" alt="" loading="lazy" title="Poster vergrößern" onclick="event.stopPropagation();openLightbox(${jsArg(imgUrl(ev.poster))})">` : icon(isFest ? 'disc' : 'music')}</div>
    <div class="ec-head">
      ${eyebrow ? `<div class="ec-eyebrow">${eyebrow}</div>` : ''}
      <div class="ec-title">${title}</div>
      ${sub ? `<div class="ec-sub">${sub}</div>` : ''}
      ${acts ? `<div class="ec-acts">${acts}</div>` : ''}
    </div>
    ${rows.length ? `<div class="ec-rows">${rows.join('')}${moreText ? `<div class="ec-more">${moreText}</div>` : ''}</div>` : ''}
  </div>`;
}

function countdownText(ev, isPast) {
  const today = localIso(new Date());
  const next = isPast ? '' : nextUpcomingDate(ev, today);
  return next ? fmtCountdown(daysBetween(today, next)) : '';
}

/** „In deinen Favoriten: A, B“ fürs aria-label. */
export function favText(names, isFav) {
  const favs = names.filter(isFav);
  return favs.length ? `${FAV_HINT}: ${favs.join(', ')}` : '';
}

/**
 * Build the HTML string for a tour event card. When tag filters are active
 * (`state.activeFilters`), only concerts carrying a filtered tag count. The
 * whole card opens the detail panel via the `data-event-id` click delegation
 * in renderList.
 * @param {any} tour
 * @param {boolean} isPast whether the tour is in the past
 * @param {string|null} [headerYear] Jahr der Monatsüberschrift über der Karte
 * @returns {string}
 */
export function renderTourCard(tour, isPast, headerYear = null) {
  const isFav = favouriteCheck(state.artists);
  const all = tour.concerts || [];
  const concerts = state.activeFilters.size
    ? all.filter(c => [...state.activeFilters].some(f => (c.tags || []).includes(f)))
    : all;
  const artists = [].concat(tour.artist || []).filter(Boolean);
  const supports = tourSupports(tour, concerts);
  const shown = pickConcerts(concerts, isPast).map(c => ({ c, diff: lineupDiff(supports, concertLineup(tour, c)) }));
  const withPeople = showsPeople(tour);
  return cardHtml(tour, {
    title: artists.length > 1 ? actListHtml(artists, isFav, ' +') : artists.length ? actHtml(artists[0], isFav) : 'Ohne Titel',
    sub: esc(tour.tour_name || ''),
    acts: supports.length ? `mit ${actListHtml(supports, isFav)}` : '',
    rows: shown.map(({ c, diff }) => concertRowHtml(c, { people: withPeople ? concertPeople(tour, c) : [], isPast, headerYear, isFav, diff })),
    more: concerts.length - shown.length,
    countdown: countdownText({ ...tour, concerts }, isPast),
    range: shown.some(({ c }) => isRange(c)),
    label: [artists.join(' + ') || 'Ohne Titel', tour.tour_name, supports.length ? `mit ${supports.join(', ')}` : '',
      favText([...artists, ...supports], isFav), ...shown.map(({ c, diff }) => concertRowText(c, diff))],
  });
}

/**
 * Build the HTML string for a festival event card. Opens the detail panel
 * via `data-event-id`.
 * @param {any} fest
 * @param {boolean} isPast whether the festival is in the past
 * @param {string|null} [headerYear] Jahr der Monatsüberschrift über der Karte
 * @returns {string}
 */
export function renderFestCard(fest, isPast, headerYear = null) {
  const isFav = favouriteCheck(state.artists);
  const bands = favouritesFirst(fest.bands_to_watch, isFav);
  return cardHtml(fest, {
    title: esc(fest.name || 'Ohne Titel'),
    acts: actListHtml(bands, isFav),
    rows: [concertRowHtml(fest, { people: showsPeople(fest) ? concertPeople(fest) : [], isPast, headerYear, isFav })],
    countdown: countdownText(fest, isPast),
    range: isRange(fest),
    label: ['Festival', fest.name || 'Ohne Titel', bands.join(', '), favText(bands, isFav), concertRowText(fest)],
  });
}

/**
 * Open the detail panel for event `id`. Reads fresh data from
 * `state.allEvents` via `getEvent`, fills `#detail-panel` with
 * `buildDetailHTML(ev)`, shows the backdrop and locks body scroll.
 * @param {string} id
 */
export function openDetail(id) {
  const ev = getEvent(id);
  if (!ev) return;
  state.openDetailId = id;
  const bd = document.getElementById('detail-bd');
  _detailHtml = '';
  refreshDetail(ev);
  bd.classList.add('open');
  document.body.style.overflow = 'hidden';
}

/**
 * Detailansicht neu zeichnen, aber nur bei geändertem Inhalt: sonst würden
 * beim Abgleich im Hintergrund Karte und Fokus verloren gehen.
 * @param {import('./state.js').Event} ev
 */
export function refreshDetail(ev) {
  const html = buildDetailHTML(ev);
  if (html !== _detailHtml) {
    _detailHtml = html;
    document.getElementById('detail-panel').innerHTML = html;
  }
  drawSetlists(ev);
}

/** Close the detail panel and restore body scroll. */
export function closeDetail() {
  state.openDetailId = null;
  clearSetlists();
  document.getElementById('detail-bd').classList.remove('open');
  document.body.style.overflow = '';
}

/**
 * Close the detail panel when the click lands on the backdrop itself
 * (i.e. outside the panel content).
 * @param {MouseEvent} e
 */
export function closeDetailOnBg(e) {
  if (e.target === document.getElementById('detail-bd')) closeDetail();
}

/** Kopf-Buttons der Detailansicht. */
function detailActionsHtml(ev) {
  const id = jsArg(ev.id);
  return `<button class="btn-icon" onclick="openEventModal(getEvent(${id}));closeDetail()" title="Event bearbeiten" aria-label="Event bearbeiten">${icon('pencil')}</button>
    <button class="btn-icon delete" onclick="confirmLeaveEvent(${id})" title="Aus meiner Liste entfernen" aria-label="Aus meiner Liste entfernen">${icon('trash-2')}</button>
    <button class="btn-close" onclick="closeDetail()" title="Schließen" aria-label="Schließen">${icon('x')}</button>`;
}

/** Zeile unter dem Kopf: Teilen und Beteiligte; entfällt im Lokalmodus. */
function detailShareHtml(ev) {
  if (!sharingEnabled()) return '';
  const others = otherMembers(ev);
  return `<div class="detail-share-row">
    <button class="btn-sm" onclick="openShareModal(${jsArg(ev.id)})">${icon('users')} Teilen</button>
    ${others.length ? `<span class="detail-share-info">Gemeinsam mit ${esc(nameList(others))}</span>` : ''}
  </div>`;
}

/**
 * Wer bei einem Termin dabei ist, dazu eigene Anfragen und „Ticket für jemanden“.
 * @param {any} ev
 * @param {any} [concert] fehlt beim Festival
 */
function detailPeopleHtml(ev, concert = null) {
  if (!sharingEnabled()) return '';
  const people = concertPeople(ev, concert);
  const alone = people.every(isMe); // der eigene Status steht schon in den Tags
  const concertId = concert ? concert.id : '';
  return `<div class="detail-people">
    <div class="detail-people-row">
      ${avatarStackHtml(people, { size: 32 })}
      ${alone ? '' : `<span class="detail-people-text">${esc(peopleText(people))}</span>`}
      <button class="btn-sm" onclick="openTicketModal(${jsArg(ev.id)},${jsArg(concertId)})">${icon('ticket')} Ticket für jemanden</button>
    </div>
    ${ownRequestsHtml(ev, concertId)}
  </div>`;
}

/** Gemeinsame Informationen und persönliche Notizen, klar getrennt. */
function detailNotesHtml(ev) {
  const hint = text => (sharingEnabled() ? `<span class="note-scope">${text}</span>` : '');
  return `${ev.comment ? `<div class="detail-comment"><div class="detail-comment-label">Weitere Informationen${hint('für alle sichtbar, die das Event haben')}</div><div class="detail-comment-text">${esc(ev.comment)}</div></div>` : ''}
    <div class="detail-comment">
      <div class="detail-comment-label">Persönliche Notizen${hint('nur für dich sichtbar')}</div>
      ${ev.note ? `<div class="detail-comment-text">${esc(ev.note)}</div>` : ''}
      <button class="btn-sm" onclick="openNoteModal(${jsArg(ev.id)})">${icon(ev.note ? 'pencil' : 'plus')} ${ev.note ? 'Notiz bearbeiten' : 'Notiz hinzufügen'}</button>
    </div>`;
}

/**
 * Build the full detail-panel HTML for an event. A festival branch and a
 * tour branch diverge on `ev.event_type`. Past events render per-act rating
 * bars via `renderDetailRatings`. Inline `onclick` handlers call window
 * globals (exposed by globals.js): `openLightbox`, `openEventModal`,
 * `getEvent`, `confirmLeaveEvent`, `setFestivalTag`,
 * `setConcertTag`, `closeDetail`.
 * @param {import('./state.js').Event} ev
 * @returns {string}
 */
export function buildDetailHTML(ev) {
  const ps = ev.poster
    ? `<img class="detail-poster" src="${imgUrl(ev.poster)}" alt=""
        onclick="openLightbox(${jsArg(imgUrl(ev.poster))})"
        style="cursor:zoom-in" title="Poster vergrößern">`
    : `<div class="detail-poster-ph">${ev.event_type==='festival'?icon('disc'):icon('music')}</div>`;

  const commentBlock = lostTicketsHtml(ev) + detailNotesHtml(ev);
  const isFav = favouriteCheck(state.artists);

  if (ev.event_type === 'festival') {
    const todayIsoF = localIso(new Date());
    const evIsPastF = isEventPast(ev, todayIsoF);
    const allBandsF = ev.bands_to_watch||[];
    const d = parseDate(ev.date);
    const endLabel = ev.end_date ? `<div class="date-end">${icon('arrow-right')} ${fmtDateShort(ev.end_date)}</div>` : '';
    const tagHtml = (ev.tags||[]).map(t => `<span class="tag ${t==='tickets'?'tag-tickets':'tag-watchlist'}">${t==='tickets'?icon('check')+' Tickets gekauft':icon('star')+' Merkliste'}</span>`).join('');
    const bandsHtml = favouritesFirst(allBandsF, isFav).map(b => bandLink(b, actChip(b, 'band-chip', isFav))).join('');
    const festLogoHtml = ev.logo
      ? `<img class="detail-festival-logo" src="${imgUrl(ev.logo)}" alt=""
          onclick="openLightbox(${jsArg(imgUrl(ev.logo))})"
          style="cursor:zoom-in" title="Logo vergrößern">`
      : '';
    return `
      <div class="detail-header">
        ${ps}
        <div class="detail-meta">
          <div style="display:flex;gap:7px;align-items:center;margin-bottom:4px">
            <span class="type-badge festival">Festival</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px">
            ${festLogoHtml}
            <div class="detail-title">${esc(ev.name)}</div>
          </div>
          <div class="detail-subtitle">${esc(ev.tour_name||'')}</div>
        </div>
        <div class="detail-close-row">
          ${detailActionsHtml(ev)}
        </div>
      </div>
      ${detailShareHtml(ev)}
      ${duplicateHintHtml(ev)}
      <div class="detail-concerts">
        <div class="detail-concert-item">
          <div class="date-block festival-date">
            <div class="date-day">${d.day}</div>
            <div class="date-month">${d.month}</div>
            <div class="date-year">${d.year}</div>
            ${endLabel}
          </div>
          <div class="concert-info">
            <div class="concert-venue">${esc(ev.venue)||'–'}</div>
            <div class="concert-city">${icon('map-pin')} ${esc(ev.city)}</div>
            ${ev.time ? `<div class="concert-time">${icon('clock')} ${esc(ev.time)} Uhr</div>` : ''}
            ${bandsHtml ? `<div class="concert-support-acts">${bandsHtml}</div>` : ''}
            ${ev.venue ? venueMapHtml(ev.venue, ev.city) : ''}
          </div>
          <div class="concert-right">
            ${ev.price ? `<div class="concert-price">${fmtPrice(ev.price)}</div>` : ''}
            ${safeUrl(ev.ticket_link) ? `<a href="${esc(safeUrl(ev.ticket_link))}" target="_blank" rel="noopener" class="ticket-link-btn">Ticketlink</a>` : ''}
            <div class="tags">${tagHtml}</div>
          </div>
          ${changeNoticeHtml(ev)}
          ${ticketHtml(ev)}
          ${scheduleHtml(ev)}
          ${detailPeopleHtml(ev)}
          ${allBandsF.length ? setlistsHtml() : ''}
        </div>
      </div>
      ${evIsPastF && allBandsF.length ? `<div style="padding:12px 22px;border-top:1px solid var(--border)">${renderDetailRatings(ev.id, allBandsF)}</div>` : ''}
      <div class="detail-tag-row">
        <button class="tag-toggle ${(ev.tags||[]).includes('tickets')?'active-tickets':''}"
          onclick="setFestivalTag(${jsArg(ev.id)},'tickets',${!(ev.tags||[]).includes('tickets')});void 0">
          ${icon('ticket')} Tickets gekauft
        </button>
        <button class="tag-toggle ${(ev.tags||[]).includes('watchlist')?'active-watchlist':''}"
          onclick="setFestivalTag(${jsArg(ev.id)},'watchlist',${!(ev.tags||[]).includes('watchlist')});void 0">
          ${icon('bookmark')} Merkliste
        </button>
      </div>
      ${commentBlock}`;
  }

  // Tour
  const concerts = ev.concerts || [];
  const todayIso2 = localIso(new Date());
  const concHtml = concerts.map(c => {
    const d = parseDate(c.date);
    const endLabel = c.end_date ? `<div class="date-end">${icon('arrow-right')} ${fmtDateShort(c.end_date)}</div>` : '';
    const tagHtml = (c.tags||[]).map(t=>`<span class="tag ${t==='tickets'?'tag-tickets':'tag-watchlist'}">${t==='tickets'?icon('check')+' Tickets gekauft':icon('star')+' Merkliste'}</span>`).join('');
    const actsHtml = (c.support_present||[]).map(a => bandLink(a, actChip(a, 'act-chip', isFav))).join('');
    const detailRatingsHtml = canRate(ev, c, todayIso2) ? renderDetailRatings(ev.id, ratableActs(ev, c)) : '';
    return `<div class="detail-concert-item">
      <div class="date-block">
        <div class="date-day">${d.day}</div><div class="date-month">${d.month}</div>
        <div class="date-year">${d.year}</div>${endLabel}
      </div>
      <div class="concert-info">
        <div class="concert-venue">${esc(c.venue)}</div>
        <div class="concert-city">${icon('map-pin')} ${esc(c.city)}</div>
        ${c.time?`<div class="concert-time">${icon('clock')} ${esc(c.time)} Uhr</div>`:''}
        ${actsHtml?`<div class="concert-support-acts">${actsHtml}</div>`:c.no_support?'<div class="concert-support-acts" style="color:var(--muted)">ohne Support</div>':''}
        ${c.venue ? venueMapHtml(c.venue, c.city) : ''}
      </div>
      <div class="concert-right">
        ${c.price?`<div class="concert-price">${fmtPrice(c.price)}</div>`:''}
        ${safeUrl(c.ticket_link)?`<a href="${esc(safeUrl(c.ticket_link))}" target="_blank" rel="noopener" class="ticket-link-btn">Ticketlink</a>`:''}
        <div class="tags">
          <button class="tag-toggle ${(c.tags||[]).includes('tickets')?'active-tickets':''}"
            onclick="event.stopPropagation();setConcertTag(${jsArg(ev.id)},${jsArg(c.id)},'tickets',${!(c.tags||[]).includes('tickets')});void 0">
            ${icon('ticket')} Tickets gekauft
          </button>
          <button class="tag-toggle ${(c.tags||[]).includes('watchlist')?'active-watchlist':''}"
            onclick="event.stopPropagation();setConcertTag(${jsArg(ev.id)},${jsArg(c.id)},'watchlist',${!(c.tags||[]).includes('watchlist')});void 0">
            ${icon('bookmark')} Merkliste
          </button>
        </div>
      </div>
      ${changeNoticeHtml(ev, c)}
      ${ticketHtml(ev, c)}
      ${detailPeopleHtml(ev, c)}
      ${setlistsHtml(c.id)}
      ${detailRatingsHtml ? `<div class="detail-ratings-block">${detailRatingsHtml}</div>` : ''}
    </div>`;
  }).join('');

  return `
    <div class="detail-header">
      ${ps}
      <div class="detail-meta">
        <div style="display:flex;gap:7px;margin-bottom:4px"><span class="type-badge tour">Tour</span></div>
        <div class="detail-title">${[].concat(ev.artist || []).map(a => bandLink(a, actHtml(a, isFav, FAV_SR))).join(' + ')}</div>
        <div class="detail-subtitle">${esc(ev.tour_name)}</div>
        ${ev.support.length?`<div class="detail-support"><span style="color:var(--muted)">Support: </span>${ev.support.map(a => bandLink(a, actHtml(a, isFav, FAV_SR))).join(' · ')}</div>`:''}
      </div>
      <div class="detail-close-row">
        ${detailActionsHtml(ev)}
      </div>
    </div>
    ${detailShareHtml(ev)}
      ${duplicateHintHtml(ev)}
    <div class="detail-concerts">${concHtml}</div>
    ${commentBlock}`;
}
