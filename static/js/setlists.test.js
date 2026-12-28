import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { state } from './state.js';
import { openDetail, refreshDetail, closeDetail } from './list.js';
import { setlistClick } from './setlists.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const flush = () => new Promise(r => setTimeout(r));
const evil = '<img src=x onerror=1>';

const song = (name, extra = {}) => ({ name, share: null, count: null, encore: false, cover: null, ...extra });
const act = (extra = {}) => ({
  name: 'Polaris', artist_id: 'a1', slot: 'main_support', target_minutes: 45, source: 'recent', based_on: 10,
  shortened: true, estimated_minutes: 44, songs: [song('Lucid', { share: 0.8, count: 8 })], url: 'https://www.setlist.fm/x', choices: [], ...extra,
});
const tour = (id = 't1', extra = {}) => ({
  id, rev: '1', event_type: 'tour', artist: ['Head'], support: ['Polaris'], tour_name: 'Tour', tags: [],
  concerts: [{ id: 'c1', artist: 'Head', support_present: ['Polaris'], date: '2099-01-01', venue: 'V', city: 'C', tags: [] },
    { id: 'c2', artist: 'Head', support_present: [], date: '2099-01-02', venue: 'V', city: 'C', tags: [] }], ...extra,
});
const fest = () => ({ id: 'f 1', rev: '1', event_type: 'festival', name: 'Fest', date: '2099-07-01', venue: 'V', city: 'C', bands_to_watch: ['Polaris'], tags: [] });

const box = (id = 'c1') => document.querySelector(`[data-setlists="${id}"]`);
const toggle = id => box(id).querySelector('[data-setlist-action="toggle"]');
const body = id => box(id).querySelector('.setlists-body');

/** Antworten der Reihe nach; die letzte gilt weiter. */
function serve(...answers) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push([url, init?.method, init?.body]);
    return (answers.length > 1 ? answers.shift() : answers[0])();
  }));
  return calls;
}
const acts = (...list) => () => json({ acts: list });

beforeEach(() => {
  globalThis.jsdom.window.setlistClick = setlistClick; // für den Inline-Handler
  document.body.innerHTML = '<div id="detail-bd"><div id="detail-panel"></div></div>';
  state.features = { setlists: true };
  state.allEvents = [tour(), tour('t2'), fest()];
});
afterEach(() => { closeDetail(); vi.unstubAllGlobals(); });

async function show(...list) {
  serve(acts(...list));
  openDetail('t1');
  toggle().click();
  await flush();
  return body();
}

describe('rendering', () => {
  it('is hidden without the feature', () => {
    state.features = {};
    openDetail('t1');
    expect(box()).toBeNull();
  });

  it('shows slot, source, shares, weak songs, encore and attribution', async () => {
    const el = await show(act({ songs: [song('Lucid', { share: 0.8, count: 8 }), song('Rare', { share: 0.3, count: 3 }),
      song('Last', { share: 1, count: 10, encore: true, cover: 'Tool' })] }));
    expect(el.textContent).toContain('Haupt-Support · ca. 45 min');
    expect(el.textContent).toContain('Geschätzt aus den letzten Touren, auf 45 min gekürzt · 3 Songs · Länge ca.\u00a044\u00a0min');
    expect(el.textContent).toContain('8 von 10');
    expect([...el.querySelectorAll('.is-maybe')].map(li => li.textContent)).toEqual(['Rare 3 von 10 · vielleicht']);
    expect(el.textContent).toContain('Zugabe');
    expect(el.querySelectorAll('ol')[1].start).toBe(3);
    expect(el.textContent).toContain('Cover von Tool');
    const a = el.querySelector('a');
    expect([a.getAttribute('href'), a.target, a.rel]).toEqual(['https://www.setlist.fm/x', '_blank', 'noopener']);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('offers to listen only with a video search and songs', async () => {
    const listen = el => el.querySelectorAll('[data-setlist-action="listen"]').length;
    expect(listen(await show(act()))).toBe(0);
    closeDetail();
    state.features = { setlists: true, setlist_videos: true };
    expect(listen(await show(act({ name: evil }), act({ source: 'none', songs: [] })))).toBe(1);
    expect(body().querySelector('img')).toBeNull();
  });

  it('labels every source and keeps the link', async () => {
    const plain = { shortened: false, songs: [] };
    const el = await show(act({ ...plain, source: 'played', slot: 'headliner', target_minutes: null }), act({ ...plain, source: 'tour', based_on: 1 }),
      act({ ...plain, source: 'none' }), act({ ...plain, source: 'error', url: null }));
    const texts = [...el.querySelectorAll('.setlist-act')].map(s => s.textContent);
    expect(texts[0]).toContain('Gespielt');
    expect(texts[1]).toContain('Von dieser Tour (1 Konzert)');
    expect(texts[2]).toContain('Keine Setlists gefunden');
    expect(texts[3]).toContain('Konnte nicht geladen werden');
    expect(el.querySelectorAll('.setlist-foot a')).toHaveLength(4);
  });

  it('escapes foreign content and drops unsafe links', async () => {
    const choices = [{ mbid: '"><b>', name: evil, disambiguation: evil }, { mbid: '2', name: 'B' }];
    const el = await show(act({ name: evil, songs: [song(evil, { cover: evil })], url: 'javascript:alert(1)', choices }), act({ source: 'ambiguous', choices }));
    expect(el.querySelectorAll('img')).toHaveLength(0);
    expect(el.querySelector('a').getAttribute('href')).toBe('https://www.setlist.fm/');
    expect(el.querySelector('[data-mbid]').dataset.mbid).toBe('"><b>');
  });
});

describe('choosing the band', () => {
  const choices = [{ mbid: 'm1', name: 'Polaris', disambiguation: 'Australien' }, { mbid: 'm2', name: 'Polaris', disambiguation: '' }];

  it('saves the choice and reloads', async () => {
    const calls = serve(acts(act({ source: 'ambiguous', songs: [], choices })), () => json({ ok: true }), acts(act({ choices })));
    openDetail('t1');
    toggle().click();
    await flush();
    expect(body().textContent).toContain('Australien');
    body().querySelector('[data-mbid="m1"]').click();
    await flush();
    expect(calls[1]).toEqual(['/api/artists/a1/setlistfm', 'PUT', '{"mbid":"m1"}']);
    expect(calls).toHaveLength(3);
    expect(body().textContent).toContain('Lucid');
    expect(body().querySelector('summary').textContent).toBe('Andere Band?');
  });

  it('offers no buttons without a catalogue entry and no correction for a single candidate', async () => {
    const el = await show(act({ source: 'ambiguous', artist_id: null, choices }), act({ choices: choices.slice(0, 1) }));
    expect(el.querySelector('[data-mbid], details')).toBeNull();
    expect(el.textContent).toContain('fehlt im Katalog');
  });
});

describe('state', () => {
  it('survives a re-render without loading again', async () => {
    await show(act());
    state.allEvents[0] = tour('t1', { note: 'neu' });
    refreshDetail(state.allEvents[0]);
    expect(body().textContent).toContain('Lucid');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(body('c2').hidden).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('starts over when the event changed or the detail was closed', async () => {
    await show(act());
    refreshDetail(tour('t1', { rev: '2' }));
    expect(body().hidden).toBe(true);
    await show(act());
    closeDetail();
    openDetail('t1');
    expect(body().hidden).toBe(true);
  });

  it('ignores an answer for another event with the same concert id', async () => {
    let answer;
    serve(() => new Promise(r => { answer = r; }));
    openDetail('t1');
    toggle().click();
    expect(body().textContent).toContain('einen Moment dauern');
    const first = answer;
    openDetail('t2');
    toggle().click();
    await flush();
    first(json({ acts: [act({ name: 'Falsch' })] }));
    await flush();
    expect(document.getElementById('detail-panel').textContent).not.toContain('Falsch');
  });

  it('keeps only the newest answer when the playing time is switched', async () => {
    const answers = [];
    const calls = serve(() => new Promise(r => { answers.push(r); }));
    openDetail('f 1');
    toggle('').click();
    body('').querySelector('[data-minutes="60"]').click();
    expect(calls.map(c => c[0])).toEqual(['/api/events/f%201/setlists?minutes=45', '/api/events/f%201/setlists?minutes=60']);
    answers[1](json({ acts: [act({ name: 'Neu' })] }));
    await flush();
    answers[0](json({ acts: [act({ name: 'Alt' })] }));
    await flush();
    expect(body('').querySelector('h4').textContent).toBe('Neu');
    expect(body('').querySelector('[aria-pressed="true"]').textContent).toBe('60 min');
  });

  it('shows errors and retries', async () => {
    serve(() => json({ error: 'setlist.fm antwortet nicht.' }, 502), acts(act()));
    openDetail('t1');
    toggle().click();
    await flush();
    expect(body().querySelector('[role="alert"]').textContent).toContain('setlist.fm antwortet nicht.');
    body().querySelector('[data-setlist-action="retry"]').click();
    await flush();
    expect(body().textContent).toContain('Lucid');
  });
});
