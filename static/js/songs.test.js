import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { state } from './state.js';
import * as songs from './songs.js';
import { renderNotifPanel } from './notifications.js';

const page = new DOMParser().parseFromString(readFileSync('static/index.html', 'utf8'), 'text/html');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const flush = () => new Promise(r => setTimeout(r));
const $ = id => document.getElementById(id);
const evil = '"><img src=x onerror=1>';
const ID = 'abcdefghij1', ID2 = 'abcdefghij2', ID3 = 'abcdefghij3';
const NOW = '2030-12', NEXT = '2031-01'; // laut Server, nicht laut Uhr

const anna = { id: 'a', name: 'Anna', avatar: null };
const pick = (extra = {}) => ({ person: anna, artist: 'Polaris', title: 'Lucid', comment: '', video_id: ID, search_url: 'https://www.youtube.com/results?search_query=x', ...extra });
const mine = (extra = {}) => pick({ person: { id: 'me', name: 'Me', avatar: null }, ...extra });
const cand = (video_id, extra = {}) => ({ video_id, title: `Video ${video_id}`, channel: 'Kanal', duration: 245, official: false, ...extra });

/** Antwort von `/api/songs`. */
const list = (extra = {}) => ({ month: NOW, current: NOW, next: { month: NEXT, song: null }, can_start: false, mine: null, friends: [], stories: [], months: [NOW], ...extra });

/** Kleiner Server; `answers` überschreibt Antworten je „METHODE Pfad“. */
let calls, answers;
beforeEach(() => {
  calls = []; answers = { list: list() };
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = init?.method || 'GET';
    calls.push([method, url, init?.body && JSON.parse(init.body)]);
    if (url === '/api/songs/search') return answers.search instanceof Function ? answers.search() : json(answers.search);
    if (method === 'GET' && /^\/api\/songs(\?|$)/.test(url)) return answers.list instanceof Function ? answers.list(url) : json(answers.list);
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

const show = async extra => { answers.list = list(extra); await songs.renderSongs(); return $('songs-grid'); };
/** Adressen aller eingebundenen Bilder und Rahmen. */
const sources = () => [...document.querySelectorAll('[src]')].map(el => el.getAttribute('src'));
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
    expect(grid.querySelector('.is-mine').textContent).toContain('Dein Song im Dezember');
    expect(grid.querySelector('.is-mine [data-song-action="pick"]')).toBeNull();
    expect([...grid.querySelectorAll('.song-title')].map(t => t.textContent)).toEqual(['Polaris – Lucid', 'Polaris – Nightmare']);
    expect(grid.textContent).toContain('Laut hören');
    expect(grid.querySelector('a').getAttribute('href')).toBe(`https://www.youtube.com/watch?v=${ID}`);
    expect(sources()).toEqual([`/api/song-thumb/${ID}`, `/api/song-thumb/${ID}`]);
    expect($('friends-songs').hidden).toBe(false);
    expect(calls[0][1]).toBe('/api/songs');
  });

  it('escapes foreign content and drops invalid ids and unsafe links', async () => {
    const grid = await show({ friends: [
      pick({ person: { ...anna, name: evil }, artist: evil, title: evil, comment: evil }),
      pick({ person: { ...anna, id: evil }, video_id: `${ID}?x="`, search_url: 'javascript:alert(1)' }),
    ] });
    const [first, second] = grid.querySelectorAll('.is-next ~ .song-card');
    expect(first.querySelector('.song-title').textContent).toBe(`${evil} – ${evil}`);
    click('[data-song-action="play"]', first);
    expect(grid.querySelector('iframe').title).toBe(`${evil} – ${evil}`);
    expect(sources().filter(src => !src.startsWith('https://www.youtube-nocookie.com/'))).toEqual([]);
    expect(second.textContent).toContain('Kein Video');
    expect(second.querySelector('[data-song-action="play"]')).toBeNull();
    expect(second.querySelector('a').getAttribute('href')).toBe('https://www.youtube.com/results?search_query=Polaris%20Lucid');
  });

  it('has friendly empty states and offers a retry after errors', async () => {
    const grid = await show({});
    expect(grid.querySelector('[data-song-action="pick"]')).not.toBeNull();
    expect(grid.textContent).toContain('für Dezember keinen Song');
    answers.list = list({ month: '2020-01' });
    await songs.openSongs('2020-01');
    expect(grid.querySelector('[data-song-action="pick"]')).toBeNull();
    expect(grid.textContent).toContain('niemand einen Song');
    answers.list = () => json({ error: 'Kaputt' }, 500);
    await songs.openSongs('2020-02');
    expect(grid.textContent).toContain('Kaputt');
    answers.list = list({ month: '2020-02', friends: [pick()] });
    click('[data-song-action="retry"]');
    await flush();
    expect(grid.textContent).toContain('Lucid');
  });

  it('deletes a fixed song only after a warning', async () => {
    await show({ mine: mine() });
    click('.is-mine [data-song-action="delete"]');
    expect(calls).toHaveLength(1);
    expect($('confirm-dialog-msg').textContent).toContain('für Dezember 2030 kannst du keinen neuen wählen');
    $('confirm-dialog-yes').click();
    await flush();
    expect(calls[1].slice(0, 2)).toEqual(['DELETE', `/api/songs/${NOW}`]);
    expect(calls).toHaveLength(3);
  });
});

describe('next month', () => {
  it('comes first and names the deadline across the turn of the year', async () => {
    const grid = await show({ mine: mine({ title: 'Jetzt' }) });
    const card = grid.firstElementChild;
    expect(card.querySelector('h3').textContent).toBe('Dein Song für Januar');
    expect(card.textContent).toContain('Bis 31. Dezember änderbar. Deine Freunde sehen ihn ab 1. Januar.');
    expect(card.textContent).toContain('Song auswählen');
    expect($('songs-month').textContent).toBe('Dezember 2030');
    expect(songs.songDeadline('2028-03')).toBe('29. Februar');
  });

  it('can be replaced and deleted', async () => {
    const grid = await show({ next: { month: NEXT, song: mine({ comment: evil, title: 'Geheim' }) } });
    const card = grid.firstElementChild;
    expect(card.textContent).toContain('Polaris – Geheim');
    expect(card.textContent).toContain('Nur für dich sichtbar');
    expect(card.querySelector('.song-comment').textContent).toBe(evil);
    click('[data-song-action="pick"]', card);
    expect($('song-modal-title').textContent).toBe('Song für Januar 2031');
    expect($('song-title').value).toBe('Geheim');
    expect($('song-note').textContent).toContain('Bis 31. Dezember änderbar');
    songs.closeSongModal();
    click('[data-song-action="delete-next"]', card);
    expect($('confirm-dialog-msg').textContent).toContain('Bis 31. Dezember kannst du einen neuen wählen');
    $('confirm-dialog-yes').click();
    await flush();
    expect(calls[1].slice(0, 2)).toEqual(['DELETE', `/api/songs/${NEXT}`]);
  });

  it('offers the current month only once, with a warning', async () => {
    let grid = await show({});
    expect(grid.querySelector('[data-song-action="start"]')).toBeNull();
    grid = await show({ can_start: true, next: { month: NEXT, song: mine() } });
    expect(grid.children[1].textContent).toContain('sofort sichtbar');
    click('[data-song-action="start"]');
    expect($('song-modal-title').textContent).toBe('Song für Dezember 2030');
    expect($('song-title').value).toBe('');
    expect($('song-note').textContent).toContain('nicht mehr ändern');
    type('song-artist', 'A'); type('song-title', 'B');
    answers.search = { status: 'none' };
    $('song-search').click();
    await flush();
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')[1]).toBe(`/api/songs/${NOW}`);
  });

  it('keeps the input when the month changed meanwhile', async () => {
    await search({ confident: true, status: 'ok', candidates: [cand(ID)] });
    type('song-comment', 'bleibt');
    answers.save = () => json({ error: 'Der Song steht schon fest.' }, 400);
    answers.list = list({ month: NEXT, current: NEXT, next: { month: '2031-02', song: null } });
    save().click();
    await flush();
    expect($('song-error').textContent).toBe('Der Song steht schon fest.');
    expect([$('song-title').value, $('song-comment').value]).toEqual(['Lucid', 'bleibt']);
    expect($('song-modal').classList.contains('open')).toBe(true);
    expect($('songs-month').textContent).toBe('Januar 2031');
    expect($('songs-grid').querySelector('h3').textContent).toBe('Dein Song für Februar');
  });
});

describe('months', () => {
  it('finds the neighbours, always includes the current month and never a future one', () => {
    const months = ['2020-05', '2020-02', 'kaputt'];
    expect(songs.neighbourMonth(months, NOW, NOW, -1)).toBe('2020-05');
    expect(songs.neighbourMonth(months, NOW, '2020-05', -1)).toBe('2020-02');
    expect(songs.neighbourMonth(months, NOW, '2020-02', -1)).toBe('');
    expect(songs.neighbourMonth(months, NOW, '2020-05', 1)).toBe(NOW);
    expect(songs.neighbourMonth([...months, NEXT], NOW, NOW, 1)).toBe('');
  });

  it('pages through the archive; a late answer does not win', async () => {
    await show({ months: ['2020-05', '2020-02'] });
    expect($('songs-next').getAttribute('aria-disabled')).toBe('true');
    let release;
    answers.list = url => (url.endsWith('2020-05') ? new Promise(r => { release = () => r(json(list({ month: '2020-05', friends: [pick({ title: 'Spät' })] }))); })
      : json(list({ month: '2020-02', next: { month: NEXT, song: mine() }, friends: [pick({ title: 'Februar-Song' })], months: ['2020-05', '2020-02'] })));
    click('#songs-prev');
    expect($('songs-month').textContent).toBe('Mai 2020');
    click('#songs-prev');
    await flush();
    release();
    await flush();
    expect($('songs-month').textContent).toBe('Februar 2020');
    expect($('songs-grid').textContent).toContain('Februar-Song');
    expect($('songs-grid').textContent).not.toContain('Spät');
    expect($('songs-grid').querySelector('.is-next')).toBeNull();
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
    expect([...grid.children].indexOf(card)).toBe(3);
    expect(card.querySelector('.song-comment').textContent).toBe('x');
    expect(grid.textContent).toContain('Neu');
    await show({});
    expect(grid.querySelector('iframe')).toBeNull();
  });

  it('keeps the own video playing when the month changes', async () => {
    const grid = await show({ next: { month: NEXT, song: mine() } });
    plays()[0].click();
    const frame = grid.querySelector('iframe');
    const card = frame.closest('.song-card');
    await show({ month: NEXT, current: NEXT, next: { month: '2031-02', song: null }, mine: mine() });
    expect(grid.querySelector('iframe')).toBe(frame);
    expect(grid.children[1]).toBe(card);
    expect(card.className).toBe('song-card is-mine');
    expect(card.textContent).toContain('Dein Song im Januar');
    expect(card.textContent).not.toContain('änderbar');
    songs.stopSong();
    expect(card.querySelectorAll('[data-song-action="play"] img')).toHaveLength(1);
  });

  it('stays usable when the thumbnail is missing', async () => {
    const grid = await show({ friends: [pick()] });
    grid.querySelector('.song-thumb img').dispatchEvent(new Event('error'));
    expect(grid.querySelector('img')).toBeNull();
    plays()[0].click();
    expect(grid.querySelector('iframe')).not.toBeNull();
  });
});

describe('stories', () => {
  // Eigene Personen: Angehörtes merkt sich das Modul über die Tests hinweg.
  const ben = { id: 'ben', name: 'Ben', avatar: null }, clara = { id: 'clara', name: evil, avatar: null };
  const friends = [pick({ heard: true }), pick({ person: ben, artist: 'Allt', video_id: ID2, heard: false }), pick({ person: clara, artist: evil, video_id: null, heard: false })];
  const bar = () => $('song-stories');
  const names = () => [...bar().children].map(b => b.querySelector('.story-name').textContent + (b.classList.contains('is-heard') ? '*' : ''));
  const puts = () => calls.filter(c => c[0] === 'PUT');
  const card = person => [...$('songs-grid').children].find(el => el.dataset.key?.startsWith(`${person.id}|`));

  it('lists unheard songs first and names the state', async () => {
    await show({ friends, stories: friends });
    expect(bar().hidden).toBe(false);
    expect(names()).toEqual(['Allt', evil, 'Polaris*']);
    expect(bar().children[0].getAttribute('aria-label')).toBe('Allt – Lucid, von Ben, noch nicht gehört');
    expect(bar().children[1].getAttribute('aria-label')).toBe(`${evil} – Lucid, von ${evil}, noch nicht gehört`);
    expect(bar().children[2].getAttribute('aria-label')).toBe('Polaris – Lucid, von Anna, gehört');
    expect(bar().querySelectorAll('img')).toHaveLength(2);
  });

  it('is hidden without songs or without the feature', async () => {
    await show({ mine: mine() });
    expect(bar().hidden).toBe(true);
    await show({ stories: friends });
    state.features = {};
    await songs.renderSongs();
    expect(bar().hidden).toBe(true);
  });

  it('counts playing once, at once and despite older answers', async () => {
    await show({ friends, stories: friends });
    let release;
    answers.save = () => new Promise(r => { release = () => r(json({ ok: true })); });
    click('.song-thumb', card(ben));
    expect(names()).toEqual([evil, 'Polaris*', 'Allt*']);
    expect(puts()).toEqual([['PUT', `/api/songs/${NOW}/heard`, { user_id: 'ben' }]]);
    await songs.renderSongs();
    expect(names()).toEqual([evil, 'Polaris*', 'Allt*']);
    release();
    await flush();
    songs.stopSong();
    click('.song-thumb', card(ben));
    click('.song-thumb', card(anna));
    expect(puts()).toHaveLength(1);
  });

  it('counts links, also with the middle button, and falls back when saving fails', async () => {
    const stories = [pick({ person: { ...ben, id: 'd' }, video_id: null, heard: false })];
    await show({ friends: stories, stories });
    const link = card({ id: 'd' }).querySelector('a');
    link.addEventListener('click', e => e.preventDefault());
    link.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 2 }));
    expect(puts()).toEqual([]);
    answers.save = () => json({ error: 'Kaputt' }, 500);
    link.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(names()).toEqual(['Polaris*']);
    await flush();
    expect(names()).toEqual(['Polaris']);
    answers.save = null;
    link.click();
    await flush();
    expect(names()).toEqual(['Polaris*']);
    expect(puts()).toHaveLength(2);
  });

  it('ignores own songs and the picker', async () => {
    await show({ mine: mine(), next: { month: NEXT, song: mine({ video_id: ID3 }) }, friends, stories: friends });
    document.querySelectorAll('.is-next .song-thumb, .is-mine .song-thumb').forEach(b => b.click());
    click('[data-song-action="pick"]');
    click('#song-results [data-song-action="play"]');
    expect(document.querySelector('#song-results iframe')).not.toBeNull();
    expect(puts()).toEqual([]);
  });

  it('jumps to the card, back from an earlier month, without playing', async () => {
    const months = [NOW, '2020-05'];
    answers.list = url => json(url.endsWith('2020-05') ? list({ month: '2020-05', months, stories: friends }) : list({ months, friends, stories: friends }));
    await songs.openSongs('2020-05');
    expect(names()).toHaveLength(3);
    [...bar().children].find(el => el.dataset.key === `a|${ID}`).click();
    await flush();
    expect($('songs-month').textContent).toBe('Dezember 2030');
    expect(document.activeElement).toBe(card(anna));
    expect(card(anna).classList.contains('is-target')).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
    expect(puts()).toEqual([]);
  });

  it('keeps focus and scroll position when redrawn', async () => {
    const stories = friends.map((s, i) => ({ ...s, person: { ...s.person, id: `f${i}` } }));
    await show({ stories });
    bar().children[1].focus();
    bar().scrollLeft = 40;
    const { key } = document.activeElement.dataset;
    await show({ stories: [pick({ person: { ...anna, id: 'neu' }, heard: false }), ...stories.map(s => ({ ...s, heard: true }))] });
    expect(document.activeElement.dataset.key).toBe(key);
    expect(bar().contains(document.activeElement)).toBe(true);
    expect(bar().scrollLeft).toBe(40);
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
    expect(sources()).toEqual([`/api/song-thumb/${ID}`, `/api/song-thumb/${ID2}`]);
    type('song-comment', ' Hört das ');
    expect(save().textContent).toBe('Das ist der richtige Song');
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')).toEqual(['PUT', `/api/songs/${NEXT}`, { artist: 'Polaris', title: 'Lucid', comment: 'Hört das', video_id: ID }]);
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
    await show({ next: { month: NEXT, song: mine({ comment: 'alt' }) } });
    click('[data-song-action="pick"]');
    expect($('song-artist').value).toBe('Polaris');
    expect($('song-artists').querySelector('option').value).toBe(evil);
    type('song-comment', 'neu');
    save().click();
    await flush();
    expect(calls.find(c => c[0] === 'PUT')[2]).toEqual({ artist: 'Polaris', title: 'Lucid', comment: 'neu', video_id: ID });
    expect(calls.some(c => c[1] === '/api/songs/search')).toBe(false);
  });
});

describe('notifications', () => {
  const open = async (type, month) => {
    state.user = { id: 'me', username: 'me', name: 'Me', is_admin: false }; state.authEnabled = true; state.notifications = [];
    state.serverNotifs = [{ id: 'n', type, read: true, actor: null, event: null, request: null, duplicates: [], month, created_at: '2030-12-27T12:00:00' }];
    document.body.insertAdjacentHTML('beforeend', `<button class="tab" id="tab-btn-friends"></button><div id="notif-panel" class="open"><div id="notif-list"></div></div>
      ${['list', 'calendar', 'map', 'shows', 'favourites'].map(t => `<div id="tab-${t}"></div>`).join('')}<div id="filter-bar"></div><div id="shows-filter-bar"></div>`);
    renderNotifPanel();
    const text = $('notif-list').textContent;
    click('.notif-open');
    await flush();
    expect(state.currentTab).toBe('friends');
    expect($('notif-panel').classList.contains('open')).toBe(false);
    return text;
  };

  it('opens the songs of a month', async () => {
    answers.list = list({ month: '2020-05', months: [NOW, '2020-05'] });
    const text = await open('songs_ready', '2020-05');
    expect(text).toContain('Die Songs des Monats Mai sind da');
    expect(text).not.toMatch(/gelöschtes Konto|Event gibt es nicht/);
    expect($('songs-month').textContent).toBe('Mai 2020');
    expect($('song-modal').classList.contains('open')).toBe(false);
  });

  it.each([[null, ''], [mine({ title: 'Schon da' }), 'Schon da']])('opens the picker from the reminder', async (song, title) => {
    answers.list = list({ next: { month: NEXT, song } });
    const text = await open('song_reminder', NEXT);
    expect(text).toContain('Wähle deinen Song für Januar');
    expect(text).toContain('Noch bis 31. Dezember');
    expect($('song-modal').classList.contains('open')).toBe(true);
    expect($('song-modal-title').textContent).toBe('Song für Januar 2031');
    expect($('song-title').value).toBe(title);
  });

  it('does not open the picker when loading fails', async () => {
    answers.list = () => json({ error: 'Kaputt' }, 500);
    await open('song_reminder', NEXT);
    expect($('song-modal').classList.contains('open')).toBe(false);
  });
});

it('formats durations', () => {
  expect([245, 3723, 59.6, 0, null, 'x'].map(songs.fmtDuration)).toEqual(['4:05', '1:02:03', '1:00', '', '', '']);
});
