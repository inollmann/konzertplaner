// ══════════════════════════════════════════════════════════════════════
// recap-data.js — Zahlen für den Jahresrückblick, ohne DOM
//
// Dabei war man bei vergangenen Terminen mit eigenem Ticket („Tickets
// gekauft“). Bewertete Events zählen auch ohne Ticket, mit dem Termin, zu dem
// ihre Bewertungen gehören (`ratedConcert`). Ausgaben zählen nur mit Ticket.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { isDone, localIso, ratedConcert } from './utils.js';
import { ratedActs } from './ratings.js';

/**
 * Ein besuchter Termin.
 * @typedef {object} RecapShow
 * @property {any} ev
 * @property {boolean} fest
 * @property {any} c Termin (beim Festival das Event selbst)
 * @property {string} title Headliner oder Festivalname, nicht HTML-escaped
 * @property {{act: string, rating: number}[]} acts bewertete Acts, beste zuerst
 * @property {number|null} price nur mit eigenem Ticket
 * @property {boolean} ticket
 */
/**
 * @typedef {object} Recap
 * @property {number} year
 * @property {boolean} running Das Jahr läuft noch.
 * @property {RecapShow[]} shows nach Datum
 * @property {number} concerts
 * @property {number} festivals
 * @property {number[]} months Shows je Monat, Januar zuerst
 * @property {RecapShow|null} best
 * @property {{name: string, count: number}[]} cities häufigste zuerst
 * @property {{total: number, count: number, missing: number, top: RecapShow}|null} spent `count`: Shows mit Preis, `missing`: mit Ticket, aber ohne Preis
 */

const yearOf = show => Number(show.c.date.slice(0, 4));

/** Alle besuchten Termine, der älteste zuerst. @param {string} todayIso @returns {RecapShow[]} */
export function attendedShows(todayIso) {
  return state.allEvents.flatMap(ev => {
    const fest = ev.event_type === 'festival';
    const dates = fest ? [ev] : ev.concerts || [];
    const acts = ratedActs(ev).sort((a, b) => b.rating - a.rating);
    const rated = acts.length ? (fest ? ev : ratedConcert(dates, todayIso)) : null;
    const title = (fest ? ev.name : [].concat(ev.artist || []).filter(Boolean).join(' + ')) || 'Ohne Titel';
    return dates.flatMap(c => {
      const ticket = (c.tags || []).includes('tickets');
      if (!c.date || !isDone(c, todayIso) || !(ticket || c === rated)) return [];
      const price = ticket ? parseFloat(c.price) : NaN;
      return [{ ev, fest, c, title, ticket, acts: c === rated ? acts : [], price: Number.isNaN(price) ? null : price }];
    });
  }).sort((a, b) => a.c.date.localeCompare(b.c.date));
}

/** Bester Act, dann Durchschnitt, dann das spätere Datum. */
function bestShow(shows) {
  const average = s => s.acts.reduce((sum, a) => sum + a.rating, 0) / s.acts.length;
  return shows.filter(s => s.acts.length).sort((a, b) =>
    b.acts[0].rating - a.acts[0].rating || average(b) - average(a) || b.c.date.localeCompare(a.c.date))[0] || null;
}

/** Städte zählen; Groß- und Kleinschreibung ist egal. */
function countCities(shows) {
  /** @type {Map<string, {name: string, count: number}>} */
  const cities = new Map();
  for (const { c } of shows) {
    const name = (c.city || '').trim(), key = name.toLowerCase();
    if (!name) continue;
    if (!cities.has(key)) cities.set(key, { name, count: 0 });
    cities.get(key).count++;
  }
  return [...cities.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'de'));
}

function sumSpent(shows) {
  const priced = shows.filter(s => s.price !== null);
  const total = priced.reduce((sum, s) => sum + s.price, 0);
  if (!total) return null;
  return {
    total,
    count: priced.length,
    missing: shows.filter(s => s.ticket && s.price === null).length,
    top: priced.reduce((max, s) => (s.price > max.price ? s : max)),
  };
}

/** Jahre mit besuchten Shows, neuestes zuerst. @returns {number[]} */
export function recapYears(now = new Date()) {
  return [...new Set(attendedShows(localIso(now)).map(yearOf))].sort((a, b) => b - a);
}

/**
 * Jahr, mit dem der Rückblick öffnet: das neueste, im Januar noch das vorige.
 * @param {number[]} years aus `recapYears()`
 * @returns {number|undefined}
 */
export function defaultRecapYear(years, now = new Date()) {
  const last = now.getFullYear() - 1;
  return now.getMonth() === 0 && years.includes(last) ? last : years[0];
}

/** @param {number} year @returns {Recap} */
export function buildRecap(year, now = new Date()) {
  const shows = attendedShows(localIso(now)).filter(s => yearOf(s) === year);
  const months = Array(12).fill(0);
  for (const s of shows) months[Number(s.c.date.slice(5, 7)) - 1]++;
  const festivals = shows.filter(s => s.fest).length;
  return {
    year,
    running: year === now.getFullYear(),
    shows,
    concerts: shows.length - festivals,
    festivals,
    months,
    best: bestShow(shows),
    cities: countCities(shows),
    spent: sumSpent(shows),
  };
}
