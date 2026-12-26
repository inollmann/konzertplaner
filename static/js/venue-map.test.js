import { beforeEach, describe, expect, it, vi } from 'vitest';

let mod;
beforeEach(async () => {
  vi.resetModules();
  mod = await import('./venue-map.js');
  // Inline-Handler laufen im Fenster von jsdom, nicht in dem von Vitest.
  Object.assign(/** @type {any} */ (globalThis).jsdom.window, { showVenueMap: mod.showVenueMap, zoomVenueMap: mod.zoomVenueMap });
});

/** Karte in einer Karte mit eigenem Klick, wie in der Liste. */
function mount(venue, city, zoom) {
  const outer = vi.fn();
  document.body.innerHTML = `<div id="outer">${mod.venueMapHtml(venue, city, zoom)}</div>`;
  document.getElementById('outer').addEventListener('click', outer);
  return outer;
}
const frame = () => document.querySelector('iframe');
const buttons = () => /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('.venue-map-zoom')]);

describe('venueMapHtml', () => {
  it('returns empty string for a falsy venue', () => {
    expect(mod.venueMapHtml(null, 'Berlin')).toBe('');
  });
  it('loads nothing from Google before the click', () => {
    mount('Arena', 'Berlin');
    expect(document.querySelector('iframe, img, script')).toBeNull();
    expect(document.querySelector('.venue-map-ph').textContent).toContain('Google Maps');
    expect(document.querySelector('a').href).toBe('https://www.google.com/maps/search/?api=1&query=Arena%2C%20Berlin');
  });
  it('shows the map after the click and keeps the focus nearby', () => {
    const outer = mount('Arena', 'Berlin', 12);
    document.querySelector('button').click();
    expect(frame().src).toContain('https://maps.google.com/maps?q=Arena%2C%20Berlin&t=&z=12&');
    expect(document.querySelector('.venue-map-ph')).toBeNull();
    expect(document.activeElement).toBe(buttons()[0]);
    expect(outer).not.toHaveBeenCalled();
  });
  it('shows later maps directly', () => {
    mount('Arena', 'Berlin');
    document.querySelector('button').click();
    mount('Palladium', 'Köln');
    expect(frame().src).toContain('q=Palladium%2C%20K%C3%B6ln');
  });
  it('zooms within the limits', () => {
    const outer = mount('Arena', 'Berlin', 19);
    document.querySelector('button').click();
    const [out, closer] = buttons();
    closer.click();
    closer.click();
    expect(frame().src).toContain('&z=20&');
    for (let i = 0; i < 30; i++) out.click();
    expect(frame().src).toContain('&z=3&');
    expect(outer).not.toHaveBeenCalled();
  });
  it('keeps names out of the markup', () => {
    mount(`"><img src=x onerror=alert(1)>'&z=1`, `K'ö"ln`);
    document.querySelector('button').click();
    expect(document.querySelector('img')).toBeNull();
    expect(new URL(frame().src).searchParams.get('q')).toBe(`"><img src=x onerror=alert(1)>'&z=1, K'ö"ln`);
    expect(new URL(frame().src).searchParams.get('z')).toBe('15');
  });
});
