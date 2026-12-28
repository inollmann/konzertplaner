import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { state } from './state.js';
import { NEWS, showNews, closeNews } from './news.js';

const original = [...NEWS];
const entry = (id, feature, impact = 2) => ({ id, feature, impact, icon: 'music', title: `Titel ${id}`, text: 'Text' });
const isOpen = () => document.getElementById('news-modal').classList.contains('open');
const titles = () => [...document.querySelectorAll('#news-list h3')].map(h => h.textContent);

/** Kleiner Server; `stored` ist der Wert unter /api/kv/news, null = nie gespeichert. */
let stored, puts, status;
beforeEach(() => {
  stored = null; puts = []; status = 0;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    expect(url).toBe('/api/kv/news');
    if (init.method === 'PUT') { stored = JSON.parse(init.body); puts.push(stored); return new Response('{"ok":true}'); }
    return new Response(JSON.stringify(stored), { status: status || (stored ? 200 : 404) });
  }));
  document.body.innerHTML = '<div id="other"></div><div id="news-modal"><div id="news-list"></div><button id="news-ok"></button></div>';
  NEWS.splice(0, NEWS.length, entry('a', 'fa'), entry('b', 'fb'));
  state.features = { fa: true, fb: true };
});
afterEach(() => { closeNews(); NEWS.splice(0, NEWS.length, ...original); vi.unstubAllGlobals(); });

describe('news', () => {
  it('explains the deadline of the song of the month', () => {
    const news = original.filter(n => n.id === 'songs');
    expect(news).toHaveLength(1);
    expect(news[0].text).toMatch(/nächsten Monat.*Bis Monatsende.*ab dem 1\./);
  });

  it('shows all new entries together, once per account', async () => {
    await showNews();
    expect(isOpen()).toBe(true);
    expect(titles()).toEqual(['Titel b', 'Titel a']);
    expect(puts).toEqual([]);
    closeNews();
    closeNews(); // Escape ruft es auch ohne offenes Popup auf
    expect(isOpen()).toBe(false);
    expect(puts).toEqual([{ seen: { a: true, b: true } }]);
    await showNews();
    expect(isOpen()).toBe(false);
  });

  it('sorts by impact, newer entries first among equals', async () => {
    NEWS.splice(0, NEWS.length, entry('small', 'fa', 1), entry('old', 'fa', 3), entry('mid', 'fa', 2), entry('new', 'fa', 3));
    await showNews();
    expect(titles()).toEqual(['Titel new', 'Titel old', 'Titel mid', 'Titel small']);
  });

  it('folds the texts unless there is only one entry', async () => {
    const open = () => [...document.querySelectorAll('#news-list details')].map(d => d.hasAttribute('open'));
    await showNews();
    expect(open()).toEqual([false, false]);
    closeNews();
    stored = { seen: { a: true } };
    await showNews();
    expect(open()).toEqual([true]);
  });

  it('gives every entry an impact and a title that fits in one line', () => {
    for (const n of original) {
      expect([1, 2, 3]).toContain(n.impact);
      expect(n.title.length, n.title).toBeLessThanOrEqual(26);
    }
    expect(new Set(original.map(n => n.id)).size).toBe(original.length);
  });

  it('keeps what was already seen', async () => {
    stored = { seen: { old: true, a: true } };
    await showNews();
    expect(titles()).toEqual(['Titel b']);
    closeNews();
    expect(puts).toEqual([{ seen: { old: true, a: true, b: true } }]);
  });

  it('holds back entries whose feature is unavailable', async () => {
    state.features = { fa: true };
    await showNews();
    closeNews();
    expect(puts).toEqual([{ seen: { a: true } }]);
    state.features = { fa: true, fb: true };
    await showNews();
    expect(titles()).toEqual(['Titel b']);
  });

  it('holds back entries whose condition is not met yet', async () => {
    let ready = false;
    NEWS.splice(0, NEWS.length, { ...entry('a'), when: () => ready });
    await showNews();
    expect(isOpen()).toBe(false);
    ready = true;
    await showNews();
    expect(titles()).toEqual(['Titel a']);
  });

  it('shows nothing when the state cannot be loaded', async () => {
    status = 500;
    await showNews();
    expect(isOpen()).toBe(false);
    fetch.mockRejectedValueOnce(new Error('offline'));
    await showNews();
    expect(isOpen()).toBe(false);
    expect(puts).toEqual([]);
  });

  it('waits while another window is open', async () => {
    const other = document.getElementById('other').classList;
    other.add('open');
    await showNews();
    expect(isOpen()).toBe(false);
    other.remove('open');
    await showNews();
    expect(isOpen()).toBe(true);
  });
});
