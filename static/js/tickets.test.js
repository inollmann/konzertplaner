import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { state } from './state.js';
import { ticketText, ticketHtml, lostTicketsHtml, overviewHtml } from './tickets.js';
import { clearOfflineTickets, isUpcoming, ownTickets, readOfflineTickets, syncOfflineTickets, TICKET_CACHE } from './ticket-offline.js';
import { backupTickets, readBackup, ticketTarget, CatalogueNames, portableEvent } from './backup.js';
import { forgetAccount } from './session.js';

const file = (id, kind = 'entry', mime = 'application/pdf') => ({ id, kind, mime, name: `${id}.x`, size: 3 });
const concert = (id, extra = {}) => ({ id, date: '2099-05-01', city: 'Köln', venue: 'Palladium', tags: ['tickets'], ticket: null, ...extra });
const tour = (...concerts) => ({ id: 'e', event_type: 'tour', artist: ['A', 'B'], concerts, lost_tickets: [] });

describe('ticketText', () => {
  it('names the paper ticket and its place', () => {
    expect(ticketText({ status: 'here', place: 'Schublade' }, false)).toBe('Papierticket ist da · Schublade');
    expect(ticketText({ status: 'waiting' }, false)).toBe('Papierticket kommt noch');
    expect(ticketText(null, false)).toBe('');
  });
});

describe('ticketHtml', () => {
  it('appears only with a ticket and escapes the place', () => {
    const ev = tour(concert('c', { tags: [] }));
    expect(ticketHtml(ev, ev.concerts[0])).toBe('');
    expect(ticketHtml(ev, concert('c'))).toContain('Ticket festhalten');
    const html = ticketHtml(ev, concert('c', { tags: [], ticket: { status: 'here', place: '<b>', files: [file('p'), file('q', 'photo', 'image/png')] } }));
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('href="/api/ticket-files/p"');
    expect(html).toContain('src="/api/ticket-files/q"');
  });
  it('still shows files of removed concerts', () => {
    expect(lostTicketsHtml(tour())).toBe('');
    expect(lostTicketsHtml({ lost_tickets: [{ files: [file('x', 'photo', 'image/png')] }] })).toContain('/api/ticket-files/x');
  });
});

describe('ownTickets', () => {
  it('lists tours and festivals by date, but no concert without a ticket', () => {
    const fest = { id: 'f', event_type: 'festival', name: 'Fest', date: '2020-01-01', tags: [], ticket: { status: 'here', place: '', files: [] } };
    const list = ownTickets([tour(concert('c'), concert('d', { tags: [] })), fest]);
    expect(list.map(t => [t.title, t.concertId])).toEqual([['Fest', ''], ['A + B', 'c']]);
    expect(list.map(isUpcoming)).toEqual([false, true]);
    const html = overviewHtml(list, true);
    expect(html).toContain('A + B');
    expect(html).not.toContain('Fest');
  });
});

describe('offline', () => {
  /** @type {Map<string, Map<string, Response>>} */
  let stores;
  const path = r => new URL(typeof r === 'string' ? r : r.url, 'http://x').pathname;
  const events = () => [
    tour(concert('c', { ticket: { status: 'digital', place: '', files: [file('p'), file('foto', 'photo', 'image/png')] } })),
    tour(concert('old', { date: '2020-01-01', ticket: { status: '', place: '', files: [file('alt')] } })),
  ];
  beforeEach(() => {
    stores = new Map();
    const cache = map => ({
      keys: async () => [...map.keys()].map(k => ({ url: 'http://x' + k })),
      put: async (k, r) => { map.set(path(k), r); },
      delete: async k => map.delete(path(k)),
    });
    vi.stubGlobal('caches', {
      open: async name => { if (!stores.has(name)) stores.set(name, new Map()); return cache(stores.get(name)); },
      delete: async name => stores.delete(name),
      match: async (k, { cacheName }) => stores.get(cacheName)?.get(path(k))?.clone(),
    });
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: null }) } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('PDF')));
    state.user = { id: 'me', username: 'me', name: 'Me', is_admin: false };
    localStorage.setItem('kp-user', 'me');
    state.allEvents = events();
  });
  afterEach(() => { clearOfflineTickets(); vi.unstubAllGlobals(); });

  it('keeps upcoming codes, but neither photos nor old tickets', async () => {
    await syncOfflineTickets();
    expect([...stores.get(TICKET_CACHE).keys()]).toEqual(['/offline/tickets', '/api/ticket-files/p']);
    const [ticket] = await readOfflineTickets();
    expect(overviewHtml([ticket], false)).toContain('/api/ticket-files/p');
    // Gelöschte verschwinden, vorhandene werden nicht erneut geladen.
    await syncOfflineTickets();
    expect(fetch).toHaveBeenCalledTimes(1);
    state.allEvents = [];
    await syncOfflineTickets();
    expect(stores.has(TICKET_CACHE)).toBe(false);
  });
  it('leaves nothing after logging out, even during a sync', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { forgetAccount(); return new Response('PDF'); }));
    await syncOfflineTickets();
    expect(stores.has(TICKET_CACHE)).toBe(false);
  });
  it('shows nothing of another account', async () => {
    await syncOfflineTickets();
    localStorage.setItem('kp-user', 'other');
    expect(await readOfflineTickets()).toBeNull();
  });
});

describe('backup', () => {
  const ticket = { status: 'here', place: 'Kiste', files: [file('p')] };
  it('contains the tickets apart from the events', () => {
    const ev = { ...tour(concert('c', { ticket }), concert('d')), lost_tickets: [{ files: [file('weg')] }] };
    const [saved, ...rest] = backupTickets(ev);
    expect(rest).toEqual([]);
    expect(saved).toMatchObject({ event: 'e', concert: 'c', status: 'here', place: 'Kiste' });
    expect(saved.files.map(f => f.id)).toEqual(['p', 'weg']);
    expect(JSON.stringify(portableEvent(ev))).not.toContain('Kiste');
  });
  it('is read from files with and without tickets', () => {
    expect(readBackup({ version: 4, events: [] }).tickets).toEqual([]);
    expect(readBackup({ version: 4, events: [], tickets: [null, {}, { event: 'e', files: 3 }] }).tickets)
      .toEqual([{ event: 'e', concert: '', status: '', place: '', files: [] }]);
  });
  it('finds the concert by id, else by date and place', () => {
    const names = new CatalogueNames(), source = tour(concert('c'));
    const same = concert('c'), equal = concert('neu', { venue: 'palladium' });
    expect(ticketTarget(source, tour(same), 'c', names)).toBe(same);
    expect(ticketTarget(source, tour(concert('x', { date: '2099-05-02' }), equal), 'c', names)).toBe(equal);
    expect(ticketTarget(source, tour(), 'c', names)).toBeNull();
    expect(ticketTarget(source, tour(same), '', names)).toBeNull();
  });
});
