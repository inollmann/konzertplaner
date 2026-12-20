// ══════════════════════════════════════════════════════════════════════
// year-strip.js — Jahres-Zeitstrahl unter Kalender und 3D-Straße
//
// Zeigt alle (gefilterten) Events von `state.calYear` auf einer Linie:
// Ring = Konzert/Festival, Mitte = Tickets/Merkliste/ohne Tag. Liegen Events
// zu dicht, weichen sie in Spuren über und unter der Linie aus.
// Gezeichnet wird zusammen mit dem Kalender (renderCalendar).
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { fmtDateLong } from './utils.js';
import { eventVisible } from './filters.js';
import { showPopover, hidePopover } from './ui.js';

const DAY_MS = 86400000;
const DOT = 14; // px, wie --ys-dot in style.css
const TAP_RADIUS = 22; // px: Tippen knapp daneben trifft den nächsten Punkt
const LANES = [0, -1, 1, -2, 2];
const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

/** @typedef {{id: string, type: 'tour' | 'festival', tag: 'tickets' | 'watchlist' | 'none', pos: number, info: any}} StripEntry */

/** Lage eines Datums im Jahr (0–1). @param {number} ms @param {number} year */
const yearPos = (ms, year) => (ms - Date.UTC(year, 0, 1)) / (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1));

/**
 * Alle Termine, die in `year` liegen oder hineinreichen, nach Datum sortiert.
 * @param {any[]} events
 * @param {number} year
 * @returns {StripEntry[]}
 */
export function yearStripEntries(events, year) {
  const first = `${year}-01-01`, last = `${year}-12-31`;
  const entries = [];
  for (const ev of events) {
    const isFest = ev.event_type === 'festival';
    const title = isFest ? ev.name : [].concat(ev.artist || []).join(' + ');
    for (const c of isFest ? [ev] : (ev.concerts || [])) {
      if (!c.date || c.date > last || (c.end_date || c.date) < first) continue;
      const tags = c.tags || [];
      const day = c.date < first ? first : c.date;
      entries.push({
        id: ev.id,
        type: isFest ? 'festival' : 'tour',
        tag: tags.includes('tickets') ? 'tickets' : tags.includes('watchlist') ? 'watchlist' : 'none',
        pos: yearPos(Date.parse(day) + DAY_MS / 2, year), // Mitte des Tages
        info: {
          artist: title, subtitle: isFest ? '' : ev.tour_name, date: c.date, end_date: c.end_date,
          time: c.time, venue: c.venue, city: c.city, price: c.price, tags,
        },
      });
    }
  }
  return entries.sort((a, b) => a.pos - b.pos);
}

/**
 * Spur je Punkt (0 = auf der Linie), sodass sich nach Möglichkeit nichts
 * überdeckt. Sind alle Spuren belegt, kommt er dorthin, wo am meisten Platz ist.
 * @param {number[]} xs aufsteigende Positionen in px
 * @param {number} size Durchmesser in px
 * @returns {number[]}
 */
export function assignLanes(xs, size) {
  const lastX = LANES.map(() => -Infinity);
  return xs.map(x => {
    let i = lastX.findIndex(l => x - l >= size);
    if (i < 0) i = lastX.indexOf(Math.min(...lastX));
    lastX[i] = x;
    return LANES[i];
  });
}

/** @type {StripEntry[]} */
let _entries = [];
/** @type {ResizeObserver | null} */
let _resize = null;

const track = () => document.getElementById('year-strip-track');

/** Spuren an die aktuelle Breite anpassen. */
function layout() {
  const width = track().clientWidth;
  if (!width) return; // Tab noch verborgen, der ResizeObserver meldet sich später
  const lanes = assignLanes(_entries.map(e => e.pos * width), DOT);
  track().querySelectorAll('.ys-dot').forEach((dot, i) => dot.style.setProperty('--lane', String(lanes[i])));
}

/** Klick auf einen Punkt oder knapp daneben öffnet das Event. @param {MouseEvent} e */
function onClick(e) {
  let best = null, bestDist = TAP_RADIUS;
  track().querySelectorAll('.ys-dot').forEach((dot, i) => {
    const r = dot.getBoundingClientRect();
    // Per Tastatur ausgelöste Klicks haben keine Koordinaten.
    const dist = dot === e.target ? -1 : Math.hypot(e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
    if (dist < bestDist) { best = _entries[i]; bestDist = dist; }
  });
  if (best) window.openDetail?.(best.id);
}

/** Zeitstrahl für `state.calYear` mit den aktuellen Filtern zeichnen. */
export function renderYearStrip() {
  const year = state.calYear;
  _entries = yearStripEntries(state.allEvents.filter(ev => eventVisible(ev)), year);
  const el = track();
  el.setAttribute('aria-label', `Alle Events ${year}`);
  el.innerHTML = MONTHS.map((name, m) => {
    const from = yearPos(Date.UTC(year, m, 1), year) * 100, to = yearPos(Date.UTC(year, m + 1, 1), year) * 100;
    return `<div class="ys-month" style="left:${from}%;width:${to - from}%"><span>${name}</span></div>`;
  }).join('') + '<div class="ys-line"></div>';
  for (const entry of _entries) {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = `ys-dot is-${entry.type} tag-is-${entry.tag}`;
    dot.style.left = entry.pos * 100 + '%';
    dot.setAttribute('aria-label', `${entry.info.artist}, ${fmtDateLong(entry.info.date)}`);
    dot.addEventListener('mouseenter', evt => showPopover(evt, entry.info));
    dot.addEventListener('mouseleave', hidePopover);
    dot.addEventListener('focus', evt => showPopover(evt, entry.info));
    dot.addEventListener('blur', hidePopover);
    el.appendChild(dot);
  }
  el.onclick = onClick;
  if (!_resize) {
    _resize = new ResizeObserver(layout);
    _resize.observe(el);
  }
  layout();
}
