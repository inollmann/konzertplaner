import { state } from './state.js';
import { filterFeed, feedPeople, friendsFirst, feedDates, feedPlace, renderFriends, friendAction, friendEventHtml } from './friends.js';
import { notifTitle, renderNotifPanel } from './notifications.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const ME = { id: 'me', username: 'me', name: 'Me', is_admin: false };
const anna = { id: 'a', name: 'Anna', avatar: null };
const bo = { id: 'b', name: 'Bo', avatar: null };
const TODAY = '2026-06-15';

const fest = (id, date, friends, extra = {}) => ({ id, event_type: 'festival', name: id, date, end_date: null, friends, attendees: [], ...extra });
const tour = (id, dates, friends) => ({
  id, event_type: 'tour', artist: [id], tour_name: '', support: [], friends,
  concerts: dates.map((date, i) => ({ id: `${id}${i}`, date, city: `C${i}`, venue: `V${i}`, attendees: [] })),
});

beforeEach(() => {
  state.user = ME; state.authEnabled = true; state.serverNotifs = []; state.notifications = []; state.allEvents = [];
  state.currentTab = 'friends';
  document.body.innerHTML = `<button id="notif-btn"><span id="notif-badge"></span></button><div id="notif-panel"><div id="notif-list"></div></div>
    <aside id="friends-people"></aside><section id="friends-feed"></section>`;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('feed', () => {
  const feed = [
    fest('past', '2026-05-01', [anna]),
    tour('running', ['2026-06-01', '2026-07-01'], [anna, bo]),
    fest('soon', '2026-06-20', [bo]),
    fest('older', '2026-01-01', [bo]),
  ];

  it('splits upcoming and past by the last date and sorts them', () => {
    expect(filterFeed(feed, { when: 'upcoming', todayIso: TODAY }).map(e => e.id)).toEqual(['running', 'soon']);
    expect(filterFeed(feed, { when: 'past', todayIso: TODAY }).map(e => e.id)).toEqual(['past', 'older']);
  });

  it('filters by friend', () => {
    expect(filterFeed(feed, { when: 'upcoming', who: 'a', todayIso: TODAY }).map(e => e.id)).toEqual(['running']);
    expect(filterFeed(feed, { when: 'past', who: 'b', todayIso: TODAY }).map(e => e.id)).toEqual(['older']);
  });

  it('shows every friend, tagged ones first with their strongest status', () => {
    const ev = tour('t', ['2026-07-01', '2026-07-02'], [anna, bo]);
    ev.concerts[0].attendees = [{ ...bo, status: 'watchlist' }];
    ev.concerts[1].attendees = [{ ...bo, status: 'tickets' }];
    expect(feedPeople(ev).map(p => [p.id, p.status])).toEqual([['b', 'tickets'], ['a', undefined]]);
  });

  it('describes dates and places compactly', () => {
    expect(feedDates(fest('f', '2026-07-01', [], { end_date: '2026-07-03' }))).toMatch(/1\. Juli? – 3\. Juli?/);
    expect(feedPlace(fest('f', '2026-07-01', [], { venue: 'Ring', city: 'Nürburg' }))).toBe('Ring, Nürburg');
    expect(feedPlace(tour('t', ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05'], []))).toBe('C0, C1, C2 +2');
  });
});

describe('share list', () => {
  it('puts friends first and keeps the order otherwise', () => {
    const { friends, others } = friendsFirst([{ id: '1', friend: false }, { id: '2', friend: true }, { id: '3' }, { id: '4', friend: true }]);
    expect(friends.map(p => p.id)).toEqual(['2', '4']);
    expect(others.map(p => p.id)).toEqual(['1', '3']);
  });
});

describe('tab', () => {
  const evil = '<img src=x onerror=1>';
  const lists = {
    friends: [{ ...anna, since: '2026-01-01T10:00:00' }],
    incoming: [{ id: 'x', name: evil, avatar: null, requested_at: '2026-06-01T10:00:00' }],
    outgoing: [{ ...bo, requested_at: '2026-06-01T10:00:00' }],
    others: [{ id: 'o', name: 'Olli', avatar: null }],
  };

  function stubServer(feed) {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push([url, init?.method || 'GET']);
      if (url === '/api/friends') return json(lists);
      if (url === '/api/friends/feed') return json(feed);
      if (url === '/api/notifications') return json([]);
      return json({ ok: true });
    }));
    return calls;
  }

  it('renders people with actions and escapes foreign content', async () => {
    stubServer([fest('f', '2099-01-01', [anna], { name: evil, in_my_list: true })]);
    await renderFriends();
    const people = document.getElementById('friends-people');
    const feed = document.getElementById('friends-feed');
    expect(document.querySelectorAll('img[src="x"]')).toHaveLength(0);
    const actions = [...people.querySelectorAll('[data-friend-action]')].map(b => `${b.dataset.friendAction}:${b.dataset.user}`);
    expect(actions).toEqual(['accept:x', 'decline:x', 'withdraw:b', 'remove:a', 'request:o']);
    expect(feed.querySelectorAll('[data-friend-event]')).toHaveLength(1);
    expect(feed.textContent).toContain('In deiner Liste');
    expect(feed.textContent).toContain('Anna');
  });

  it('shows a hint without events', async () => {
    stubServer([]);
    await renderFriends();
    expect(document.getElementById('friends-feed').textContent).toContain('Keine anstehenden Events');
  });

  it('sends requests to the server and reloads', async () => {
    const calls = stubServer([]);
    await renderFriends();
    friendAction('request', 'o');
    await vi.waitFor(() => expect(calls.filter(([u]) => u === '/api/friends').length).toBe(2));
    expect(calls).toContainEqual(['/api/friends/requests', 'POST']);
  });

  it('read-only view names dates without support', () => {
    const ev = tour('t', ['2026-07-01', '2026-07-02'], [anna]);
    ev.support = ['Op']; ev.concerts[1].no_support = true;
    expect(friendEventHtml(ev).match(/ohne Support/g)).toHaveLength(1);
  });

  it('read-only view escapes and shows no own actions', () => {
    const ev = tour('t', ['2026-07-01'], [anna]);
    ev.artist = [evil]; ev.concerts[0].venue = evil; ev.concerts[0].attendees = [{ ...anna, status: 'tickets' }];
    const el = document.createElement('div');
    el.innerHTML = friendEventHtml(ev);
    expect(el.querySelectorAll('img[src="x"]')).toHaveLength(0);
    expect(el.textContent).toContain('Tickets gekauft: Anna');
    expect(el.querySelector('.tag-toggle, [onclick*="openNoteModal"]')).toBeNull();
  });
});

describe('notifications', () => {
  it('names friend requests and offers answers only while pending', () => {
    const base = { type: 'friend_request', read: false, actor: { id: 'a', name: 'Anna', avatar: null }, event: null, request: null, created_at: '2026-06-01T10:00:00' };
    expect(notifTitle(base)).toBe('Anna möchte mit dir befreundet sein');
    expect(notifTitle({ ...base, type: 'friend_accepted' })).toBe('Anna hat deine Freundschaftsanfrage angenommen');
    state.serverNotifs = [
      { ...base, id: 'n1', friend_status: 'pending' },
      { ...base, id: 'n2', friend_status: null },
      { ...base, id: 'n3', type: 'friend_accepted' },
    ];
    renderNotifPanel();
    const el = document.getElementById('notif-list');
    expect([...el.querySelectorAll('[data-friend-action]')].map(b => b.dataset.friendAction)).toEqual(['accept', 'decline']);
    expect(el.textContent).toContain('nicht mehr offen');
    expect(el.textContent).not.toContain('Das Event gibt es nicht mehr');
  });
});
