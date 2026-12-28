import { state } from './state.js';
import { mergeDirection, duplicateHintHtml, mergeDuplicate } from './sharing.js';
import { buildDetailHTML } from './list.js';

const me = { id: 'me', name: 'Me', avatar: null };
const bo = { id: 'b', name: 'Bo', avatar: null };
const fest = (id, name, members, extra = {}) => ({ id, event_type: 'festival', name, date: '2027-06-25', members, ...extra });

beforeEach(() => {
  state.user = { id: 'me', username: 'me', name: 'Me', is_admin: false };
  state.allEvents = [];
  state.openDetailId = null;
  document.body.innerHTML = '';
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('mergeDirection', () => {
  it('merges into the event with more members', () => {
    const own = fest('own', 'Vainstream Rockfest 2027', [me]);
    const shared = fest('shared', 'Vainstream 2027', [me, bo]);
    const events = [own, shared];
    expect(mergeDirection(own, shared, events)).toEqual({ target: shared, source: own });
    expect(mergeDirection(shared, own, events)).toEqual({ target: shared, source: own });
  });
  it('on a tie into the older one', () => {
    const older = fest('older', 'A', [me]), newer = fest('newer', 'B', [me]);
    const events = [older, newer];
    expect(mergeDirection(newer, older, events)).toEqual({ target: older, source: newer });
    expect(mergeDirection(older, newer, events)).toEqual({ target: older, source: newer });
  });
});

describe('duplicateHintHtml', () => {
  it('is empty without duplicates', () => {
    expect(duplicateHintHtml(fest('a', 'A', [me]))).toBe('');
    expect(duplicateHintHtml(fest('a', 'A', [me], { duplicates: [{ id: 'gone', title: 'Weg' }] }))).toBe('');
  });
  it('names the duplicate, escaped', () => {
    const other = fest('o', '<b>X</b>', [me]);
    state.allEvents = [other];
    const html = duplicateHintHtml(fest('a', 'A', [me], { duplicates: [{ id: 'o', title: '<b>X</b>' }] }));
    expect(html).toContain('Dieses Event steht doppelt in deiner Liste: &lt;b&gt;X&lt;/b&gt;');
    expect(html).toContain('Zusammenlegen');
    expect(html).not.toContain('<b>X</b>');
  });
});

describe('Detailansicht', () => {
  it('shows the hint with a merge button', () => {
    const other = fest('o', 'Vainstream 2027', [me, bo]);
    const ev = fest('a', 'Vainstream Rockfest 2027', [me], { venue: 'Am Hawerkamp', city: 'Münster', duplicates: [{ id: 'o', title: 'Vainstream 2027' }] });
    state.allEvents = [ev, other];
    const html = buildDetailHTML(ev);
    expect(html).toContain('Dieses Event steht doppelt in deiner Liste: Vainstream 2027');
    expect(html).toContain(`mergeDuplicate(${JSON.stringify('a').replace(/"/g, '&quot;')},${JSON.stringify('o').replace(/"/g, '&quot;')})`);
    expect(buildDetailHTML({ ...ev, duplicates: [] })).not.toContain('doppelt');
  });
});

describe('mergeDuplicate', () => {
  it('asks first, then merges into the shared event and reloads', async () => {
    const own = fest('own', 'Vainstream Rockfest 2027', [me], { duplicates: [{ id: 'shared', title: 'Vainstream 2027' }] });
    const shared = fest('shared', 'Vainstream 2027', [me, bo], { duplicates: [{ id: 'own', title: 'Vainstream Rockfest 2027' }] });
    state.allEvents = [own, shared];
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      calls.push([String(url), opts.method || 'GET', opts.body]);
      if (String(url).startsWith('/api/events/') && opts.method === 'POST') return new Response(JSON.stringify(shared), { status: 200 });
      if (String(url) === '/api/events') return new Response(JSON.stringify([shared]), { status: 200 });
      return new Response(JSON.stringify(String(url).includes('kv') ? {} : []), { status: 200 });
    }));
    mergeDuplicate('own', 'shared');
    expect(document.getElementById('confirm-dialog-msg').textContent)
      .toBe('„Vainstream Rockfest 2027“ in das geteilte Event „Vainstream 2027“ zusammenlegen? Deine Tags, Bewertungen, Tickets und persönlichen Notizen ziehen um, der andere Eintrag verschwindet aus deiner Liste.');
    expect(calls).toEqual([]);
    document.getElementById('confirm-dialog-yes').click();
    await vi.waitFor(() => expect(calls.some(([u]) => u === '/api/events')).toBe(true));
    const merge = calls.find(([, m]) => m === 'POST');
    expect(merge[0]).toBe('/api/events/shared/merge');
    expect(JSON.parse(merge[2])).toEqual({ from: 'own' });
  });
});
