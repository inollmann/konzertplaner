import { state } from './state.js';
import { buildDetailHTML, renderFestCard, renderList, renderTourCard, switchListView } from './list.js';
import { localIso } from './utils.js';

const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return localIso(d); };
const dom = html => { const d = document.createElement('div'); d.innerHTML = html; return d; };
const text = el => el?.textContent.replace(/\s+/g, ' ').trim();
const C = (date, extra = {}) => ({ id: `c${date}`, date, city: 'Köln', venue: 'Palladium', tags: [], ...extra });
const tour = (concerts, extra = {}) => ({ id: 't', event_type: 'tour', artist: ['Kopf'], tour_name: 'Tour', support: [], concerts, ...extra });
const card = (ev, past = false, year) => dom(renderTourCard(ev, past, year)).firstElementChild;
const cities = el => [...el.querySelectorAll('.cr-place b')].map(b => b.textContent);

beforeEach(() => {
  state.artists = []; state.allEvents = []; state.activeFilters = new Set(); state.eventTypeFilter = 'both';
  state.authEnabled = false; state.user = null; state.listSubTab = 'upcoming'; state.listView = 'list'; state.listSortUpcoming = 'date-asc';
});

describe('Terminzeile', () => {
  it('shows weekday, place, time and the price as ticket link', () => {
    const el = card(tour([C('2099-01-16', { time: '18:30', price: 38.5, ticket_link: 'https://x.de/?a="b' })]));
    expect(text(el.querySelector('.cr-weekday'))).toBe('Fr');
    expect(text(el.querySelector('.cr-place'))).toBe('Köln · Palladium');
    expect(text(el.querySelector('.cr-facts'))).toBe('18:30 Uhr · 38,50 €');
    expect(el.querySelector('a').getAttribute('href')).toBe('https://x.de/?a="b');
    expect(el.querySelector('a').rel).toBe('noopener');
  });

  it('names the link „Tickets“ without a price and drops unsafe links', () => {
    const facts = extra => text(card(tour([C('2099-01-16', extra)])).querySelector('.cr-facts'));
    expect(facts({ ticket_link: 'https://x.de' })).toBe('Tickets');
    expect(facts({ price: 10, ticket_link: 'javascript:alert(1)' })).toBe('10,00 €');
    expect(facts({ ticket_link: 'javascript:alert(1)' })).toBe('Zeit offen');
  });

  it('copes with missing date, city and venue', () => {
    const el = card(tour([C('', { city: '', venue: '' }), C('2099-01-01', { city: '' })], { artist: [], tour_name: '' }));
    expect([...el.querySelectorAll('.cr-place')].map(text)).toEqual(['Palladium', 'Ort offen']);
    expect(text(el.querySelector('.ec-title'))).toBe('Ohne Titel');
    expect(el.innerHTML).not.toMatch(/undefined|null|NaN/);
  });

  it('shows ranges across months and years', () => {
    const date = (from, to, year) => text(card(tour([C(from, { end_date: to })]), false, year).querySelector('.cr-date'));
    expect(date('2099-08-18', '2099-08-21', '2099')).toBe('Di–Fr 18–21 Aug');
    expect(date('2099-01-30', '2099-02-02', '2099')).toBe('Fr–Mo 30–2 Jan–Feb');
    expect(date('2099-12-30', '2100-01-02', '2099')).toBe('Mi–Sa 30–2 Dez–Jan');
    expect(date('2099-12-30', '2100-01-02')).toBe('Mi–Sa 30–2 Dez–Jan 2099/00');
    expect(date('2099-08-18', '2099-08-18', '2099')).toBe('Di 18 Aug');
  });

  it('shows the year only if it differs from the month header', () => {
    const el = card(tour([C('2099-12-30'), C('2100-01-02')]), false, '2099');
    expect([...el.querySelectorAll('.cr-year')].map(text)).toEqual(['2100']);
  });

  it('shows one status: tickets before watchlist', () => {
    const el = card(tour([C('2099-01-01', { tags: ['watchlist', 'tickets'] })]));
    expect([...el.querySelectorAll('.cr-tag')].map(text)).toEqual(['Tickets']);
  });
});

describe('Änderungen laut Eventim', () => {
  const none = { cancelled: false, date: null, end_date: null, time: null, venue: null, city: null, link: null };
  const fest = change => ({ id: 'f', event_type: 'festival', name: 'Fest', date: '2099-06-01', venue: 'Feld', city: 'Köln', bands_to_watch: [], tags: [], change });

  it('marks the concert in the row and in the label', () => {
    const el = card(tour([C('2099-01-01', { change: { ...none, cancelled: true } }), C('2099-01-02', { change: { ...none, date: '2099-02-02' } }), C('2099-01-03', { change: null })]));
    expect([...el.querySelectorAll('.crow')].map(r => text(r.querySelector('.cr-change')))).toEqual(['Abgesagt', 'Verlegt', undefined]);
    expect(el.getAttribute('aria-label')).toContain('Laut Eventim abgesagt');
    const f = dom(renderFestCard(fest({ ...none, venue: 'Wiese' }), false)).firstElementChild;
    expect(text(f.querySelector('.cr-change'))).toBe('Neuer Ort');
    expect(f.getAttribute('aria-label')).toContain('Neuer Ort laut Eventim');
  });

  it('shows the notice at the affected concert, also at past ones, and keeps the tags', () => {
    const el = dom(buildDetailHTML(tour([C('2020-01-01', { tags: ['tickets'], change: { ...none, date: '2099-02-02' } }), C('2099-01-03', { change: null })])));
    expect([...el.querySelectorAll('.detail-concert-item')].map(i => i.querySelectorAll('.detail-change').length)).toEqual([1, 0]);
    expect(text(el.querySelector('.detail-change-text'))).toBe('Laut Eventim verlegt: 2. Februar 2099');
    expect(el.querySelectorAll('.active-tickets')).toHaveLength(1);
    expect(dom(buildDetailHTML(fest({ ...none, cancelled: true }))).querySelectorAll('.detail-change.is-cancelled')).toHaveLength(1);
    expect(dom(buildDetailHTML(fest(null))).querySelector('.detail-change')).toBeNull();
  });
});

describe('Auswahl der Termine', () => {
  it('shows at most 4: own status first, then the next ones, sorted by date', () => {
    const cs = Array.from({ length: 30 }, (_, i) => C(day(i - 2), { city: `S${i}`, tags: i === 20 ? ['watchlist'] : [] }));
    const el = card(tour(cs));
    expect(cities(el)).toEqual(['S2', 'S3', 'S4', 'S20']);
    expect(text(el.querySelector('.ec-more'))).toBe('+ 26 weitere Termine');
    expect(el.classList.contains('is-wide')).toBe(true);
  });

  it('fills up with the latest past dates and dims them', () => {
    const el = card(tour([-9, -6, 3, 5, 12].map(n => C(day(n), { city: `T${n}` }))));
    expect(cities(el)).toEqual(['T-6', 'T3', 'T5', 'T12']);
    expect(el.querySelectorAll('.is-done')).toHaveLength(1);
    expect(text(el.querySelector('.ec-more'))).toBe('+ 1 weiterer Termin');
  });

  it('counts only concerts with an active tag filter', () => {
    state.activeFilters.add('tickets');
    const el = card(tour([C('2099-01-01'), C('2099-01-02', { city: 'Ulm', tags: ['tickets'] })]));
    expect(cities(el)).toEqual(['Ulm']);
    expect(el.querySelector('.ec-more')).toBeNull();
  });

  it('dims nothing on the past tab', () => {
    expect(card(tour([C('2001-01-01')]), true).querySelector('.is-done, .ec-eyebrow, .cr-facts')).toBeNull();
  });
});

describe('Supports', () => {
  const support = ['A', 'B', 'C'];
  const diffs = concerts => [...card(tour(concerts, { support })).querySelectorAll('.crow')].map(r => text(r.querySelector('.cr-diff')) || '');

  it('names deviations per concert', () => {
    expect(diffs([
      C('2099-01-01'),
      C('2099-01-02', { support_present: ['A', 'C'] }),
      C('2099-01-03', { support_present: ['B'] }),
      C('2099-01-04', { no_support: true }),
    ])).toEqual(['', 'ohne B', 'nur mit B', 'ohne Support']);
  });

  it('lists in the head only who plays at one of the concerts', () => {
    const acts = concerts => text(card(tour(concerts, { support })).querySelector('.ec-acts'));
    expect(acts([C('2099-01-01', { support_present: ['C', 'A'] })])).toBe('mit A, C');
    expect(acts([C('2099-01-01', { no_support: true })])).toBeUndefined();
    expect(acts([])).toBe('mit A, B, C');
  });

  it('claims nothing about concerts without information', () => {
    expect(diffs([C('2099-01-01'), C('2099-01-02', { support_present: ['A', 'B', 'C', 'Gast'] })])).toEqual(['', '']);
  });
});

describe('Favoriten', () => {
  beforeEach(() => { state.artists = [{ name: 'B', followed: true }, { name: 'Kopf', followed: true }]; });

  it('marks names without a star, but not in „ohne X“', () => {
    const el = card(tour([C('2099-01-01'), C('2099-01-02', { support_present: ['A', 'C'] }), C('2099-01-03', { support_present: ['B'] })], { support: ['A', 'B', 'C'] }));
    expect([...el.querySelectorAll('.is-fav')].map(text)).toEqual(['Kopf', 'B', 'B']);
    expect(el.querySelector('.is-fav').title).toBe('In deinen Favoriten');
    expect(el.querySelector('.is-fav svg')).toBeNull();
    expect(el.getAttribute('aria-label')).toContain('In deinen Favoriten: Kopf, B');
  });

  it('marks title, supports and chips in the detail view', () => {
    const el = dom(buildDetailHTML(tour([C('2099-01-01', { support_present: ['B'] }), C('2099-01-02', { no_support: true }), C('2099-01-03')], { support: ['B'] })));
    expect(el.querySelector('.detail-title .is-fav')).not.toBeNull();
    expect(el.querySelector('.detail-support .is-fav')).not.toBeNull();
    expect(text(el.querySelector('.act-chip.is-fav'))).toBe('B (In deinen Favoriten)');
    expect([...el.querySelectorAll('.concert-support-acts')].map(text)).toEqual(['B (In deinen Favoriten)', 'ohne Support']);
    expect(el.querySelector('.is-fav svg')).toBeNull();
  });

  it('offers the rating after the own concert, while the tour goes on', () => {
    const bars = (...concerts) => dom(buildDetailHTML(tour(concerts))).querySelectorAll('.detail-ratings-block').length;
    const own = { tags: ['tickets'] };
    expect(bars(C(day(-1), own), C(day(5)))).toBe(1);
    expect(bars(C(day(-1)), C(day(5), own))).toBe(0);
    expect(bars(C(day(-2)), C(day(-1), own))).toBe(2);
  });

  it('puts favourites first in a festival lineup', () => {
    const el = dom(renderFestCard({ id: 'f', event_type: 'festival', name: 'Fest', date: '2099-08-01', bands_to_watch: ['X', 'B'], tags: [] }, false));
    expect(text(el.querySelector('.ec-acts'))).toBe('B, X');
    expect(text(el.querySelector('.ec-eyebrow'))).toMatch(/^Festival · in \d+ Tagen$/);
  });
});

describe('Personen und fremde Texte', () => {
  it('shows friends in the row and names everybody in the label', () => {
    state.authEnabled = true; state.user = { id: 'me', name: 'Ich' };
    const el = card(tour([C('2099-01-01', { attendees: [{ id: 'me', name: 'Ich', status: 'tickets' }, { id: 'a', name: 'Anna', status: 'tickets' }] })],
      { members: [{ id: 'me', name: 'Ich' }, { id: 'a', name: 'Anna' }] }));
    expect(el.querySelectorAll('.cr-people .avatar')).toHaveLength(1);
    expect(el.getAttribute('aria-label')).toContain('Tickets gekauft: Ich, Anna');
  });

  it('keeps hostile values inert', () => {
    const x = '"><img src=x onerror=1>';
    const el = dom(renderTourCard({ ...tour([C('2099-01-01', { city: x, venue: x, time: x, support_present: [x] }), C('2099-01-02', { support_present: ['Y'] })], { artist: [x, x], tour_name: x, support: [x, 'Y'] }), id: x, poster: x }, false)
      + renderFestCard({ id: x, event_type: 'festival', name: x, date: '2099-01-01', bands_to_watch: [x], city: x, tags: [x] }, false));
    expect(el.children).toHaveLength(2);
    expect(el.querySelectorAll('[onerror]')).toHaveLength(0);
    expect(el.querySelectorAll('img')).toHaveLength(1);
  });
});

describe('renderList', () => {
  beforeEach(() => {
    document.body.innerHTML = '<button id="lview-list"></button><button id="lview-wall"></button><div id="event-list"></div>';
    window.openDetail = vi.fn();
    state.allEvents = [tour([C(day(5), { ticket_link: 'https://x.de' })])];
  });

  it('opens the detail view by click and keyboard, but not from the ticket link', async () => {
    // Die Klicks verdrahtet renderList nur beim ersten Aufruf.
    vi.resetModules();
    const fresh = await import('./list.js');
    Object.assign((await import('./state.js')).state, { allEvents: state.allEvents, listSubTab: 'upcoming', listView: 'list' });
    fresh.renderList();
    const el = document.querySelector('.ecard'), link = el.querySelector('a');
    const key = target => { const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); target.dispatchEvent(e); return e; };
    link.addEventListener('click', e => e.preventDefault());
    link.click();
    expect(key(link).defaultPrevented).toBe(false);
    expect(window.openDetail).not.toHaveBeenCalled();
    el.querySelector('.ec-title').click();
    expect(key(el).defaultPrevented).toBe(true);
    expect(window.openDetail.mock.calls).toEqual([['t'], ['t']]);
  });

  it('shows the year when sorted by price, because there are no headers', () => {
    renderList();
    expect(document.querySelector('.cr-year')).toBeNull();
    state.listSortUpcoming = 'price-asc';
    renderList();
    expect(document.querySelector('.list-month-header')).toBeNull();
    expect(text(document.querySelector('.cr-year'))).toBe(day(5).slice(0, 4));
  });

  it('switches views and shows the empty state', () => {
    switchListView('wall');
    expect(document.getElementById('lview-wall').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.poster-card')).not.toBeNull();
    state.listSubTab = 'past';
    renderList();
    expect(text(document.querySelector('.empty-state h3'))).toBe('Keine vergangenen Events');
  });
});
