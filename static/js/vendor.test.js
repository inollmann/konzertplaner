import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const scripts = () => [...document.head.querySelectorAll('script')];
const styles = () => [...document.head.querySelectorAll('link')];
const path = el => new URL(el.src || el.href, 'http://x').pathname;

let vendor;

beforeEach(async () => {
  document.head.innerHTML = '<link rel="preconnect" href="/a"><link rel="stylesheet" href="/static/style.css">';
  delete window.L;
  delete window.THREE;
  vi.resetModules();
  vendor = await import('./vendor.js');
});

describe('loadThree', () => {
  it('bindet das Skript bei mehreren Aufrufen nur einmal ein', async () => {
    const all = Promise.all([vendor.loadThree(), vendor.loadThree()]);
    expect(scripts()).toHaveLength(1);
    window.THREE = {};
    scripts()[0].onload();
    await all;
    await vendor.loadThree();
    expect(scripts()).toHaveLength(1);
  });

  it('versucht es nach einem Fehler erneut', async () => {
    const first = vendor.loadThree();
    scripts()[0].onerror();
    await expect(first).rejects.toThrow('three');
    expect(scripts()).toHaveLength(0);

    const second = vendor.loadThree();
    window.THREE = {};
    scripts()[0].onload();
    await second;
  });

  it('meldet einen Fehler, wenn das Skript sein Global nicht setzt', async () => {
    const load = vendor.loadThree();
    scripts()[0].onload();
    await expect(load).rejects.toThrow();
    expect(scripts()).toHaveLength(0);
  });
});

describe('loadLeaflet', () => {
  it('lädt das CSS vor style.css und wartet auf beide Dateien', async () => {
    let done = false;
    const load = vendor.loadLeaflet().then(() => { done = true; });
    expect(styles().map(path)).toEqual(['/a', expect.stringContaining('leaflet.css'), '/static/style.css']);
    window.L = {};
    scripts()[0].onload();
    await new Promise(r => setTimeout(r));
    expect(done).toBe(false);
    styles()[1].onload();
    await load;
  });

  it('lädt nach einem Fehler nur die fehlende Datei neu', async () => {
    const first = vendor.loadLeaflet();
    window.L = {};
    scripts()[0].onload();
    styles()[1].onerror();
    await expect(first).rejects.toThrow('leaflet.css');

    const second = vendor.loadLeaflet();
    expect(scripts()).toHaveLength(1);
    expect(styles()).toHaveLength(3);
    styles()[1].onload();
    await second;
  });
});

it('alle eingebundenen Dateien liegen im Projekt', () => {
  vendor.loadLeaflet();
  vendor.loadThree();
  for (const el of [...scripts(), styles()[1]]) expect(existsSync('.' + path(el)), path(el)).toBe(true);
});

it('showNotice ersetzt den Inhalt durch reinen Text', () => {
  const el = document.createElement('div');
  el.innerHTML = '<i>alt</i>';
  vendor.showNotice(el, '<b>neu</b>');
  expect(el.textContent).toBe('<b>neu</b>');
});
