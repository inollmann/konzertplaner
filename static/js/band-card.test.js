import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { state } from './state.js';
import { averageRating, bandShows, showContext } from './band-data.js';
import { bandCardClick, closeBandCard, openBandCard } from './band-card.js';

const NOW = new Date(2026, 11, 28, 12);
const C = (date, extra = {}) => ({ id: `c${date}`, date, city: 'Köln', venue: 'Palladium', tags: ['tickets'], support_present: [], ...extra });
const tour = (id, artist, concerts, extra = {}) => ({ id, event_type: 'tour', artist: [artist], support: [], concerts, ...extra });
const fest = (extra = {}) => ({ id: 'f', event_type: 'festival', name: 'Open Air', date: '2024-08-07', city: 'Büsum', tags: ['tickets'], bands_to_watch: ['Band'], ...extra });
const flush = () => new Promise(r => setTimeout(r));
const evil = '<img src=x onerror=1>';

const body = () => document.getElementById('band-body');
const click = selector => bandCardClick({ target: body().querySelector(selector) });

/** Antworten der Reihe nach; die letzte gilt weiter. */
function serve(...answers) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push([url, init?.method, init?.body && JSON.parse(init.body)]);
    const [data, status = 200] = answers.length > 1 ? answers.shift() : answers[0];
    return new Response(JSON.stringify(data), { status });
  }));
  return calls;
}
const heard = (extra = {}) => [{
  status: 'ok', error: '', artist_id: 'a1', choices: [], url: 'https://www.setlist.fm/search?query=Band',
  shows: [{ songs: 2, url: 'https://www.setlist.fm/x' }, { songs: 0 }],
  songs: [{ name: 'Lucid', cover: null, count: 2 }, { name: evil, cover: 'Other', count: 1 }], ...extra,
}];

beforeEach(() => {
  document.body.innerHTML = `<div id="detail-bd"></div><div id="artist-modal"></div>
    <div class="modal-backdrop" id="band-modal"><span id="band-title"></span><button id="band-edit"></button><button id="band-close"></button><div id="band-body"></div></div>`;
  state.features = { setlists: true };
  state.artists = [];
  state.ratings = {};
  state.allEvents = [tour('t', 'Band', [C('2025-03-01'), C('2025-03-02', { tags: [] })], { tour_name: 'Tour' }), fest()];
});
afterEach(() => { closeBandCard(); vi.unstubAllGlobals(); });

describe('eigene Abende', () => {
  it('finds attended shows as headliner, support and at festivals, newest first', () => {
    state.allEvents.push(
      tour('s', 'Head', [C('2026-01-01', { support_present: ['BAND '] }), C('2026-01-02')], { support: ['Band'] }),
      tour('n', 'Band', [C('2099-01-01')]), tour('o', 'Other', [C('2025-05-05')]));
    state.ratings = { s: { 'BAND ': 9 }, f: { Band: 6 } };
    const shows = bandShows('band', NOW);
    expect(shows.map(s => [s.c.date, s.rating])).toEqual([['2026-01-01', 9], ['2025-03-01', null], ['2024-08-07', 6]]);
    expect(shows.map(s => showContext(s, 'Band'))).toEqual(['mit Head', 'Tour', 'Open Air']);
    expect(averageRating(shows)).toBe(7.5);
    expect(averageRating([])).toBeNull();
    expect(bandShows('', NOW)).toEqual([]);
  });

  it('counts bands picked in the schedule', () => {
    const schedule = [{ id: 'x', band: 'Picked' }, { id: 'y', band: 'Missed' }];
    state.allEvents = [fest({ schedule, schedule_picks: ['x'] })];
    expect([bandShows('Picked', NOW).length, bandShows('Missed', NOW).length]).toEqual([1, 0]);
  });
});

describe('Bandkarte', () => {
  it('shows shows and songs, asks only for own shows and escapes', async () => {
    const calls = serve(heard());
    openBandCard('Band');
    expect(body().textContent).toContain('Setlists werden gesucht');
    await flush();
    expect(calls).toEqual([['/api/heard-songs', 'POST', { artist: 'Band', shows: [{ event: 't', concert: 'c2025-03-01' }, { event: 'f', concert: '' }] }]]);
    expect([...body().querySelectorAll('.band-songs b')].map(b => b.textContent)).toEqual(['2×', '1×']);
    expect(body().querySelector('img')).toBeNull();
    expect(body().textContent).toContain('2 verschiedene Songs aus 1 Setlist, 1 davon mehrmals');
    expect(body().textContent).toContain('Zu 1 Abend gibt es noch keine Setlist.');
    expect(body().querySelectorAll('.band-shows a')).toHaveLength(1);
  });

  it('works without a key and without shows', () => {
    const calls = serve(heard());
    state.features = {};
    openBandCard('Band');
    expect(body().querySelectorAll('.band-shows li')).toHaveLength(2);
    expect(body().textContent).not.toContain('Live gehört');
    state.features = { setlists: true };
    openBandCard('Nobody');
    expect(body().textContent).toContain('Noch kein Abend');
    expect(calls).toEqual([]);
  });

  it('offers a retry after a failure and for missing shows', async () => {
    serve([{ error: 'Limit' }, 503], heard({ error: 'Limit', shows: [{ songs: 2, url: '' }, null] }), heard());
    openBandCard('Band');
    await flush();
    expect(body().querySelector('[role="alert"]').textContent).toContain('Limit');
    click('[data-band-action="retry"]');
    await flush();
    expect(body().textContent).toContain('1 Abend fehlt noch');
    click('[data-band-action="retry"]');
    await flush();
    expect(body().querySelector('[data-band-action="retry"]')).toBeNull();
  });

  it('lets you choose between bands of the same name', async () => {
    const calls = serve(heard({ status: 'ambiguous', shows: [null, null], songs: [], choices: [{ mbid: 'm1', name: 'Band' }, { mbid: 'm2', name: 'Band' }] }), [{ ok: true }], heard());
    openBandCard('Band');
    await flush();
    click('[data-mbid="m2"]');
    await flush();
    expect(calls[1]).toEqual(['/api/artists/a1/setlistfm', 'PUT', { mbid: 'm2' }]);
    expect(body().querySelectorAll('.band-songs li')).toHaveLength(2);
  });

  it('shows the first songs, then all', async () => {
    serve(heard({ songs: Array.from({ length: 12 }, (_, i) => ({ name: `S${i}`, cover: null, count: 1 })) }));
    openBandCard('Band');
    await flush();
    expect(body().querySelectorAll('.band-songs li')).toHaveLength(10);
    click('[data-band-action="all"]');
    expect(body().querySelectorAll('.band-songs li')).toHaveLength(12);
  });

  it('opens the event and counts again only when the shows change', async () => {
    const calls = serve(heard());
    window.openDetail = vi.fn();
    openBandCard('Band');
    await flush();
    window.dispatchEvent(new CustomEvent('ratingchange', { detail: {} }));
    expect(calls).toHaveLength(1);
    state.allEvents = state.allEvents.slice(0, 1);
    window.dispatchEvent(new CustomEvent('datachange'));
    expect(calls).toHaveLength(2);
    click('[data-event-id="t"]');
    expect(window.openDetail).toHaveBeenCalledWith('t');
    expect(document.getElementById('band-modal').classList.contains('open')).toBe(false);
  });
});
