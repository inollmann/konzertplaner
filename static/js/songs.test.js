import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { state } from './state.js';
import { localIso } from './utils.js';
import * as songs from './songs.js';
import { renderNotifPanel } from './notifications.js';

const page = new DOMParser().parseFromString(readFileSync('static/index.html', 'utf8'), 'text/html');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const flush = () => new Promise(r => setTimeout(r));
const $ = id => document.getElementById(id);
const evil = '"><img src=x onerror=1>';
const ID = 'abcdefghij1', ID2 = 'abcdefghij2', ID3 = 'abcdefghij3';
const NOW = localIso(new Date()).slice(0, 7);

const anna = { id: 'a', name: 'Anna', avatar: null };
const pick = (extra = {}) => ({ person: anna, artist: 'Polaris', title: 'Lucid', comment: '', video_id: ID, search_url: 'https://www.youtube.com/results?search_query=x', ...extra });
const mine = (extra = {}) => pick({ person: { id: 'me', name: 'Me', avatar: null }, editable: true, ...extra });
const cand = (video_id, extra = {}) => ({ video_id, title: `Video ${video_id}`, channel: 'Kanal', duration: 245, official: false, ...extra });

/** Kleiner Server; `answers` überschreibt Antworten je „METHODE Pfad“. */
let calls, answers;
beforeEach(() => {
  calls = []; answers = { list: { mine: null, friends: [], months: [] } };
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = init?.method || 'GET';
    calls.push([method, url, init?.body && JSON.parse(init.body)]);
    if (url === '/api/songs/search') return answers.search instanceof Function ? answers.search() : json(answers.search);
    if (method === 'GET' && url.startsWith('/api/songs?')) return answers.list instanceof Function ? answers.list(url) : json(answers.list);
    if (url.startsWith('/api/songs/')) return answers.save?.() || json({ ok: true });
    return json(url === '/api/friends' ? {} : []);
  }));
  Object.assign(globalThis.jsdom.window, songs); // für die Inline-Handler
  state.features = { songs: true }; state.currentTab = 'friends'; state.knownBands = [evil];
  document.body.innerHTML = page.getElementById('tab-friends').outerHTML + page.getElementById('song-modal').outerHTML;
});
afterEach(() => {
  songs.closeSongModal();
  window.dispatchEvent(new CustomEvent('tabchange', { detail: 'list' }));
  vi.unstubAllGlobals();
});

const show = async list => { answers.list = { mine: null, friends: [], months: [], ...list }; await songs.renderSongs(); return $('songs-grid'); };
const click = (sel, root = document) => root.querySelector(sel).click();
const type = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('input', { bubbles: true })); };
const save = () => $('song-save');

async function search(answer) {
  answers.search = answer;
  await songs.renderSongs();
  click('[data-song-action="pick"]');
  type('song-artist', ' Polaris '); type('song-title', 'Lucid');
  $('song-search').click();
  await flush();
}

describe('section', () => {
  it('is hidden without the feature', async () => {
    state.features = {};
    await show({ friends: [pick()] });
    expect($('friends-songs').hidden).toBe(true);
    expect(calls).toEqual([]);
  });

  it('shows the own song first, then the friends, without contacting Google', async () => {
    const grid = await show({ mine: mine({ comment: 'Laut hören' }), friends: [pick({ title: 'Nightmare' })] });
    expect([...grid.querySelectorAll('.song-title')].map(t => t.textContent)).toEqual(['Polaris – Lucid', 'Polaris – Nightmare']);
    expect(grid.textContent).toContain('Laut hören');
    expect(grid.querySelector('a').getAttribute('href')).toBe(`https://www.youtube.com/watch?v=${ID}`);
    expect(document.querySelector('iframe, img, [src]')).toBeNull();
    expect($('friends-songs').hidden).toBe(false);
    expect(calls[0][1]).toBe(`/api/songs?month=${NOW}`);
  });

  it('escapes foreign content and drops invalid ids and unsafe links', async () => {
    const grid = await show({ friends: [
      pick({ person: { ...anna, name: evil }, artist: evil, title: evil, comment: evil }),
      pick({ person: { ...anna, id: evil }, video_id: `${ID}?x="`, search_url: 'javascript:alert(1)' }),
    ] });
    const [first, second] = grid.querySelectorAll('.is-mine ~ .song-card');
    expect(first.querySelector('.song-title').textContent).toBe(`${evil} – ${evil}`);
    click('[data-song-action="play"]', first);
    expect(grid.querySelector('iframe').title).toBe(`${evil} – ${evil}`);
    expect(grid.querySelector('img')).toBeNull();
    expect(second.querySelector('[data-song-action="play"]')).toBeNull();
    expect(second.querySelector('a').getAttribute('href')).toBe('https://www.youtube.com/results?search_query=Polaris%20Lucid');
  });

  it('has friendly empty states and offers a retry after errors', async () => {
    const grid = await show({});
    expect(grid.querySelector('[data-song-action="pick"]')).not.toBeNull();
    expect(grid.textContent).toContain('noch nichts dabei');
    await songs.openSongs('2020-01');
    expect(grid.querySelector('[data-song-action="pick"]')).toBeNull();
    expect(grid.textContent).toContain('niemand einen Song');
    answers.list = () => json({ error: 'Kaputt' }, 500);
    await songs.openSongs('2020-02');
    expect(grid.textContent).toContain('Kaputt');
    answers.list = { mine: null, friends: [pick()], months: [] };
    click('[data-song-action="retry"]');
    await flush();
    expect(grid.textContent).toContain('Lucid');
  });

  it('edits only the current month and deletes after confirmation', async () => {
    await show({ mine: mine({ editable: false }) });
    expect(document.querySelector('[data-edit]')).toBeNull();
    click('[data-song-action="delete"]');
    expect(calls).toHaveLength(1);
    $('confirm-dialog-yes').click();
    await flush();
    expect(calls[1].slice(0, 2)).toEqual(['DELETE', `/api/songs/${NOW}`]);
    expect(calls).toHaveLength(3);
  });
});

describe('months', () => {
  it('finds the neighbours and always includes the current month', () => {
    const months = ['2020-05', '2020-02', 'kaputt'];
    expect(songs.neighbourMonth(months, NOW, -1)).toBe('2020-05');
    expect(songs.neighbourMonth(months, '2020-05', -1)).toBe('2020-02');
    expect(songs.neighbourMonth(months, '2020-02', -1)).toBe('');
    expect(songs.neighbourMonth(months, '2020-05', 1)).toBe(NOW);
    expect(songs.neighbourMonth(months, NOW, 1)).toBe('');
  });

  it('pages through the archive; a late answer does not win', async () => {
    await show({ months: ['2020-05', '2020-02'] });
    expect($('songs-next').getAttribute('aria-disabled')).toBe('true');
    let release;
    answers.list = url => (url.endsWith('2020-05') ? new Promise(r => { release = () => r(json({ mine: null, friends: [pick({ title: 'Spät' })], months: [] })); })
      : json({ mine: null, friends: [pick({ title: 'Februar-Song' })], months: ['2020-05', '2020-02'] }));
    click('#songs-prev');
    expect($('songs-month').textContent).toBe('Mai 2020');
    click('#songs-prev');
    await flush();
    release();
    await flush();
    expect($('songs-month').textContent).toBe('Februar 2020');
    expect($('songs-grid').textContent).toContain('Februar-Song');
    expect($('songs-grid').textContent).not.toContain('Spät');
  });
});

describe('player', () => {
  const plays = () => document.querySelectorAll('#songs-grid [data-song-action="play"]');

  it('loads on click, one at a time, and stops when the tab is left', async () => {
    await show({ friends: [pick(), pick({ person: { ...anna, id: 'b' }, video_id: ID2 })] });
    plays()[0].click();
    const frame = document.querySelector('iframe');
    expect(frame.getAttribute('src')).toBe(`https://www.youtube-nocookie.com/embed/${ID}?autoplay=1`);
    expect(frame.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
    expect(frame.getAttribute('allow')).toBe('autoplay; encrypted-media; picture-in-picture; fullscreen');
    expect(frame.hasAttribute('allowfullscreen')).toBe(true);
    plays()[0].click();
    expect(document.querySelectorAll('iframe')).toHaveLength(1);
    expect(document.querySelector('iframe').src).toContain(ID2);
    window.dispatchEvent(new CustomEvent('tabchange', { detail: 'list' }));
    expect(document.querySelector('iframe')).toBeNull();
    expect(plays()).toHaveLength(2);
  });

  it('keeps playing while news arrive around it', async () => {
    const grid = await show({ friends: [pick()] });
    plays()[0].click();
    const card = grid.querySelector('iframe').closest('.song-card');
    const removed = vi.fn();
    const watch = new MutationObserver(list => list.forEach(m => m.removedNodes.forEach(removed)));
    watch.observe(card.parentNode, { childList: true });
    await show({ mine: mine({ video_id: ID3 }), friends: [pick({ person: { ...anna, id: 'b' }, title: 'Neu' }), pick({ comment: 'x' })] });
    await flush();
    expect(removed.mock.calls.flat()).not.toContain(card);
    expect([...grid.children].indexOf(card)).toBe(2);
    expect(grid.textContent).toContain('Neu');
    await show({});
    expect(grid.querySelector('iframe')).toBeNull();
  });
});

describe('picker', () => {
  it('preselects the suggestion of a confident search and saves it', async () => {
    await search({ confident: true, status: 'ok', candidates: [cand(ID, { official: true, title: evil }), cand(ID2), cand('kaputt')], search_url: '' });
    expect(calls.find(c => c[1] === '/api/songs/search')[2]).toEqual({ artist: 'Polaris', title: 'Lucid' });
    const box = $('song-results');
    expect(box.querySelectorAll('input[type=radio]')).toHaveLength(2);
    expect(box.querySelector('input').checked).toBe(true);
    expect(box.querySelector('.song-candidate').textContent).toContain('Vorschlag');
    expect(box.textContent).toContain('Kanal · 4:05 · Offiziell');
    expect(box.querySelector('details').textContent).toContain('Andere Version?');
    expect(document.querySelector('iframe, img')).toBeNull();
    type('song-comment', ' Hört das ');
    expect(save().textContent).toBe('Das ist der richtige Song');
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')).toEqual(['PUT', `/api/songs/${NOW}`, { artist: 'Polaris', title: 'Lucid', comment: 'Hört das', video_id: ID }]);
    expect($('song-modal').classList.contains('open')).toBe(false);
  });

  it('needs a choice when unsure; listening selects', async () => {
    await search({ confident: false, status: 'ok', candidates: [cand(ID), cand(ID2)] });
    expect($('song-status').textContent).toContain('Bitte auswählen');
    expect($('song-results').querySelector(':checked')).toBeNull();
    expect(save().disabled).toBe(true);
    document.querySelectorAll('#song-results [data-song-action="play"]')[1].click();
    expect($('song-results').querySelector(':checked').value).toBe(ID2);
    expect(document.querySelector('iframe').src).toContain(ID2);
    expect(save().disabled).toBe(false);
    $('song-results').querySelector(`[value="${ID}"]`).click();
    expect(document.querySelector('iframe')).toBeNull();
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')[2].video_id).toBe(ID);
  });

  it.each([['none', 'Kein passendes'], ['quota', 'aufgebraucht'], ['no_key', 'nicht eingerichtet'], ['error', 'klappt gerade nicht']])(
    'falls back to a link or no video: %s', async (status, text) => {
      await search({ confident: false, status, candidates: [], search_url: 'https://www.youtube.com/results?search_query=y' });
      expect($('song-status').textContent).toContain(text);
      expect($('song-fallback').querySelector('a').getAttribute('href')).toContain('search_query=y');
      expect([save().disabled, save().textContent]).toEqual([false, 'Ohne Video speichern']);
      type('song-link', 'https://youtu.be/x');
      expect(save().textContent).toBe('Mit diesem Link speichern');
      answers.save = () => json({ error: 'Kein YouTube-Link' }, 400);
      save().click();
      await flush();
      expect($('song-error').textContent).toBe('Kein YouTube-Link');
      const sent = calls.find(c => c[0] === 'PUT')[2];
      expect(sent.link).toBe('https://youtu.be/x');
      expect(sent).not.toHaveProperty('video_id');
      type('song-link', '');
      answers.save = null;
      save().click();
      await flush();
      expect(calls.filter(c => c[0] === 'PUT')[1][2]).toEqual({ artist: 'Polaris', title: 'Lucid', comment: '', video_id: null });
    });

  it('offers the link field next to candidates and after a failed request', async () => {
    await search({ confident: true, status: 'ok', candidates: [cand(ID)] });
    expect($('song-fallback').hidden).toBe(true);
    $('song-fallback-btn').click();
    expect($('song-results').querySelector(':checked')).toBeNull();
    expect(save().textContent).toBe('Ohne Video speichern');
    songs.closeSongModal();
    await search(() => json({ error: 'Zu viele Suchen.' }, 429));
    expect($('song-status').textContent).toContain('Zu viele Suchen.');
    expect($('song-fallback').querySelector('a').getAttribute('href')).toContain('Polaris%20Lucid');
  });

  it('drops results after a change and ignores late answers', async () => {
    await search({ confident: true, status: 'ok', candidates: [cand(ID)] });
    click('#song-results [data-song-action="play"]');
    type('song-title', 'Lucid 2');
    expect($('song-results').innerHTML).toBe('');
    expect(save().disabled).toBe(true);
    let release;
    answers.search = () => new Promise(r => { release = () => r(json({ confident: true, status: 'ok', candidates: [cand(ID)] })); });
    $('song-search').click();
    await flush();
    expect($('song-search').disabled).toBe(true);
    type('song-title', 'Lucid 3');
    release();
    await flush();
    expect($('song-results').innerHTML).toBe('');
    expect($('song-search').disabled).toBe(false);
  });

  it('changes the comment without a new search', async () => {
    await show({ mine: mine({ comment: 'alt' }) });
    click('[data-edit]');
    expect($('song-artist').value).toBe('Polaris');
    expect($('song-artists').querySelector('option').value).toBe(evil);
    type('song-comment', 'neu');
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')[2]).toEqual({ artist: 'Polaris', title: 'Lucid', comment: 'neu', video_id: ID });
    expect(calls.some(c => c[1] === '/api/songs/search')).toBe(false);
  });
});

it('opens the month of a notification', async () => {
  state.user = { id: 'me', username: 'me', name: 'Me', is_admin: false }; state.authEnabled = true; state.notifications = [];
  state.serverNotifs = [{ id: 'n', type: 'song_pick', read: true, actor: { ...anna, name: evil }, event: null, request: null, month: '2020-05', created_at: '2020-06-01T12:00:00' }];
  document.body.insertAdjacentHTML('beforeend', `<button class="tab" id="tab-btn-friends"></button><div id="notif-panel" class="open"><div id="notif-list"></div></div>
    ${['list', 'calendar', 'map', 'shows', 'favourites'].map(t => `<div id="tab-${t}"></div>`).join('')}<div id="filter-bar"></div><div id="shows-filter-bar"></div>`);
  renderNotifPanel();
  expect($('notif-list').textContent).toContain(`${evil} hat den Song des Monats gewählt`);
  expect($('notif-list').querySelector('img')).toBeNull();
  click('.notif-open');
  await flush();
  expect(state.currentTab).toBe('friends');
  expect($('notif-panel').classList.contains('open')).toBe(false);
  expect($('songs-month').textContent).toBe('Mai 2020');
});

it('formats durations', () => {
  expect([245, 3723, 59.6, 0, null, 'x'].map(songs.fmtDuration)).toEqual(['4:05', '1:02:03', '1:00', '', '', '']);
});
