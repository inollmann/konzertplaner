import { state } from './state.js';
import { avatarHtml, avatarInitial, avatarStackHtml, concertPeople, eventPeople, peopleText, showsPeople, statusLabel } from './avatar.js';

const P = (id, status) => ({ id, name: id.toUpperCase(), avatar: null, ...(status ? { status } : {}) });
const dom = html => { const d = document.createElement('div'); d.innerHTML = html; return d; };

describe('avatarInitial', () => {
  it.each([
    ['anna', 'A'], ['  Örs', 'Ö'], ['o\u0308rs', 'Ö'], ['ßeta', 'ß'], ['👩‍👩‍👧 Familie', '👩‍👩‍👧'], ['🇩🇪', '🇩🇪'],
    ['\u202E\u200Banna', 'A'], ['李雷', '李'], ['', '?'], ['   ', '?'], [null, '?'], [undefined, '?'],
    ['e' + '\u0335'.repeat(40), 'E'], ['<img>', '<'],
  ])('%j → %s', (name, expected) => expect(avatarInitial(name)).toBe(expected));
});

describe('avatarHtml', () => {
  it('shows image over initial, ring class, mark and text', () => {
    const el = dom(avatarHtml({ id: 'a', name: 'Anna', avatar: 'x/y', status: 'tickets' })).firstElementChild;
    expect(el.classList.contains('is-tickets')).toBe(true);
    expect(el.getAttribute('aria-label')).toBe('Anna: Tickets gekauft');
    expect(el.querySelector('img').getAttribute('src')).toBe('/api/img/x%2Fy');
    expect(el.querySelector('.avatar-initial').textContent).toBe('A');
    expect(el.querySelector('.avatar-mark')).not.toBeNull();
  });

  it('keeps hostile names and status values inert', () => {
    const el = dom(avatarHtml({ id: 'a', name: '"><img src=x onerror=1>', avatar: '"><svg onload=1>', status: 'x" onclick="1' }));
    expect(el.children).toHaveLength(1);
    expect(el.querySelectorAll('[onerror],[onload],[onclick],svg')).toHaveLength(0);
    expect(el.firstElementChild.getAttribute('aria-label')).toBe('"><img src=x onerror=1>');
    expect(dom(avatarHtml(null)).textContent).toBe('?');
  });

  it('falls back to the initial when the image is missing', () => {
    const el = dom(avatarHtml({ id: 'a', name: 'Anna', avatar: 'weg' }));
    document.body.append(el);
    el.querySelector('img').dispatchEvent(new Event('error'));
    expect(el.querySelector('img')).toBeNull();
    el.remove();
  });
});

describe('people of an event', () => {
  const ev = {
    id: 'e', event_type: 'tour', members: [P('me'), P('b')],
    concerts: [
      { id: 'c1', attendees: [P('b', 'watchlist'), P('me', 'tickets')] },
      { id: 'c2', attendees: [P('b', 'tickets')] },
    ],
    requests: [
      { id: 'r1', concert_id: 'c1', from: P('me'), to: P('b') },
      { id: 'r2', concert_id: 'c2', from: P('me'), to: P('x') },
      { id: 'r3', concert_id: '', from: P('me'), to: P('y') },
    ],
  };

  it('merges attendees and open requests per concert', () => {
    const c1 = concertPeople(ev, ev.concerts[0]);
    expect(c1.map(a => [a.id, a.status, !!a.pending])).toEqual([['me', 'tickets', false], ['b', 'watchlist', true]]);
    expect(statusLabel(c1[1])).toBe('Merkliste, Tickets angefragt');
    expect(peopleText(c1)).toBe('Tickets gekauft: ME · Merkliste: B · Tickets angefragt: B');
    expect(concertPeople(ev, ev.concerts[1]).map(a => a.id)).toEqual(['b', 'x']);
    expect(ev.concerts[0].attendees[0].pending).toBeUndefined(); // Daten bleiben unverändert
  });

  it('uses the strongest status across concerts', () => {
    expect(eventPeople(ev).map(a => [a.id, a.status])).toEqual([['me', 'tickets'], ['b', 'tickets'], ['x', undefined]]);
  });

  it('handles festivals and missing fields', () => {
    expect(concertPeople({ event_type: 'festival', attendees: [P('b', 'tickets')], requests: ev.requests }).map(a => a.id)).toEqual(['b', 'y']);
    expect(eventPeople({ event_type: 'tour' })).toEqual([]);
    expect(avatarStackHtml([])).toBe('');
  });

  it('hides people in lists for events only I have, and in local mode', () => {
    state.user = { id: 'me', username: 'me', name: 'Me', is_admin: false }; state.authEnabled = true;
    expect(showsPeople({ members: [P('me')] })).toBe(false);
    expect(showsPeople(ev)).toBe(true);
    state.authEnabled = false;
    expect(showsPeople(ev)).toBe(false);
  });

  it('collapses from five people on', () => {
    const people = n => Array.from({ length: n }, (_, i) => P('p' + i, 'tickets'));
    expect(dom(avatarStackHtml(people(4))).querySelector('.avatar-more')).toBeNull();
    const more = dom(avatarStackHtml(people(7)));
    expect(more.querySelectorAll('.avatar')).toHaveLength(4);
    expect(more.querySelector('.avatar-more').textContent).toBe('+3');
    expect(more.querySelector('.avatar-more').getAttribute('aria-label')).toContain('P6: Tickets gekauft');
  });
});
