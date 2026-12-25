import { state } from './state.js';
import { artistDetailRatingsHtml, artistRatingsSummary } from './ratings.js';

const C = (date, extra = {}) => ({ id: `c${date}`, date, city: 'Köln', venue: 'Palladium', tags: [], support_present: [], ...extra });
const tour = (id, artist, concerts, extra = {}) => ({ id, event_type: 'tour', artist: [].concat(artist), support: [], concerts, ...extra });
const fest = (id, bands, extra = {}) => ({ id, event_type: 'festival', name: 'Open Air', date: '2023-08-13', end_date: '2023-08-16', venue: 'Acker', bands_to_watch: bands, ...extra });

const text = el => el.textContent.replace(/\s+/g, ' ').trim();
const dom = html => { const el = document.createElement('div'); el.innerHTML = html; return el; };
/** Zeilen im Katalog: Text und Note. */
const summary = name => [...dom(artistRatingsSummary(name)).children].map(text);
/** Zeilen in der Karte ohne die Überschrift. */
const detail = name => [...(dom(artistDetailRatingsHtml(name)).firstElementChild?.children || [])].slice(1).map(text);

/** @param {any[]} events @param {any} ratings */
function set(events, ratings) { state.allEvents = events; state.ratings = ratings; }

describe('Bewertungen in der Artist-Karte', () => {
  it('lists a tour with several dates once, with the decisive date', () => {
    set([tour('t', 'A', [C('2023-01-01'), C('2023-01-02', { venue: 'Halle', tags: ['tickets'] }), C('2023-01-03')])], { t: { A: 9 } });
    expect(summary('A')).toEqual(['A · 2. Jan. 9/10']);
    expect(detail('A')).toEqual(['A – 2. Jan. Halle 9/10']);
  });

  it('includes co-headliners, supports and festivals', () => {
    set([
      tour('t', ['A', 'B'], [C('2023-01-01', { artist: 'A', support_present: ['S'] })], { support: ['S'] }),
      fest('f', ['B', 'S']),
    ], { t: { A: 9, B: 8, S: 7 }, f: { B: 6, S: 5 } });
    expect(summary('B')).toEqual(['A + B · 1. Jan. 8/10', 'Open Air · 13. Aug. 6/10']);
    expect(detail('S')).toEqual(['A + B – 1. Jan. Palladium 7/10', 'Open Air 13. Aug. 5/10']);
  });

  it('ignores the case, but reads the rating under the name of the event', () => {
    set([tour('t', 'GOJIRA', [C('2023-01-01')]), fest('f', ['gojira'])], { t: { GOJIRA: 9 }, f: { gojira: 7 } });
    expect(summary('Gojira')).toEqual(['GOJIRA · 1. Jan. 9/10', 'Open Air · 13. Aug. 7/10']);
    expect(detail('Gojira')).toHaveLength(2);
  });

  it('is empty without a rating', () => {
    set([tour('t', ['A', 'B'], [C('2023-01-01')])], { t: { A: 9 }, weg: { B: 3 } });
    expect([artistRatingsSummary('B'), artistDetailRatingsHtml('B')]).toEqual(['', '']);
  });

  it('escapes names and places', () => {
    const x = '<img src=x onerror=alert(1)>';
    set([tour('t', x, [C('2023-01-01', { venue: x })]), fest('f', [x], { name: x })], { t: { [x]: 9 }, f: { [x]: 8 } });
    expect(dom(artistRatingsSummary(x) + artistDetailRatingsHtml(x)).querySelector('img')).toBeNull();
    expect(detail(x)).toEqual([`${x} – 1. Jan. ${x} 9/10`, `${x} 13. Aug. 8/10`]);
  });
});
