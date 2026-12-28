import { beforeEach, describe, expect, it } from 'vitest';
import { state } from './state.js';
import { buildRecap, defaultRecapYear, recapYears } from './recap-data.js';

const NOW = new Date(2026, 11, 28, 12);
const mine = ['tickets'];
const C = (date, extra = {}) => ({ id: `c${date}`, date, city: 'Köln', venue: 'Palladium', tags: mine, support_present: [], ...extra });
const tour = (id, artist, concerts, extra = {}) => ({ id, event_type: 'tour', artist: [].concat(artist), support: [], concerts, ...extra });
const fest = (id, extra = {}) => ({ id, event_type: 'festival', name: 'Open Air', date: '2026-08-07', end_date: '2026-08-09', city: 'Büsum', tags: mine, bands_to_watch: ['F', 'G'], ...extra });
const show = (events, ratings = {}) => { state.allEvents = events; state.ratings = ratings; };

beforeEach(() => show([]));

describe('besuchte Shows', () => {
  it('counts past dates with an own ticket, each date of a tour once', () => {
    show([
      tour('t', 'A', [C('2026-03-01'), C('2026-03-02'), C('2026-03-03', { tags: [] }), C('2026-03-04', { tags: ['watchlist'] }), C('2026-12-30')]),
      fest('f'), tour('old', 'B', [C('2025-05-05')]), tour('open', 'C', [C('')]),
    ]);
    const r = buildRecap(2026, NOW);
    expect([r.shows.length, r.concerts, r.festivals, r.running]).toEqual([3, 2, 1, true]);
    expect(r.months).toEqual([0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
    expect(recapYears(NOW)).toEqual([2026, 2025]);
    expect(buildRecap(2025, NOW).running).toBe(false);
  });

  it('counts a rated event without a ticket, but not its price', () => {
    show([tour('t', 'A', [C('2026-03-01', { tags: [], price: 40 }), C('2026-03-02', { tags: [] })])], { t: { A: 7 } });
    const r = buildRecap(2026, NOW);
    expect(r.shows.map(s => s.c.date)).toEqual(['2026-03-01']);
    expect(r.spent).toBeNull();
  });
});

describe('bester Abend', () => {
  it('takes the best act, then the average, then the later date', () => {
    const at = (id, date) => tour(id, 'A', [C(date, { support_present: ['S'] })], { support: ['S'] });
    show([at('a', '2026-01-10'), at('b', '2026-02-10'), at('c', '2026-03-10'), at('d', '2026-04-10')],
      { a: { A: 9, S: 9 }, b: { S: 10, A: 6 }, c: { A: 10, S: 5 }, d: { A: 8 } });
    const { best } = buildRecap(2026, NOW);
    expect(best.ev.id).toBe('b');
    expect(best.acts).toEqual([{ act: 'S', rating: 10 }, { act: 'A', rating: 6 }]);
    state.ratings.c.S = 6;
    expect(buildRecap(2026, NOW).best.ev.id).toBe('c');
  });

  it('is missing without ratings', () => {
    show([fest('f')]);
    expect(buildRecap(2026, NOW).best).toBeNull();
  });
});

it('counts cities regardless of case and skips missing ones', () => {
  show([tour('t', 'A', [C('2026-01-01'), C('2026-01-02', { city: 'Berlin' }), C('2026-01-03', { city: 'köln ' }), C('2026-01-04', { city: 'Aachen' }), C('2026-01-05', { city: '' })])]);
  expect(buildRecap(2026, NOW).cities).toEqual([{ name: 'Köln', count: 2 }, { name: 'Aachen', count: 1 }, { name: 'Berlin', count: 1 }]);
});

it('sums prices and tells how many are missing', () => {
  show([tour('t', 'A', [C('2026-01-01', { price: 30.5 }), C('2026-01-02', { price: null }), C('2026-01-03', { price: '0' })]), fest('f', { price: 129 })]);
  const { spent } = buildRecap(2026, NOW);
  expect(spent).toMatchObject({ total: 159.5, count: 3, missing: 1 });
  expect(spent.top.title).toBe('Open Air');
});

it('opens with the newest year, in January with the last one', () => {
  expect(defaultRecapYear([2026, 2025], NOW)).toBe(2026);
  expect(defaultRecapYear([2027, 2026], new Date(2027, 0, 15))).toBe(2026);
  expect(defaultRecapYear([2027, 2025], new Date(2027, 0, 15))).toBe(2027);
  expect(defaultRecapYear([2027, 2026], new Date(2027, 1, 1))).toBe(2027);
  expect(defaultRecapYear([], NOW)).toBeUndefined();
});
