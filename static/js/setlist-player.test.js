import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openSetlistPlayer, closeSetlistPlayer, setlistPlayerClick, playlistUrl } from './setlist-player.js';

const page = new DOMParser().parseFromString(readFileSync('static/index.html', 'utf8'), 'text/html');
const $ = id => document.getElementById(id);
const flush = () => new Promise(r => setTimeout(r));
const A = 'aaaaaaaaaaa', B = 'bbbbbbbbbbb', C = 'ccccccccccc';
const act = (...names) => ({ name: 'Band <b>', songs: names.map(name => ({ name, cover: name === 'Cover' ? 'Tool' : null })) });

let calls;
function serve(...answers) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    const { code = 200, ...body } = answers.length > 1 ? answers.shift() : answers[0];
    return new Response(JSON.stringify(body), { status: code });
  }));
}
const frame = () => $('setlist-player-video').querySelector('iframe');
const open = async (...names) => { openSetlistPlayer(act(...names)); await flush(); };

beforeEach(() => {
  globalThis.jsdom.window.setlistPlayerClick = setlistPlayerClick; // für den Inline-Handler
  document.body.innerHTML = '<button id="opener"></button>' + page.getElementById('setlist-player-modal').outerHTML;
});
afterEach(() => { closeSetlistPlayer(); vi.unstubAllGlobals(); });

describe('setlist player', () => {
  it('contacts YouTube only on play and continues with the other songs', async () => {
    serve({ status: 'ok', videos: [A, null, B, C] });
    await open('One', '<img src=x>', 'Cover', 'Four');
    expect(calls).toEqual([['/api/setlist-videos', { artist: 'Band <b>', songs: [{ name: 'One', cover: false },
      { name: '<img src=x>', cover: false }, { name: 'Cover', cover: true }, { name: 'Four', cover: false }] }]]);
    expect(frame()).toBeNull();
    expect(document.querySelector('#setlist-player-modal img')).toBeNull();
    expect($('setlist-player-status').textContent).toBe('3 von 4 Songs gefunden.');
    const link = document.querySelector('#setlist-player-songs a');
    expect(link.getAttribute('href')).toBe('https://www.youtube.com/results?search_query=Band%20%3Cb%3E%20%3Cimg%20src%3Dx%3E');

    $('setlist-player-video').querySelector('button').click();
    expect(frame().getAttribute('src')).toBe(playlistUrl([A, '', B, C], 0));
    document.querySelectorAll('#setlist-player-songs button')[1].click();
    expect(new URL(frame().src).pathname).toBe(`/embed/${B}`);
    expect(new URL(frame().src).searchParams.get('playlist')).toBe(C);
  });

  it('needs no list for the last song', () => {
    expect(playlistUrl([A, B], 1)).toBe(`https://www.youtube-nocookie.com/embed/${B}?autoplay=1`);
  });

  it('stops the video and returns the focus when closed', async () => {
    serve({ status: 'ok', videos: [A] });
    $('opener').focus();
    await open('One');
    expect($('setlist-player-status').textContent).toBe('');
    $('setlist-player-video').querySelector('button').click();
    closeSetlistPlayer();
    expect(frame()).toBeNull();
    expect($('setlist-player-modal').classList.contains('open')).toBe(false);
    expect(document.activeElement).toBe($('opener'));
  });

  it('ignores the answer after closing and invalid ids', async () => {
    serve({ status: 'ok', videos: ['"><script>'] });
    openSetlistPlayer(act('One'));
    closeSetlistPlayer();
    await flush();
    expect($('setlist-player-songs').children).toHaveLength(0);
    await open('One');
    expect($('setlist-player-status').textContent).toBe('Keine Videos gefunden.');
    expect($('setlist-player-video').hidden).toBe(true);
  });

  it('explains an empty quota and retries after a failure', async () => {
    serve({ status: 'quota', videos: [A, null] });
    await open('One', 'Two');
    expect($('setlist-player-status').textContent).toMatch(/^1 von 2 Songs gefunden\. Für heute/);
    serve({ code: 500, error: 'Kaputt' }, { status: 'ok', videos: [A] });
    await open('One');
    expect($('setlist-player-status').textContent).toContain('Kaputt');
    $('setlist-player-status').querySelector('button').click();
    await flush();
    expect(document.querySelectorAll('#setlist-player-songs button')).toHaveLength(1);
  });
});
