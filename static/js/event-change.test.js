import { state } from './state.js';
import { applyEventChange, changeMarkerHtml, changeNoticeHtml, changeSteps, changeTexts, changeTitle } from './event-change.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const change = (extra = {}) => ({ cancelled: false, date: null, end_date: null, time: null, venue: null, city: null, link: null, ...extra });
const dom = html => { const d = document.createElement('div'); d.innerHTML = html; return d; };
const EVIL = '"><img src=x onerror=1>';

afterEach(() => vi.unstubAllGlobals());

describe('texts', () => {
  it('quotes Eventim for every kind of change', () => {
    const moved = change({ date: '2027-03-14', time: '20:00', venue: 'Arena', city: 'Köln' });
    expect(changeTexts(moved)).toEqual(['Laut Eventim verlegt: 14. März 2027, 20:00 Uhr', 'Neuer Ort laut Eventim: Arena, Köln']);
    expect(changeTexts(change({ date: '2027-06-04', end_date: '2027-06-06' }))).toEqual(['Laut Eventim verlegt: 4. Juni 2027 – 6. Juni 2027']);
    expect(changeTexts(change({ cancelled: true }))).toEqual(['Laut Eventim abgesagt']);
    expect([moved, change({ city: 'Köln' }), change({ cancelled: true })].map(changeTitle))
      .toEqual(['Laut Eventim verlegt', 'Neuer Ort laut Eventim', 'Laut Eventim abgesagt']);
  });

  it('names another time together with the new place', () => {
    const c = change({ venue: 'Arena', time: '19:00' });
    expect(changeTexts(c, { time: '20:00' })).toEqual(['Neuer Ort laut Eventim: Arena, 19:00 Uhr']);
    expect(changeTexts(c, { time: '19:00' })).toEqual(['Neuer Ort laut Eventim: Arena']);
  });

  it('says nothing without a change', () => {
    for (const none of [null, undefined, change()]) {
      expect([changeTitle(none), changeTexts(none), changeMarkerHtml(none), changeNoticeHtml({ id: 'e', change: none })]).toEqual(['', [], '', '']);
    }
  });

  it('separates old and new from what stays the same', () => {
    const old = { old_date: '2027-01-01', old_venue: 'Astra', old_city: 'Berlin' };
    expect(changeSteps({ ...change({ date: '2027-02-02', time: '20:00' }), ...old }))
      .toEqual({ same: 'Astra, Berlin', steps: [{ from: '1. Januar 2027', to: '2. Februar 2027, 20:00 Uhr' }] });
    expect(changeSteps({ ...change({ venue: 'Arena', city: 'Berlin' }), ...old }))
      .toEqual({ same: '1. Januar 2027', steps: [{ from: 'Astra, Berlin', to: 'Arena, Berlin' }] });
    expect(changeSteps({ ...change({ cancelled: true }), ...old })).toEqual({ same: '1. Januar 2027 · Astra, Berlin', steps: [] });
    expect(changeSteps(null)).toEqual({ same: '', steps: [] });
  });
});

describe('notice', () => {
  it('offers link and button, for a cancellation only the link', () => {
    const el = dom(changeNoticeHtml({ id: 'e' }, { id: 'c', change: change({ date: '2020-01-01', link: 'https://www.eventim.de/x' }) }));
    expect(el.querySelector('a').getAttribute('href')).toBe('https://www.eventim.de/x');
    expect([el.querySelector('a').target, el.querySelector('a').rel]).toEqual(['_blank', 'noopener']);
    expect(el.querySelector('button').getAttribute('onclick')).toBe('applyEventChange("e","c",this)');
    const off = dom(changeNoticeHtml({ id: 'e', change: change({ cancelled: true, link: 'https://www.eventim.de/x' }) }));
    expect(off.querySelector('a')).not.toBeNull();
    expect(off.querySelector('button')).toBeNull();
  });

  it('keeps hostile values inert', () => {
    const el = dom(changeNoticeHtml({ id: EVIL }, { id: EVIL, change: change({ date: EVIL, time: EVIL, venue: EVIL, city: EVIL, link: 'javascript:alert(1)' }) }));
    expect(el.children).toHaveLength(1);
    expect(el.querySelectorAll('img, a, [onerror]')).toHaveLength(0);
    expect(el.textContent).toContain(EVIL);
  });
});

describe('applyEventChange', () => {
  const old = { id: 'e/1', event_type: 'tour', concerts: [{ id: 'c', date: '2027-01-01' }] };
  const fresh = { ...old, concerts: [{ id: 'c', date: '2027-02-02', change: null }] };
  const posts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST');
  let changed;
  const onChange = () => { changed++; };
  beforeEach(() => { state.allEvents = [old]; changed = 0; window.addEventListener('datachange', onChange); });
  afterEach(() => window.removeEventListener('datachange', onChange));

  it('sends one request for a double click and shows the answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => json(url.endsWith('/change') ? fresh : [])));
    const button = document.createElement('button');
    const first = applyEventChange('e/1', 'c', button);
    expect(button.disabled).toBe(true);
    await Promise.all([first, applyEventChange('e/1', 'c', button)]);
    expect(posts().map(([url, init]) => [url, JSON.parse(/** @type {string} */ (init.body))])).toEqual([['/api/events/e%2F1/change', { concert_id: 'c' }]]);
    expect(state.allEvents).toEqual([fresh]);
    expect(changed).toBeGreaterThan(0);
    expect(button.disabled).toBe(false);
  });

  it('sends null for a festival', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => json(url.endsWith('/change') ? fresh : [])));
    await applyEventChange('e/1', '');
    expect(JSON.parse(/** @type {string} */ (posts()[0][1].body))).toEqual({ concert_id: null });
  });

  it('explains an error, loads the current state and allows another try', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => (url.endsWith('/change') ? json({ error: 'x' }, 409) : json([fresh]))));
    const button = document.createElement('button');
    await applyEventChange('e/1', 'c', button);
    expect(document.getElementById('alert-dialog-msg').textContent).toContain('inzwischen geändert');
    expect(state.allEvents).toEqual([fresh]);
    expect(changed).toBe(1);
    expect(button.disabled).toBe(false);
    await applyEventChange('e/1', 'c', button);
    expect(posts()).toHaveLength(2);
  });
});
