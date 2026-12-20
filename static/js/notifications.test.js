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

  it('reloads events only for news and stays quiet in local mode', async () => {
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async url => { urls.push(url); return json(url === '/api/events' ? [{ id: 'e' }] : [{ id: 'n' }]); }));
    await pollNotifications();
    expect(urls).toEqual(['/api/notifications', '/api/events']);
    await pollNotifications();
    expect(urls).toHaveLength(3);
    state.authEnabled = false;
    await pollNotifications();
    expect(urls).toHaveLength(3);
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
    expect(eventPayload({ id: 'e', rev: 3, note: 'n', members: [], requests: [], attendees: [], concerts: [{ id: 'c', tags: [], attendees: [] }] }))
      .toEqual({ id: 'e', rev: 3, note: 'n', concerts: [{ id: 'c', tags: [] }] });
  });
});
