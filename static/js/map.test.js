// Karte mit einem nachgebildeten Leaflet und Server: Reihenfolge der Suche,
// Abbruch, Filter, Setzen, Verschieben und Löschen von Hand.

vi.mock('./vendor.js', () => ({ loadLeaflet: vi.fn(async () => {}), showNotice: vi.fn() }));

import { state } from './state.js';

const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** Positionen im „Katalog“ des Servers nach Venue. */
let venues, requests, searchAnswer, broken, map, leafletMarkers;

function fakeLeaflet() {
  leafletMarkers = [];
  const evented = () => {
    const handlers = {};
    return {
      on(type, fn, ctx) { (handlers[type] ||= []).push([fn, ctx]); return this; },
      off(type, fn) { handlers[type] = (handlers[type] || []).filter(([f]) => f !== fn); return this; },
      fire(type, e) { (handlers[type] || []).forEach(([fn, ctx]) => fn.call(ctx, e)); },
    };
  };
  const latLng = pos => {
    const [lat, lng] = Array.isArray(pos) ? pos : [pos.lat, pos.lng];
    return { lat, lng, wrap: () => ({ lat, lng: ((lng + 540) % 360) - 180 }) };
  };
  map = {
    ...evented(),
    setView: vi.fn(function () { return this; }), fitBounds: vi.fn(), invalidateSize: vi.fn(),
    getCenter: () => ({ lat: 51, lng: 10 }),
  };
  return {
    map: () => map,
    tileLayer: () => ({ addTo: () => {} }),
    divIcon: o => o,
    featureGroup: () => ({ getBounds: () => ({ pad: () => 'bounds' }) }),
    marker: (pos, options = {}) => {
      const m = {
        ...evented(), pos: latLng(pos), icon: options.icon, popup: null,
        dragging: { enable: vi.fn(), disable: vi.fn() },
        addTo() { leafletMarkers.push(m); return m; },
        remove() { leafletMarkers = leafletMarkers.filter(x => x !== m); },
        setIcon(i) { m.icon = i; }, setLatLng(p) { m.pos = latLng(p); return m; }, getLatLng: () => m.pos,
        bindPopup(html) { m.popup = html; return m; }, unbindPopup() { m.popup = null; return m; },
        setPopupContent(html) { m.popup = html; return m; }, openPopup: vi.fn(() => m),
      };
      return m;
    },
  };
}

async function server(url, init = {}) {
  const method = init.method || 'GET', body = init.body && JSON.parse(init.body);
  requests.push(`${method} ${url}`);
  if (broken) return json({ error: 'kaputt' }, 500);
  if (url === '/api/venue-locations') {
    return json(Object.entries(venues).map(([venue, v]) => ({ venue, city: 'Köln', id: venue, ...v })));
  }
  if (url === '/api/city-locations') return json({ köln: { lat: 50.9, lon: 6.9 } });
  if (url === '/api/venues-catalogue') { venues[body.name] = unknown(); return json({ id: body.name }); }
  const [, name, action] = url.match(/^\/api\/venues-catalogue\/(.+)\/(\w+)$/) || [];
  if (action === 'locate') return searchAnswer(decodeURIComponent(name));
  if (action === 'location') {
    venues[name] = method === 'PUT' ? { ...body, search: false } : { lat: null, lon: null, search: false };
    return json(venues[name]);
  }
  throw new Error(url);
}

const unknown = () => ({ lat: null, lon: null, search: true });
const at = (lat, lon) => ({ lat, lon, search: false });
const tour = (id, tags, ...names) => ({
  id, event_type: 'tour', artist: ['Band'],
  concerts: names.map((venue, i) => ({ id: `${id}${i}`, venue, city: 'Köln', date: '2020-01-01', tags })),
});
const counts = () => leafletMarkers.map(m => m.icon.html.match(/<span>(\d+)/)[1]);
const unrecognized = () => [...document.querySelectorAll('.unrecognized-info span:first-child')].map(e => e.textContent);
const status = () => document.getElementById('map-status')?.textContent;
const searches = () => requests.filter(r => r.endsWith('/locate')).length;

let mod;
beforeEach(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div id="map"></div><div id="map-legend"></div>
    <div id="unrecognized-venues"><div id="unrecognized-venues-list"></div></div>`;
  venues = {}; requests = []; broken = false;
  searchAnswer = name => { venues[name] = at(1, name.length); return json(venues[name]); };
  vi.stubGlobal('L', fakeLeaflet());
  vi.stubGlobal('fetch', vi.fn(server));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(state, { currentTab: 'map', dateFilter: 'both', eventTypeFilter: 'both', allEvents: [], authEnabled: false });
  state.activeFilters.clear();
  vi.resetModules();
  // state.js wurde mit zurückgesetzt: dieselben Daten in das neue Modul legen.
  Object.assign((await import('./state.js')).state, state);
  mod = await import('./map.js');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const setState = async values => Object.assign((await import('./state.js')).state, values);

describe('Suche', () => {
  it('zeichnet Bekanntes sofort und sucht den Rest nacheinander', async () => {
    venues = { A: at(50, 7), Bb: unknown(), Ccc: unknown(), Weg: at(null, null) };
    await setState({ allEvents: [tour('t', [], 'A', 'A', 'Bb', 'Ccc', 'Weg')] });
    const answers = [];
    searchAnswer = name => new Promise(resolve => {
      answers.push(() => { venues[name] = at(1, name.length); resolve(json(venues[name])); });
    });
    mod.initMap();
    await flush();
    expect(counts()).toEqual(['2']);
    expect(unrecognized()).toEqual(['Weg']);
    expect(status()).toBe('Suche noch 2 Orte …');
    expect(answers).toHaveLength(1);
    answers[0]();
    await flush();
    expect(counts()).toEqual(['2', '1']);
    expect(status()).toBe('Suche noch einen Ort …');
    answers[1]();
    await flush();
    expect(counts()).toEqual(['2', '1', '1']);
    expect(status()).toBe('');
    expect(requests.filter(r => r.includes('locations'))).toHaveLength(1);
  });

  it('hört auf, wenn der Tab verlassen wird, und macht beim Öffnen weiter', async () => {
    venues = { A: unknown(), Bb: unknown() };
    await setState({ allEvents: [tour('t', [], 'A', 'Bb')] });
    let answer;
    searchAnswer = name => new Promise(r => { answer = () => { venues[name] = at(1, name.length); r(json(venues[name])); }; });
    mod.initMap();
    await flush();
    await setState({ currentTab: 'list' });
    answer();
    await flush();
    expect(searches()).toBe(1);
    await setState({ currentTab: 'map' });
    mod.initMap();
    await flush();
    expect(searches()).toBe(2);
    expect(leafletMarkers).toHaveLength(1); // der schon gefundene bleibt stehen
    answer();
    await flush();
    expect(leafletMarkers).toHaveLength(2);
  });

  it('nennt Orte unbekannt, wenn die Suche nichts findet', async () => {
    venues = { A: unknown() };
    await setState({ allEvents: [tour('t', [], 'A')] });
    searchAnswer = () => json(at(null, null));
    mod.initMap();
    await flush();
    expect(unrecognized()).toEqual(['A']);
  });

  it('bricht bei einem Fehler ab und wartet bei Andrang', async () => {
    venues = { A: unknown(), Bb: unknown() };
    await setState({ allEvents: [tour('t', [], 'A', 'Bb')] });
    let busy = true;
    searchAnswer = () => (busy ? json({ error: 'voll' }, 429) : json({ error: 'weg' }, 502));
    mod.initMap();
    await flush();
    expect(searches()).toBe(1);
    busy = false;
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expect(searches()).toBe(2);
    expect(unrecognized()).toEqual(['A', 'Bb']);
    expect(status()).toContain('später');
  });

  it('legt einen Ort an, der im Katalog fehlt', async () => {
    await setState({ allEvents: [{ id: 'f', event_type: 'festival', name: 'F', venue: 'Wiese', city: 'Köln', date: '2020-01-01' }] });
    mod.initMap();
    await flush();
    expect(requests).toEqual(['GET /api/venue-locations', 'POST /api/venues-catalogue', 'POST /api/venues-catalogue/Wiese/locate']);
    expect(leafletMarkers[0].icon.html).toContain('festival');
  });
});

it('zeigt beim erneuten Öffnen die Orte der aktuellen Filter', async () => {
  venues = { A: at(1, 1), B: at(2, 2) };
  await setState({ allEvents: [tour('a', ['tickets'], 'A'), tour('b', [], 'B')], activeFilters: new Set(['tickets']) });
  mod.initMap();
  await flush();
  expect(leafletMarkers).toHaveLength(1);
  await setState({ activeFilters: new Set() });
  mod.resetMap();
  await flush();
  expect(leafletMarkers).toHaveLength(2);
  await setState({ activeFilters: new Set(['tickets']) }); // Tab verlassen und zurück
  mod.initMap();
  await flush();
  expect(leafletMarkers).toHaveLength(1);
  const [marker] = leafletMarkers, fits = map.fitBounds.mock.calls.length;
  mod.initMap(); // nichts geändert: Marker und Ausschnitt bleiben
  await flush();
  expect(leafletMarkers[0]).toBe(marker);
  expect(map.fitBounds.mock.calls).toHaveLength(fits);
});

it('fasst Orte an derselben Stelle zusammen und escapet Namen', async () => {
  venues = { A: at(1, 1), '<b>': at(1, 1) };
  await setState({ allEvents: [tour('a', [], 'A', '<b>')] });
  mod.initMap();
  await flush();
  expect(counts()).toEqual(['2']);
  venues.A = at(9, 9);
  mod.initMap();
  await flush();
  expect(counts()).toEqual(['1', '1']);
  expect(leafletMarkers[1].popup).toContain('&lt;b&gt;');
});

describe('von Hand', () => {
  it('setzt einen unbekannten Ort, ausgehend von der Stadt', async () => {
    venues = { A: at(null, null) };
    await setState({ allEvents: [tour('a', [], 'A')] });
    mod.initMap();
    await flush();
    mod.addUnrecognizedVenueMarker('A', 'Köln');
    await flush();
    expect(leafletMarkers[0].pos).toMatchObject({ lat: 50.9, lng: 6.9 });
    map.fire('click', { latlng: { lat: 50, lng: 367 } }); // eine Welt weiter rechts
    mod.saveUnrecognizedVenueMarker();
    await flush();
    expect(venues.A).toMatchObject({ lat: 50, lon: 7 });
    expect(counts()).toEqual(['1']);
    expect(unrecognized()).toEqual([]);
  });

  it('verschiebt, und ein Fehler verwirft die neue Stelle nicht', async () => {
    venues = { A: at(1, 1) };
    await setState({ allEvents: [tour('a', [], 'A')] });
    mod.initMap();
    await flush();
    mod.editVenueMarker(null, 'A', 'Köln');
    leafletMarkers[0].setLatLng([5, 6]);
    leafletMarkers[0].fire('dragend', { target: {} });
    expect(leafletMarkers[0].openPopup).toHaveBeenLastCalledWith(); // nicht mit dem Ereignis als Position
    broken = true;
    await mod.saveEditedVenueMarker();
    broken = false;
    expect(venues.A).toMatchObject({ lat: 1 });
    await mod.saveEditedVenueMarker();
    expect(venues.A).toMatchObject({ lat: 5, lon: 6 });
    expect(leafletMarkers).toHaveLength(1);
  });

  it('löscht erst nach Rückfrage', async () => {
    venues = { A: at(1, 1) };
    await setState({ allEvents: [tour('a', [], 'A')] });
    mod.initMap();
    await flush();
    mod.deleteVenueMarker('A', 'Köln');
    expect(requests).toHaveLength(1);
    document.getElementById('confirm-dialog-yes').click();
    await flush();
    expect(leafletMarkers).toHaveLength(0);
    expect(unrecognized()).toEqual(['A']);
    expect(searches()).toBe(0);
  });
});

it('meldet, wenn Leaflet fehlt, und versucht es beim nächsten Mal erneut', async () => {
  const vendor = await import('./vendor.js');
  vendor.loadLeaflet.mockRejectedValueOnce(new Error('offline'));
  await mod.initMap();
  expect(vendor.showNotice).toHaveBeenCalled();
  mod.initMap();
  await flush();
  expect(requests).toEqual([]); // keine Orte, keine Anfrage
  expect(map.invalidateSize).toHaveBeenCalled();
});

describe('Städte', () => {
  it('sucht nur Unbekanntes und merkt es sich', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push([url, JSON.parse(init.body)]);
      return url.endsWith('/locate') ? json(null) : json({ köln: { lat: 1, lon: 2 } });
    }));
    expect(await mod.knownCities(['Köln', 'köln ', 'Xyz', ''])).toEqual({ köln: { lat: 1, lon: 2 } });
    expect(await mod.geocodeCity('Köln')).toEqual({ lat: 1, lon: 2 });
    expect(await mod.geocodeCity('Xyz')).toBeNull();
    expect(await mod.geocodeCity('xyz')).toBeNull();
    expect(calls).toEqual([
      ['/api/city-locations', { cities: ['köln', 'xyz'] }],
      ['/api/city-locations', { cities: ['xyz'] }],
      ['/api/city-locations/locate', { city: 'Xyz' }],
    ]);
  });
});
