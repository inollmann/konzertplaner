import { state } from './state.js';
import { hideHistogramTooltip, ratedConcert, renderShows } from './shows.js';
import { buildDetailHTML } from './list.js';
import { setShowsCategory, setShowsSort, setShowsTypeFilter } from './filters.js';

const text = el => el?.textContent.replace(/\s+/g, ' ').trim();
const all = sel => [...document.querySelectorAll(sel)];
const texts = sel => all(sel).map(text);
const C = (date, extra = {}) => ({ id: `c${date}`, date, city: 'Köln', venue: 'Palladium', tags: [], support_present: [], ...extra });
const tour = (id, artist, concerts, extra = {}) => ({ id, event_type: 'tour', artist: [].concat(artist), tour_name: '', support: [], concerts, ...extra });
const fest = (id, bands, extra = {}) => ({ id, event_type: 'festival', name: 'Open Air', date: '2023-08-13', end_date: '2023-08-16', city: 'Wacken', venue: 'Acker', tags: [], bands_to_watch: bands, ...extra });

const options = pairs => pairs.map(v => `<option value="${v}">${v}</option>`).join('');
const field = (id, pairs) => `<div id="${id}"><svg><use href=""/></svg><span class="list-sort-short"></span><select>${options(pairs)}</select></div>`;

/** Events und Bewertungen setzen und zeichnen. */
function show(events, ratings, { sort = 'rating-desc', group = 'none', type = 'both' } = {}) {
  state.allEvents = events;
  state.ratings = ratings;
  setShowsTypeFilter(type); setShowsSort(sort); setShowsCategory(group);
  renderShows();
}

// Einmal für alle Tests: Die Listener hängen an den Containern.
beforeAll(() => {
  document.body.innerHTML = `
    ${field('shows-group', ['none', 'event', 'venue', 'city', 'artist', 'year'])}
    ${field('shows-sort', ['rating-desc', 'rating-asc', 'date-desc', 'date-asc', 'price-desc', 'price-asc', 'alpha'])}
    <div id="histogram-ratings"></div><div id="histogram-years"></div><div id="histogram-cities"></div>
    <div id="histogram-tooltip"></div><div id="shows-list"></div>`;
});
beforeEach(() => { state.artists = []; state.authEnabled = false; state.user = null; });

describe('maßgeblicher Termin', () => {
  const today = '2024-06-01';
  const pick = (...concerts) => ratedConcert(concerts, today).date;
  const mine = { tags: ['tickets'] };

  it('prefers the first past date with an own ticket', () => {
    expect(pick(C('2024-01-01'), C('2024-03-01', mine), C('2024-02-01', mine), C('2024-09-01', mine))).toBe('2024-02-01');
  });
  it('falls back to the first past date, then to the first one', () => {
    expect(pick(C('2024-02-01'), C('2024-01-01', { tags: ['watchlist'] }), C('2024-09-01', mine))).toBe('2024-01-01');
    expect(pick(C('2024-09-02', mine), C('2024-09-01'))).toBe('2024-09-01');
  });
  it('treats a running or undated one as not past', () => {
    expect(pick(C(''), C('2024-05-31', { end_date: '2024-06-02' }), C('2024-05-30', { end_date: '2024-05-31' }))).toBe('2024-05-30');
  });
});

describe('Zeilen je Act', () => {
  it('counts a rating once for a tour with several dates, also in the histograms', () => {
    show([tour('t', 'Kopf', [C('2023-01-01'), C('2023-01-02', { city: 'Wien', tags: ['tickets'] })])], { t: { Kopf: 9 } });
    expect(texts('.show-row')).toHaveLength(1);
    expect(text(document.querySelector('.sr-place'))).toBe('Wien · Palladium');
    expect(text(document.querySelector('.sr-date'))).toBe('2. Jan. 2023');
    for (const id of ['ratings', 'years', 'cities']) expect(texts(`#histogram-${id} .histogram-bar-count`)).toEqual(['1']);
    expect(texts('#histogram-cities .histogram-bar-label')).toEqual(['Wien']);
  });

  it('includes co-headliners and tells how an act played', () => {
    const t = tour('t', ['A', 'B'], [C('2023-01-01', { artist: 'A', support_present: ['S'] })], { tour_name: 'Tournee', support: ['S'] });
    show([t, fest('f', ['F'])], { t: { A: 9, B: 8, S: 7 }, f: { F: 6 } });
    expect(all('.show-row').map(r => [text(r.querySelector('.sr-act')), text(r.querySelector('.sr-context'))]))
      .toEqual([['A', 'Tournee'], ['B', 'Tournee'], ['S', 'mit A + B'], ['F', 'Open Air']]);
    // Dieselben Acts lassen sich in der Detailansicht bewerten.
    const detail = document.createElement('div');
    detail.innerHTML = buildDetailHTML(t);
    expect([...detail.querySelectorAll('.rating-label')].map(text)).toEqual(['A', 'B', 'S']);
  });

  it('accepts a single artist as text and leaves out an empty tour name', () => {
    show([{ ...tour('t', '', [C('2023-01-01')]), artist: 'Solo' }], { t: { Solo: 5 } });
    expect(text(document.querySelector('.sr-act'))).toBe('Solo');
    expect(document.querySelector('.sr-context')).toBeNull();
  });

  it('filters by type and shows the empty state', () => {
    const events = [tour('t', 'A', [C('2023-01-01')]), fest('f', ['F'])];
    show(events, { t: { A: 9 }, f: { F: 6 } }, { type: 'festival' });
    expect(texts('.sr-act')).toEqual(['F']);
    show(events, { t: { A: 9 } }, { type: 'festival' });
    expect(text(document.querySelector('#shows-list h3'))).toBe('Keine bewerteten Shows');
  });

  it('marks favourites', () => {
    state.artists = [{ name: 'A', followed: true }];
    show([tour('t', 'A', [C('2023-01-01')])], { t: { A: 9 } });
    expect(text(document.querySelector('.sr-act .is-fav'))).toBe('A');
    expect(document.querySelector('.show-row').getAttribute('aria-label')).toBe('A: 9 von 10. 1. Januar 2023, Köln, Palladium. In deinen Favoriten: A');
  });

  it('opens the event', () => {
    window.openEventModal = vi.fn();
    const t = tour('t', 'A', [C('2023-01-01')]);
    show([t], { t: { A: 9 } });
    document.querySelector('.sr-act').click();
    show([t], { t: { A: 9 } }, { group: 'event' });
    document.querySelector('.show-card .ec-title').click();
    expect(window.openEventModal.mock.calls).toEqual([[t], [t]]);
  });
});

describe('Überschriften und Sortierung', () => {
  const events = [
    tour('x', 'Beta', [C('2022-05-01', { price: '20.5', support_present: ['Alpha'] })], { support: ['Alpha'] }),
    tour('y', 'Gamma', [C('2023-05-01', { city: 'Aachen', venue: 'Halle', price: 100 })]),
    tour('z', 'Delta', [C('', { city: '', venue: '' })]),
  ];
  const ratings = { x: { Beta: 9, Alpha: 7 }, y: { Gamma: 9 }, z: { Delta: 10 } };
  const view = opts => { show(events, ratings, opts); return [texts('.list-month-header span'), texts('.list-month-header small'), texts('.sr-act')]; };

  it('follows the sort without groups', () => {
    expect(view({})).toEqual([['10 von 10', '9 von 10', '7 von 10'], ['1 Act', '2 Acts', '1 Act'], ['Delta', 'Gamma', 'Beta', 'Alpha']]);
    expect(view({ sort: 'rating-asc' })[0]).toEqual(['7 von 10', '9 von 10', '10 von 10']);
    expect(view({ sort: 'date-desc' })).toEqual([['2023', '2022', 'Datum offen'], ['1 Act', '2 Acts', '1 Act'], ['Gamma', 'Beta', 'Alpha', 'Delta']]);
    expect(view({ sort: 'date-asc' })[0]).toEqual(['2022', '2023', 'Datum offen']);
  });

  it('has no headings for price and name', () => {
    expect(view({ sort: 'price-asc' })).toEqual([[], [], ['Beta', 'Alpha', 'Gamma', 'Delta']]);
    expect(texts('.sr-price')).toEqual(['20,50 €', '20,50 €', '100,00 €']);
    expect(view({ sort: 'price-desc' })[2]).toEqual(['Gamma', 'Beta', 'Alpha', 'Delta']);
    expect(view({ sort: 'alpha' })).toEqual([[], [], ['Alpha', 'Beta', 'Delta', 'Gamma']]);
    expect(texts('.sr-price')).toEqual([]);
  });

  it('names the groups', () => {
    expect(view({ group: 'city' }).slice(0, 2)).toEqual([['Aachen', 'Köln', 'Stadt offen'], ['1 Act', '2 Acts', '1 Act']]);
    expect(view({ group: 'venue' })[0]).toEqual(['Halle', 'Palladium', 'Venue offen']);
    expect(view({ group: 'artist' })[0]).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma']);
    expect(view({ group: 'year' })[0]).toEqual(['2023', '2022', 'Datum offen']);
  });

  it('copes with names like __proto__', () => {
    show([tour('x', 'A', [C('2022-05-01', { city: '__proto__' })])], { x: { A: 5 } }, { group: 'city' });
    expect(texts('.list-month-header span')).toEqual(['__proto__']);
    expect(texts('#histogram-cities .histogram-bar-label')).toEqual(['__proto__']);
  });
});

describe('Karten je Show', () => {
  const events = [
    tour('a', ['A', 'A2'], [C('2023-03-01', { price: 45, support_present: ['S2', 'S1'] })], { support: ['S1', 'S2'], tour_name: 'Tournee', poster: 'p1' }),
    tour('b', 'B', [C('2023-02-01', { support_present: ['S1'] })], { support: ['S1'] }),
    fest('f', ['Z', 'Y']),
    tour('c', 'C', [C('2022-02-01')]),
  ];
  const ratings = { a: { S2: 5, S1: 9, A2: 6 }, b: { B: 9, S1: 8 }, f: { Y: 10, Z: 1 }, c: { C: 3 } };

  it('sorts by the best act, then by the average', () => {
    show(events, ratings, { group: 'event' });
    expect(texts('.ec-title')).toEqual(['Open Air', 'B', 'A + A2', 'C']);
    expect(texts('.list-month-header')).toEqual([]);
  });

  it('keeps the acts in the order of the event', () => {
    show(events, ratings, { group: 'event', sort: 'date-desc' });
    expect(all('.show-card').map(c => [...c.querySelectorAll('.sa-name')].map(text))).toEqual([['Z', 'Y'], ['A2', 'S1', 'S2'], ['B', 'S1'], ['C']]);
    expect(texts('.list-month-header')).toEqual(['20233 Shows', '20221 Show']);
  });

  it('shows poster, date, tour, place and price', () => {
    show(events, ratings, { group: 'event', sort: 'date-desc' });
    const [f, a] = all('.show-card');
    expect(text(f.querySelector('.ec-eyebrow'))).toBe('Festival · 13.–16. Aug. 2023');
    expect(f.querySelector('.ec-poster use').getAttribute('href')).toBe('#i-music');
    expect(a.querySelector('img').getAttribute('src')).toBe('/api/img/p1');
    expect(['.ec-eyebrow', '.ec-sub', '.cr-place', '.cr-facts'].map(s => text(a.querySelector(s)))).toEqual(['1. März 2023', 'Tournee', 'Köln · Palladium', '45,00 €']);
  });

  it('shows ranges across months and years', () => {
    const date = (from, to) => { show([fest('f', ['Z'], { date: from, end_date: to })], ratings, { group: 'event' }); return text(document.querySelector('.ec-eyebrow')); };
    expect(date('2023-07-30', '2023-08-02')).toBe('Festival · 30. Juli – 2. Aug. 2023');
    expect(date('2022-12-30', '2023-01-02')).toBe('Festival · 30. Dez. 2022 – 2. Jan. 2023');
  });
});

it('escapes everything that comes from events', () => {
  const x = '<img src=x onerror=alert(1)>"\'';
  const events = [
    tour(`t${x}`, `K${x}`, [C('2023-01-01', { city: x, venue: x, price: x, support_present: [`S${x}`] })], { tour_name: x, support: [`S${x}`], poster: x }),
    fest('f', [`F${x}`], { name: x, city: x, price: `5${x}` }),
  ];
  const ratings = { [`t${x}`]: { [`K${x}`]: 9, [`S${x}`]: 8 }, f: { [`F${x}`]: 7 } };
  for (const group of ['none', 'event', 'venue', 'city', 'artist']) {
    for (const sort of ['rating-desc', 'price-desc']) {
      show(events, ratings, { group, sort });
      document.querySelector('#histogram-cities .histogram-bar').click();
      expect(document.querySelectorAll('[onerror]')).toHaveLength(0);
      expect(all('#shows-list [data-event-id]').map(el => el.dataset.eventId)).toContain(`t${x}`);
      expect(document.getElementById('histogram-tooltip').style.display).toBe('block');
    }
  }
});

describe('Diagramme', () => {
  const events = [tour('t', 'A', [C('2023-01-01', { support_present: ['S'] })]), fest('f', ['F', 'G'])];
  const ratings = { t: { A: 9, S: 8 }, f: { F: 9, G: 9 } };
  const tooltip = () => document.getElementById('histogram-tooltip');
  /** Balken an eine Stelle im sichtbaren Bereich legen. */
  const place = (bar, top) => { bar.getBoundingClientRect = () => /** @type {any} */ ({ left: 40, top, bottom: top + 28 }); };

  it('counts acts and splits tours and festivals', () => {
    show(events, ratings);
    expect(all('#histogram-ratings .histogram-bar').map(b => [b.dataset.histKey, text(b.querySelector('.histogram-bar-count'))])).toEqual([['9', '3'], ['8', '1']]);
    expect(texts('#histogram-years .histogram-bar-count')).toEqual(['4']);
    expect(texts('#histogram-cities .histogram-bar-count')).toEqual(['2', '2']);
    expect(all('#histogram-years .histogram-bar-fill').map(f => f.getAttribute('style'))).toEqual(['width:50%;background:var(--tour)', 'width:50%;background:var(--festival)']);
  });

  it('opens the entries at the bar, whatever the scroll position', () => {
    show(events, ratings);
    window.scrollY = 700; window.scrollX = 30;
    const bar = all('#histogram-ratings .histogram-bar')[0];
    place(bar, 200);
    bar.click();
    expect([tooltip().style.display, tooltip().style.left, tooltip().style.top]).toEqual(['block', '40px', '236px']);
    expect(texts('.histogram-tooltip-item')).toEqual(['A · 1. Jan. 2023 · Köln', 'F · 13. Aug. 2023 · Wacken', 'G · 13. Aug. 2023 · Wacken']);
    place(bar, window.innerHeight - 30);
    bar.click(); // zweiter Klick schließt
    expect(tooltip().style.display).toBe('none');
    bar.click();
    expect(tooltip().style.top).toBe(`${window.innerHeight - 38}px`); // darüber
    window.scrollY = 0; window.scrollX = 0;
    hideHistogramTooltip();
  });

  it('closes once the bar has moved away', () => {
    show(events, ratings);
    const bar = all('#histogram-ratings .histogram-bar')[0];
    place(bar, 200);
    bar.click();
    window.dispatchEvent(new Event('scroll'));
    expect(tooltip().style.display).toBe('block');
    place(bar, 100);
    window.dispatchEvent(new Event('scroll'));
    expect(tooltip().style.display).toBe('none');
  });
});
