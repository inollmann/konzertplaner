vi.mock('./state.js', () => ({
  state: {
    eventTypeFilter: 'both',
    currentTab: 'list',
    dateFilter: 'both',
    activeFilters: new Set(),
    listSubTab: 'upcoming',
    listSortUpcoming: 'date-asc',
    listSortPast: 'date-desc',
  },
  getEvent: () => undefined,
}));

import { eventVisible, getListSort, getShowsCategory, getShowsSort, getShowsType, setListSort, setShowsCategory, setShowsSort, setShowsTypeFilter, switchListSubTab } from './filters.js';
import { state } from './state.js';

const pastFestival = { event_type: 'festival', name: 'Past Fest', date: '2000-06-15', tags: [] };
const futureFestival = { event_type: 'festival', name: 'Future Fest', date: '2099-06-15', tags: [] };
const taggedFestival = { event_type: 'festival', name: 'Tagged Fest', date: '2099-06-15', tags: ['tickets'] };
const futureTour = { event_type: 'tour', concerts: [{ date: '2099-09-01', tags: ['tickets'] }] };
const watchlistTour = { event_type: 'tour', concerts: [{ date: '2099-09-01', tags: ['watchlist'] }] };

beforeEach(() => {
  state.eventTypeFilter = 'both';
  state.currentTab = 'list';
  state.dateFilter = 'both';
  state.activeFilters = new Set();
  state.listSubTab = 'upcoming';
  state.listSortUpcoming = 'date-asc';
  state.listSortPast = 'date-desc';
});

describe('eventVisible', () => {
  describe('event-type filter', () => {
    it('shows any event when filter is both', () => {
      state.eventTypeFilter = 'both';
      expect(eventVisible(futureTour)).toBe(true);
      expect(eventVisible(futureFestival)).toBe(true);
    });
    it('hides festivals when filter is tour', () => {
      state.eventTypeFilter = 'tour';
      expect(eventVisible(futureTour)).toBe(true);
      expect(eventVisible(futureFestival)).toBe(false);
    });
    it('hides tours when filter is festival', () => {
      state.eventTypeFilter = 'festival';
      expect(eventVisible(futureTour)).toBe(false);
      expect(eventVisible(futureFestival)).toBe(true);
    });
  });

  describe('date filter (map tab only)', () => {
    it('hides future events when dateFilter is past', () => {
      state.currentTab = 'map';
      state.dateFilter = 'past';
      expect(eventVisible(pastFestival)).toBe(true);
      expect(eventVisible(futureFestival)).toBe(false);
    });
    it('hides past events when dateFilter is upcoming', () => {
      state.currentTab = 'map';
      state.dateFilter = 'upcoming';
      expect(eventVisible(futureFestival)).toBe(true);
      expect(eventVisible(pastFestival)).toBe(false);
    });
    it('shows both past and future when dateFilter is both', () => {
      state.currentTab = 'map';
      state.dateFilter = 'both';
      expect(eventVisible(futureFestival)).toBe(true);
      expect(eventVisible(pastFestival)).toBe(true);
    });
    it('ignores the date filter off the map tab', () => {
      state.currentTab = 'list';
      state.dateFilter = 'past';
      expect(eventVisible(futureFestival)).toBe(true);
    });
  });

  describe('tag filter', () => {
    it('shows events with no active filters', () => {
      expect(eventVisible(futureTour)).toBe(true);
    });
    it('shows a tour whose concert matches an active tag', () => {
      state.activeFilters.add('tickets');
      expect(eventVisible(futureTour)).toBe(true);
    });
    it('hides a tour whose concerts do not match an active tag', () => {
      state.activeFilters.add('tickets');
      expect(eventVisible(watchlistTour)).toBe(false);
    });
    it('shows a festival whose tags match an active tag', () => {
      state.activeFilters.add('tickets');
      expect(eventVisible(taggedFestival)).toBe(true);
    });
    it('hides a festival whose tags do not match an active tag', () => {
      state.activeFilters.add('tickets');
      expect(eventVisible(futureFestival)).toBe(false);
    });
    it('shows an event when any of multiple active tags match', () => {
      state.activeFilters.add('tickets');
      state.activeFilters.add('watchlist');
      expect(eventVisible(watchlistTour)).toBe(true);
      expect(eventVisible(futureTour)).toBe(true);
    });
  });
});

describe('getListSort', () => {
  it('returns the upcoming sort when listSubTab is upcoming', () => {
    state.listSubTab = 'upcoming';
    state.listSortUpcoming = 'date-asc';
    expect(getListSort()).toBe('date-asc');
  });
  it('returns the past sort when listSubTab is past', () => {
    state.listSubTab = 'past';
    state.listSortPast = 'date-desc';
    expect(getListSort()).toBe('date-desc');
  });
  it('reflects updated sort values', () => {
    state.listSubTab = 'upcoming';
    state.listSortUpcoming = 'rating-desc';
    expect(getListSort()).toBe('rating-desc');
    state.listSubTab = 'past';
    state.listSortPast = 'name-asc';
    expect(getListSort()).toBe('name-asc');
  });
});

describe('sort menu of the list', () => {
  beforeEach(() => {
    document.body.innerHTML = `<button id="lsub-upcoming" class="active"></button><button id="lsub-past"></button>
      <div id="list-sort"><svg><use href="#i-arrow-up"/></svg><span class="list-sort-short">Datum</span>
      <select>${['date-asc', 'date-desc', 'price-asc', 'price-desc'].map(v => `<option value="${v}"></option>`).join('')}</select></div>`;
  });
  const shown = () => [document.querySelector('select').value, document.querySelector('.list-sort-short').textContent, document.querySelector('use').getAttribute('href')];

  it('shows the chosen sort in short form', () => {
    setListSort('price-desc');
    expect(state.listSortUpcoming).toBe('price-desc');
    expect(shown()).toEqual(['price-desc', 'Preis', '#i-arrow-down']);
  });
  it('shows the stored sort of the other sub-tab', () => {
    switchListSubTab('past');
    expect(shown()).toEqual(['date-desc', 'Datum', '#i-arrow-down']);
    expect(document.getElementById('lsub-past').getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('lsub-upcoming').className).toBe('');
  });
});

describe('filters of the shows tab', () => {
  let changes;
  const count = () => { changes++; };
  beforeEach(() => {
    changes = 0;
    window.addEventListener('showsfilterchange', count);
    const field = (id, options) => `<div id="${id}"><svg><use href="#i-tag"/></svg><span class="list-sort-short"></span>
      <select>${options.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>`;
    document.body.innerHTML = `<div id="type-chooser" class="active"></div>${['both', 'tour', 'festival'].map(t => `<button id="type-${t}"></button>`).join('')}
      ${field('shows-group', [['none', 'Ohne Gruppen'], ['city', 'Nach Stadt']])}
      ${field('shows-sort', [['rating-desc', 'Bewertung: beste zuerst'], ['price-asc', 'Preis: günstigste zuerst'], ['alpha', 'Name: A–Z']])}`;
  });
  afterEach(() => { window.removeEventListener('showsfilterchange', count); });
  const field = id => ['select', '.list-sort-short', 'use'].map(q => document.querySelector(`#${id} ${q}`))
    .map((el, i) => (i === 0 ? el.value : i === 1 ? el.textContent : el.getAttribute('href')));

  it('marks only the chosen type', () => {
    setShowsTypeFilter('festival');
    expect(getShowsType()).toBe('festival');
    expect([...document.querySelectorAll('button')].map(b => [b.className, b.getAttribute('aria-pressed')]))
      .toEqual([['', 'false'], ['', 'false'], ['active', 'true']]);
    expect(document.getElementById('type-chooser').className).toBe('active');
    expect(changes).toBe(1);
  });
  it('shows the current grouping', () => {
    setShowsCategory('city');
    expect(getShowsCategory()).toBe('city');
    expect(field('shows-group')).toEqual(['city', 'Nach Stadt', '#i-tag']);
    expect(changes).toBe(1);
  });
  it('shows the current sort in short form', () => {
    setShowsSort('price-asc');
    expect(getShowsSort()).toBe('price-asc');
    expect(field('shows-sort')).toEqual(['price-asc', 'Preis', '#i-arrow-up']);
    setShowsSort('alpha');
    expect(field('shows-sort')).toEqual(['alpha', 'A–Z', '#i-arrow-down']);
    expect(changes).toBe(2);
  });
});
