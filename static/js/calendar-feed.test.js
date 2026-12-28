import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openCalendarFeed } from './calendar-feed.js';

const kinds = { tickets: true, watchlist: true, untagged: false };
const $ = key => /** @type {any} */ (document.querySelector(`#calendar-feed [data-calfeed="${key}"]`));
const settle = () => new Promise(resolve => { setTimeout(resolve); });

/** Kleiner Server; `feed` ist sein Stand. */
let feed, calls, fail;
beforeEach(() => {
  feed = { url: null, kinds: null }; calls = []; fail = false;
  document.body.innerHTML = '<div id="calendar-feed"></div>';
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    expect(url).toBe('/api/account/calendar');
    calls.push(method);
    if (fail) return new Response('{"error":"Kaputt"}', { status: 500 });
    if (method === 'POST') feed = { url: `/calendar/neu${calls.length}.ics`, kinds };
    if (method === 'PATCH') feed = { ...feed, kinds: { ...feed.kinds, ...JSON.parse(body) } };
    if (method === 'DELETE') { feed = { url: null, kinds: null }; return new Response('{"ok":true}'); }
    return new Response(JSON.stringify(feed));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('calendar subscription', () => {
  it('creates a link and shows it with the address of the app', async () => {
    await openCalendarFeed();
    $('create').click();
    await settle();
    expect($('url').value).toBe(`${location.origin}/calendar/neu2.ics`);
    expect($('tickets').checked).toBe(true);
    expect($('untagged').checked).toBe(false);
  });

  it('saves the choice and shows the real state after a failure', async () => {
    feed = { url: '/calendar/a.ics', kinds };
    await openCalendarFeed();
    $('untagged').click();
    await settle();
    expect(feed.kinds.untagged).toBe(true);
    fail = true;
    $('tickets').click();
    await settle();
    expect($('tickets').checked).toBe(true);
    expect(document.querySelector('[role="status"]').textContent).toBe('Kaputt');
  });

  it('replaces and removes the link only after a confirmation', async () => {
    feed = { url: '/calendar/a.ics', kinds };
    await openCalendarFeed();
    $('renew').click();
    await settle();
    expect(calls).toEqual(['GET']);
    document.getElementById('confirm-dialog-yes').click();
    await settle();
    expect(feed.url).not.toBe('/calendar/a.ics');
    $('remove').click();
    document.getElementById('confirm-dialog-yes').click();
    await settle();
    expect(feed.url).toBeNull();
    expect($('create')).not.toBeNull();
  });
});
