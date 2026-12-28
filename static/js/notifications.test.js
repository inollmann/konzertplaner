import { state } from './state.js';
import { cancelPendingKv, saveKv, saveRating, restorePendingKv, withServerRatings, reloadEvents, replaceEvent, eventPayload } from './api.js';
import { loadNotifications, pollNotifications } from './notif-sync.js';
import { mergeNotifs, notifTitle, renderNotifPanel, updateNotifBadge } from './notifications.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const ME = { id: 'me', username: 'me', name: 'Me', is_admin: false };

beforeEach(() => {
  state.user = ME; state.authEnabled = true; state.notifications = []; state.serverNotifs = []; state.allEvents = [];
  document.body.innerHTML = '<button id="notif-btn"><span id="notif-badge"></span></button><div id="notif-panel"><div id="notif-list"></div></div>';
});
afterEach(() => { cancelPendingKv(); vi.unstubAllGlobals(); });

describe('merged list', () => {
  it('sorts both sources by time', () => {
    const t = Date.parse('2026-12-20T10:00:00Z');
    const rows = mergeNotifs(
      [{ id: 's1', created_at: '2026-12-20T10:00:05' }, { id: 's2', created_at: '2026-12-20T09:00:00+00:00' }],
      [{ id: `a-1-${t - 99999999}` }, { id: `a-2-${t}` }, { id: 'alt' }]);
    expect(rows.map(r => r.n.id)).toEqual(['s1', `a-2-${t}`, 's2', `a-1-${t - 99999999}`, 'alt']);
  });

  it('escapes foreign content and offers answers only for open requests', () => {
    const evil = '<img src=x onerror=1>';
    const base = { type: 'ticket_request', read: false, actor: { id: 'a', name: evil, avatar: null },
      event: { id: 'e', title: evil, date: '2027-01-01', venue: evil, city: evil, visible: false }, duplicates: [] };
    state.serverNotifs = [
      { ...base, id: 'n1', request: { id: 'r1', status: 'pending', message: evil } },
      { ...base, id: 'n2', request: { id: 'r2', status: 'accepted', message: '' } },
      { ...base, id: 'n3', request: null, event: null, actor: null },
    ];
    renderNotifPanel(); updateNotifBadge();
    const el = document.getElementById('notif-list');
    expect(el.querySelectorAll('img')).toHaveLength(0);
    expect(el.querySelectorAll('[data-request-action="accept"]')).toHaveLength(1);
    expect(el.textContent).toContain('Angenommen');
    expect(el.textContent).toContain('nicht mehr offen');
    expect(document.getElementById('notif-badge').textContent).toBe('3');
    expect(notifTitle({ type: 'share', actor: null })).toContain('gelöschtes Konto');
  });
});

describe('reminders of own concerts', () => {
  const n = { id: 'n', type: 'concert_tomorrow', read: false, actor: null, request: null, duplicates: [], created_at: '2026-12-31T10:00:00Z',
    event: { id: 'e', title: 'Tool', date: '2027-01-01', venue: 'Arena', city: 'Köln', visible: true } };

  it('names the day relative to today', () => {
    expect(['2026-12-31', '2027-01-01', '2027-01-02'].map(day => notifTitle(n, day)))
      .toEqual(['Morgen geht’s los', 'Heute geht’s los', 'Erinnerung an dein Konzert']);
    expect(notifTitle({ ...n, event: null })).toBe('Erinnerung an dein Konzert');
  });

  it('shows an icon instead of a person', () => {
    state.serverNotifs = [n, { ...n, id: 'r', type: 'rate_concert' }];
    renderNotifPanel();
    const el = document.getElementById('notif-list');
    expect(el.querySelectorAll('.notif-icon')).toHaveLength(2);
    expect(el.textContent).toContain('Arena, Köln');
    expect(el.textContent).toContain('Jetzt bewerten');
  });
});

describe('changes reported by Eventim', () => {
  const change = { cancelled: false, date: null, time: null, venue: null, city: null, old_date: '2027-01-01', old_venue: 'Astra', old_city: 'Berlin' };
  const n = extra => ({ id: 'n', type: 'event_change', read: false, actor: null, request: null, duplicates: [], created_at: '2026-12-20T10:00:00Z',
    event: { id: 'e', title: 'Tool', date: '2027-01-01', venue: 'Astra', city: 'Berlin', visible: true }, change: { ...change, ...extra } });
  const show = notif => {
    state.serverNotifs = [notif]; renderNotifPanel();
    return document.getElementById('notif-list');
  };

  it('names the most important change', () => {
    expect([{ cancelled: true }, { date: '2027-02-02', venue: 'Arena' }, { venue: 'Arena' }].map(c => notifTitle(n(c))))
      .toEqual(['Laut Eventim abgesagt', 'Laut Eventim verlegt', 'Neuer Ort laut Eventim']);
  });

  it('shows old and new', () => {
    const el = show(n({ date: '2027-02-02', time: '20:00', venue: 'Arena', city: 'Berlin' }));
    const text = el.textContent.replace(/\s+/g, ' ');
    ['Tool', 'bisher 1. Januar 2027 neu 2. Februar 2027, 20:00 Uhr', 'bisher Astra, Berlin neu Arena, Berlin'].forEach(t => expect(text).toContain(t));
    expect(el.querySelectorAll('.notif-icon')).toHaveLength(1);
    expect(show(n({ cancelled: true })).textContent).toContain('1. Januar 2027 · Astra, Berlin');
    expect(show({ ...n({ cancelled: true }), event: null }).textContent).toContain('nicht mehr');
  });

  it('escapes what comes from Eventim', () => {
    const evil = '<img src=x onerror=1>';
    const el = show({ ...n({ date: evil, time: evil, venue: evil, city: evil, old_date: evil, old_venue: evil, old_city: evil }), event: { id: 'e', title: evil, visible: true } });
    expect(el.querySelectorAll('img')).toHaveLength(0);
    expect(el.textContent).toContain(evil);
  });
});

describe('new dates of followed artists', () => {
  const date = i => ({ productId: String(i), name: 'Tour', date: `2027-01-${String(i).padStart(2, '0')}`, time: '20:00', venue: `Halle ${i}`, city: 'Köln', link: null });
  const notif = (count, extra = {}) => ({ id: 'n', type: 'new_dates', read: false, actor: null, event: null, request: null, duplicates: [],
    created_at: '2026-12-20T10:00:00+00:00', artist: { id: 'a', name: 'Tool' }, dates: Array.from({ length: count }, (_, i) => date(i + 1)), total: count, ...extra });
  const list = () => document.getElementById('notif-list');
  const buttons = () => /** @type {HTMLElement[]} */ ([...list().querySelectorAll('[data-date-index]')]);
  const show = (...notifs) => { state.serverNotifs = notifs; renderNotifPanel(); };
  let sent;
  beforeEach(() => {
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => { sent.push([url, JSON.parse(init.body)]); return json({}); }));
    document.body.insertAdjacentHTML('beforeend', '<div id="notif-event-modal"><div id="notif-event-title"></div><div id="notif-event-body"></div></div>');
  });

  it('opens the import of a single date and marks it as read', () => {
    show(notif(1));
    document.getElementById('notif-panel').classList.add('open');
    expect(list().textContent).toContain('Halle 1, Köln');
    /** @type {HTMLElement} */ (list().querySelector('.notif-open')).click();
    expect(document.getElementById('notif-event-title').textContent).toBe('Tool – Event speichern');
    expect(document.getElementById('notif-event-body').textContent).toContain('Halle 1');
    expect(document.getElementById('notif-panel').classList.contains('open')).toBe(false);
    expect(sent).toEqual([['/api/notifications/read', { ids: ['n'] }]]);
    expect(state.serverNotifs[0].read).toBe(true);
  });

  it('lists several dates, each with its own import', () => {
    show(notif(3));
    expect(buttons()).toHaveLength(3);
    expect(list().textContent).not.toContain('weitere');
    buttons()[2].click();
    expect(document.getElementById('notif-event-body').textContent).toContain('Halle 3');
  });

  it('shortens long lists until asked for the rest', () => {
    show(notif(20, { id: 'lang', total: 45 }));
    expect(buttons()).toHaveLength(5);
    const more = /** @type {HTMLElement} */ (list().querySelector('[data-all-dates]'));
    expect(more.textContent.trim()).toBe('und 40 weitere');
    more.click();
    expect(buttons()).toHaveLength(20);
    expect(list().textContent).toContain('und 25 weitere');
    expect(list().querySelector('[data-all-dates]')).toBeNull();
    expect(document.getElementById('notif-event-title').textContent).toBe('');
  });

  it('escapes what comes from Eventim', () => {
    const evil = '<img src=x onerror=1>';
    const bad = { ...date(1), date: evil, venue: evil, city: evil, name: evil, time: evil, link: 'javascript:alert(1)' };
    show(notif(0, { id: evil, artist: { id: 'a', name: evil }, dates: [bad, bad] }), notif(0, { artist: { id: null, name: evil }, dates: [bad] }));
    expect(list().querySelectorAll('img')).toHaveLength(0);
    buttons()[2].click();
    expect(document.querySelectorAll('#notif-event-modal img')).toHaveLength(0);
    expect(document.querySelector('#notif-event-modal a[href^="javascript"]')).toBeNull();
  });

  it('still shows the older ones found by the browser', () => {
    state.notifications = [{ id: 'a-1-1766224800000', artistName: 'Alt', date: '2027-01-01', venue: 'Astra', city: 'Berlin', read: false, concertData: { ...date(1), venue: 'Astra' } }];
    show(notif(1));
    updateNotifBadge();
    expect(document.getElementById('notif-badge').textContent).toBe('2');
    expect(list().textContent).toContain('Astra, Berlin');
    /** @type {HTMLElement} */ (list().querySelector('[data-source="fav"] .notif-open')).click();
    expect(state.notifications[0].read).toBe(true);
    expect(document.getElementById('notif-event-title').textContent).toBe('Alt – Event speichern');
  });
});

describe('opening a shared event', () => {
  const share = { id: 'n', type: 'share', read: true, actor: null, duplicates: [], request: null, event: { id: 'e', title: 'Neu', visible: true } };
  const setup = events => {
    document.body.insertAdjacentHTML('beforeend', '<div id="detail-bd"><div id="detail-panel"></div></div>');
    vi.stubGlobal('fetch', vi.fn(async () => json(events)));
    renderNotifPanel();
    document.querySelector('.notif-open').click();
  };

  it('loads fresh data first', async () => {
    state.serverNotifs = [share];
    setup([{ id: 'e', event_type: 'festival', name: 'Frisch geladen', date: '2027-01-01' }]);
    await vi.waitFor(() => expect(document.getElementById('detail-bd').classList.contains('open')).toBe(true));
    expect(document.getElementById('detail-panel').textContent).toContain('Frisch geladen');
  });

  it('explains when the event is gone', async () => {
    state.serverNotifs = [share];
    setup([]);
    await vi.waitFor(() => expect(document.getElementById('alert-dialog-msg').textContent).toContain('nicht in deiner Liste'));
  });

  it('shows all details of an open request in the row itself', () => {
    state.serverNotifs = [{ ...share, type: 'ticket_request', actor: { id: 'a', name: 'Anna', avatar: null },
      request: { id: 'r', status: 'pending', message: 'Block C' },
      event: { id: 'e', title: 'Titel', date: '2027-01-01', end_date: '2027-01-03', venue: 'Astra', city: 'Berlin', visible: false } }];
    setup([]);
    const text = document.getElementById('notif-list').textContent;
    ['Anna', 'Titel', '1. Januar 2027', '3. Januar 2027', 'Astra', 'Berlin', 'Block C'].forEach(t => expect(text).toContain(t));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('polling', () => {
  it('never overlaps and repeats once when asked meanwhile', async () => {
    const resolvers = [];
    const mock = vi.fn(() => new Promise(r => { resolvers.push(() => r(json([{ id: 'n' + resolvers.length }]))); }));
    vi.stubGlobal('fetch', mock);
    const p = loadNotifications(); loadNotifications(); loadNotifications(); pollNotifications();
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers[0]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]();
    expect(await p).toBe(true);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('reloads events only for news, in local mode never', async () => {
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async url => { urls.push(url); return json(url === '/api/events' ? [{ id: 'e' }] : [{ id: 'n' }]); }));
    await pollNotifications();
    expect(urls).toEqual(['/api/notifications', '/api/events']);
    await pollNotifications();
    expect(urls).toHaveLength(3);
    state.authEnabled = false; state.serverNotifs = [];
    await pollNotifications();
    expect(urls.slice(3)).toEqual(['/api/notifications']);
    expect(state.serverNotifs).toHaveLength(1);
    state.user = null;
    await pollNotifications();
    expect(urls).toHaveLength(4);
  });
});

describe('polling in local mode', () => {
  it('reloads the events once for a new change by Eventim, also when the open panel fetched it', async () => {
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async url => { urls.push(url); return json(url === '/api/events' ? [{ id: 'e' }] : [{ id: 'n', type: 'event_change' }]); }));
    state.authEnabled = false;
    await loadNotifications();
    await pollNotifications();
    await pollNotifications();
    expect(urls).toEqual(['/api/notifications', '/api/notifications', '/api/events', '/api/notifications']);
    expect(state.allEvents).toEqual([{ id: 'e' }]);
  });
});

describe('server side rating changes', () => {
  function server() {
    const log = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      log.push(`${init?.method || 'GET'} ${url}`);
      if (url === '/api/auth/status') return json({ user: ME });
      if (url === '/api/kv/ratings' && !init) return json({ ziel: { Band: 8 } });
      return json({});
    }));
    return log;
  }

  it('sends pending ratings first and adopts the server state afterwards', async () => {
    const log = server();
    state.ratings = { quelle: { Band: 8 } };
    saveKv('ratings', state.ratings);
    await withServerRatings(async () => { log.push('merge'); });
    expect(log).toEqual(['GET /api/auth/status', 'PUT /api/kv/ratings', 'merge', 'GET /api/kv/ratings']);
    expect(state.ratings).toEqual({ ziel: { Band: 8 } });
    expect(JSON.parse(localStorage.getItem('kp-ratings'))).toEqual({ ziel: { Band: 8 } });
    expect(cancelPendingKv()).toEqual({});
  });

  it('does not run the action when ratings cannot be saved', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => (url === '/api/auth/status' ? json({ user: ME }) : json({}, 500))));
    saveKv('ratings', { e: 1 });
    const action = vi.fn();
    await expect(withServerRatings(action)).rejects.toThrow('Bewertungen');
    expect(action).not.toHaveBeenCalled();
  });
});

describe('saving single ratings', () => {
  /** @type {Array<[string, any]>} */
  let sent;
  let status;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    status = 200;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (url === '/api/auth/status') return json({ user: ME });
      sent.push([init.method, JSON.parse(init.body)]);
      return json({}, status);
    }));
  });
  afterEach(() => { cancelPendingKv(); vi.useRealTimers(); });

  it('sends only the changes, collected in one request', async () => {
    state.ratings = { alt: { Band: 1 } };
    saveRating('e', 'A', 7); saveRating('e', 'B', 3); saveRating('e', 'A', null);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([['PATCH', { e: { A: null, B: 3 } }]]);
  });

  it('repeats failed changes without overwriting newer ones', async () => {
    status = 500;
    saveRating('e', 'A', 1); saveRating('e', 'B', 2);
    await vi.advanceTimersByTimeAsync(500);
    status = 200;
    saveRating('e', 'A', 9);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent[1]).toEqual(['PATCH', { e: { A: 9, B: 2 } }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
  });

  it('retries on its own', async () => {
    status = 500;
    saveRating('e', 'A', 1);
    await vi.advanceTimersByTimeAsync(500);
    status = 200;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sent.map(([, body]) => body)).toEqual([{ e: { A: 1 } }, { e: { A: 1 } }]);
  });

  it('stays a partial change after a failed logout', async () => {
    saveRating('e', 'A', 1);
    restorePendingKv(cancelPendingKv());
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([['PATCH', { e: { A: 1 } }]]);
  });

  it('adds a change to a pending full replacement (backup)', async () => {
    saveKv('ratings', { x: { A: 1 } });
    saveRating('x', 'B', 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([['PUT', { x: { A: 1, B: 2 } }]]);
  });
});

describe('events', () => {
  it('repeats a reload that was overtaken by an own change', async () => {
    let release;
    const answers = [new Promise(r => { release = () => r(json([{ id: 'e', v: 1 }])); }), Promise.resolve(json([{ id: 'e', v: 2 }]))];
    vi.stubGlobal('fetch', vi.fn(() => answers.shift()));
    const p = reloadEvents();
    replaceEvent({ id: 'e', v: 2 });
    release();
    await p;
    expect(state.allEvents).toEqual([{ id: 'e', v: 2 }]);
  });

  it('sends only editable fields', () => {
    expect(eventPayload({ id: 'e', rev: 3, note: 'n', members: [], requests: [], attendees: [], change: null, concerts: [{ id: 'c', tags: [], attendees: [], change: { cancelled: true } }] }))
      .toEqual({ id: 'e', rev: 3, note: 'n', concerts: [{ id: 'c', tags: [] }] });
  });
});

describe('opening the target of a push message', () => {
  const open = async n => {
    vi.stubGlobal('fetch', vi.fn(async url => json(url === '/api/notifications' && n ? [n] : [])));
    const { openNotification } = await import('./notifications.js');
    await openNotification('n');
    return document.getElementById('notif-panel').classList.contains('open');
  };
  const base = { id: 'n', read: false, actor: { id: 'a', name: 'Anna', avatar: null }, event: null, request: null, duplicates: [], created_at: '2026-12-20T10:00:00Z' };
  const date = { productId: '1', date: '2027-01-01', venue: 'Arena', city: 'Köln' };

  it.each([
    ['an open request', { ...base, type: 'ticket_request', request: { id: 'r', status: 'pending', message: '' } }],
    ['several dates', { ...base, type: 'new_dates', artist: { name: 'Tool' }, dates: [date, date], total: 2 }],
    ['an unknown one', null],
  ])('shows the list for %s', async (_, n) => { expect(await open(n)).toBe(true); });

  it('opens the event of a reminder', async () => {
    const event = { id: 'e', title: 'Tool', date: '2027-01-01', venue: 'Arena', city: 'Köln', visible: true };
    expect(await open({ ...base, actor: null, type: 'rate_concert', event })).toBe(false);
    expect(state.serverNotifs[0].read).toBe(true);
  });

  it('opens the event of a change by Eventim', async () => {
    const event = { id: 'e', title: 'Tool', date: '2027-01-01', venue: 'Arena', city: 'Köln', visible: true };
    expect(await open({ ...base, actor: null, type: 'event_change', event, change: { cancelled: true } })).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/api/events', expect.anything());
    expect(state.serverNotifs[0].read).toBe(true);
  });

  it('opens a single date directly', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="notif-event-modal"><div id="notif-event-title"></div><div id="notif-event-body"></div></div>');
    expect(await open({ ...base, type: 'new_dates', artist: { name: 'Tool' }, dates: [date], total: 1 })).toBe(false);
    expect(document.getElementById('notif-event-modal').classList.contains('open')).toBe(true);
    expect(state.serverNotifs[0].read).toBe(true);
  });
});
