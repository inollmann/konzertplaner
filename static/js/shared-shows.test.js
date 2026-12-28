import { state } from './state.js';
import { sharedWith, sharedSummary } from './shared-shows.js';
import { renderFriends, setFriendsWhen, setFriendsWho } from './friends.js';

const TODAY = '2026-06-15';
const json = body => new Response(JSON.stringify(body));
const anna = { id: 'a', name: 'Anna', avatar: null };
const bo = { id: 'b', name: 'Bo', avatar: null };

const fest = (id, date, tags = [], extra = {}) => ({ id, event_type: 'festival', name: id, date, end_date: null, city: 'Ort', venue: 'Platz', tags, bands_to_watch: ['Band'], ...extra });
const show = (event_id, friends, concert_id = '') => ({ event_id, concert_id, friends: Object.entries(friends).map(([id, status]) => ({ id, status })) });
const ids = list => list.map(m => m.ev.id);

beforeEach(() => { state.ratings = {}; state.allEvents = []; });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('sharedWith', () => {
  it('sorts by what both have marked', () => {
    state.allEvents = [
      fest('alt', '2025-06-01', ['tickets']), fest('neu', '2026-06-01', ['tickets']),
      fest('später', '2026-09-01', ['tickets']), fest('bald', '2026-07-01', ['tickets']),
      fest('nur-ich', '2026-08-01', ['tickets']), fest('nur-anna', '2026-08-02', ['watchlist']), fest('ohne', '2026-08-03'),
    ];
    const all = state.allEvents.map(e => show(e.id, { a: e.id === 'nur-ich' ? 'watchlist' : 'tickets' }));
    const t = sharedWith(all, 'a', TODAY);
    expect(ids(t.past)).toEqual(['neu', 'alt']);
    expect(ids(t.sure)).toEqual(['bald', 'später']);
    expect(ids(t.maybe)).toEqual(['nur-ich', 'nur-anna']); // „ohne“ habe ich nicht markiert
    expect(sharedWith(all, 'b', TODAY)).toEqual({ past: [], sure: [], maybe: [] });
  });

  it('counts a past show only if both were there', () => {
    state.allEvents = [fest('gemerkt', '2026-01-01', ['watchlist']), fest('bewertet', '2026-01-02'), fest('freund-gemerkt', '2026-01-03', ['tickets'])];
    state.ratings = { bewertet: { Band: 8 } };
    const t = sharedWith([show('gemerkt', { a: 'tickets' }), show('bewertet', { a: 'tickets' }), show('freund-gemerkt', { a: 'watchlist' })], 'a', TODAY);
    expect(ids(t.past)).toEqual(['bewertet']);
  });

  it('picks the concert of a tour, a running festival is not over, cancelled ones are left out', () => {
    const c = (id, date, extra = {}) => ({ id, date, city: 'X', venue: 'Y', tags: ['tickets'], ...extra });
    state.allEvents = [
      { id: 't', event_type: 'tour', artist: ['Band'], support: [], concerts: [c('1', '2026-01-01'), c('2', '2026-07-01'), c('3', '2026-07-02', { change: { cancelled: true } })] },
      fest('läuft', '2026-06-14', ['tickets'], { end_date: '2026-06-16' }),
    ];
    const t = sharedWith([show('t', { a: 'tickets' }, '1'), show('t', { a: 'tickets', b: 'tickets' }, '2'), show('t', { a: 'tickets' }, '3'),
      show('läuft', { a: 'tickets' }), show('weg', { a: 'tickets' }), show('t', { a: 'tickets' }, 'weg')], 'a', TODAY);
    expect(t.past.map(m => m.c.id)).toEqual(['1']);
    expect(t.sure.map(m => m.c.id)).toEqual(['läuft', '2']);
    expect(t.sure[1].others).toEqual(['b']);
    expect(sharedSummary(t)).toBe('1 zusammen erlebt · 2 stehen an');
  });
});

describe('view', () => {
  const evil = '<img src=x onerror=1>';

  async function open(friends, shared) {
    vi.useFakeTimers({ now: new Date(`${TODAY}T12:00:00`), toFake: ['Date'] });
    vi.stubGlobal('fetch', vi.fn(async url => json(url === '/api/friends' ? { friends } : url === '/api/friends/shared' ? shared : [])));
    state.user = { id: 'me', name: 'Me' }; state.authEnabled = true; state.currentTab = 'friends';
    document.body.innerHTML = '<aside id="friends-people"></aside><section id="friends-feed"></section>';
    window.openDetail = vi.fn();
    setFriendsWho('');
    await renderFriends();
    setFriendsWhen('shared');
    return document.getElementById('friends-feed');
  }

  it('lists the friends first, then the shows with the chosen one', async () => {
    state.allEvents = [fest(evil, '2026-07-01', ['tickets']), fest('Damals', '2025-07-01', ['tickets'])];
    const feed = await open([anna, bo], [show(evil, { a: 'tickets', b: 'tickets' }), show('Damals', { a: 'tickets' })]);
    const cards = [...feed.querySelectorAll('[data-shared-with]')].map(x => x.textContent.replace(/\s+/g, ' '));
    expect(cards[0]).toMatch(/Anna.*1 zusammen erlebt · 1 steht an.*Als Nächstes: <img/);
    expect(cards[1]).toContain('1 steht an');
    expect(document.querySelectorAll('img[src="x"]')).toHaveLength(0);

    feed.querySelector('[data-shared-with="a"]').click();
    expect([...feed.querySelectorAll('.list-month-header span')].map(x => x.textContent)).toEqual(['Steht an', 'Zusammen erlebt 2025']);
    expect(feed.textContent).toContain('Auch dabei: Bo');
    feed.querySelector('[data-shared-event="Damals"]').click();
    expect(window.openDetail).toHaveBeenCalledWith('Damals');
  });

  it('shows the only friend directly and explains an empty list', async () => {
    const feed = await open([anna], []);
    expect(feed.textContent).toContain('Noch nichts Gemeinsames');
    expect(document.querySelector('.friend-shared-link')).toBeNull();
  });

  it('opens from the people list', async () => {
    state.allEvents = [fest('Bald', '2026-07-01', ['watchlist'])];
    const feed = await open([anna, bo], [show('Bald', { b: 'tickets' })]);
    setFriendsWhen('upcoming');
    const link = document.querySelector('#friends-people [data-shared-with]');
    expect(link.textContent).toBe('1 vielleicht');
    link.click();
    expect(feed.textContent).toContain('Bo hat Tickets, du hast es auf der Merkliste');
  });
});
