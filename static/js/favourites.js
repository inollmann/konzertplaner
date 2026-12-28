// ══════════════════════════════════════════════════════════════════════
// favourites.js — favourites tab: artist cards, Eventim lookups, add modal
//
// Two layout modes, switched at the `min-width: 1000px` breakpoint:
//   • Narrow  — accordion: each card expands inline showing its concerts.
//   • Wide    — master/detail: the list (left) holds full-width clickable
//     cards; selecting one renders its concerts in `#fav-detail` (right).
//
// `state.favCardState` (keyed by artist id) caches per-card open/loading/
// concerts/suggestions/nearby so cards don't refetch on every toggle within
// a 5-minute window. `state.favSelectedId` tracks the wide-mode selection.
//
// The detail body shows two sections: "In deiner Nähe & bevorzugte Städte"
// (concerts within 75 km of the home city OR in a preferred city), then
// "Alle Termine" (every concert chronologically). Distance is computed
// city-centre → city-centre via `haversineKm`; city coordinates are
// looked up and stored by the server (map.js: `knownCities`, `geocodeCity`).
//
// Inline onclick handlers (toggleFavCard, confirmEventimArtist,
// openNotifEventModalEnc, addFavouriteArtist) are exposed on `window` by
// globals.js. One-way import of `openNotifEventModal` from notifications.js
// (no reverse edge).
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, artistKey, parseDate, artistLogoSrc, artistLogoClass, haversineKm, jsArg, safeUrl, imgUrl } from './utils.js';
import { openModal, closeModal, switchTab, showAlert } from './ui.js';
import { reloadCatalogue, apiCall } from './api.js';
import { openNotifEventModal } from './notifications.js';
import { geocodeCity, knownCities } from './map.js';
import { icon } from './icons.js';
import { bandShows } from './band-data.js';
import { expand, flip, resize } from './motion.js';

const FAV_WIDE_BREAKPOINT = 1000;   // px; below this the accordion layout is used
const NEARBY_RADIUS_KM = 75;

let _favSearchTimeout = null;
let _favListWired = false;
/** Stand der gezeichneten Karten und je Karte der Inhalt darin. */
let _drawnCards = '';
/** @type {WeakMap<Element, string>} */
const _drawnBodies = new WeakMap();
let _favDetailWired = false;
let _favResizeT = null;
let _favLayoutWide = _isWideLayout();

/** Whether the wide master/detail layout is currently active. */
function _isWideLayout() {
  const w = /** @type {any} */ (window);
  if (typeof w.matchMedia !== 'function') return false;
  return w.matchMedia(`(min-width: ${FAV_WIDE_BREAKPOINT}px)`).matches;
}

/** Home city (trimmed) from `state.locationSettings`. */
function _homeCity() { return (state.locationSettings.city || '').trim(); }

/**
 * Render the favourites list: empty state when no followed artists,
 * otherwise one card per followed artist. On wide layouts the cards are
 * bare headers (the body lives in `#fav-detail`); on narrow layouts each
 * card carries its own inline `.fav-events-body` (accordion). As long as
 * the artists stay the same, only the changed card is touched, so its body
 * can unfold smoothly. Always re-renders the detail panel afterwards so the
 * two stay in sync.
 */
export async function renderFavourites() {
  const el = document.getElementById('fav-list');
  if (!_favListWired) {
    _favListWired = true;
    el.addEventListener('click', e => {
      const header = e.target.closest('[data-fav-id]');
      if (header) { window.toggleFavCard?.(header.dataset.favId, header.dataset.favName); return; }
      const row = e.target.closest('[data-notif-enc]');
      if (row) { window.openNotifEventModalEnc?.(row.dataset.notifEnc, row.dataset.artistEnc); return; }
    });
    el.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest('[data-notif-enc]');
      if (row) { e.preventDefault(); window.openNotifEventModalEnc?.(row.dataset.notifEnc, row.dataset.artistEnc); }
    });
  }
  const detail = document.getElementById('fav-detail');
  if (detail && !_favDetailWired) {
    _favDetailWired = true;
    detail.addEventListener('click', e => {
      const row = e.target.closest('[data-notif-enc]');
      if (row) { window.openNotifEventModalEnc?.(row.dataset.notifEnc, row.dataset.artistEnc); return; }
    });
    detail.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest('[data-notif-enc]');
      if (row) { e.preventDefault(); window.openNotifEventModalEnc?.(row.dataset.notifEnc, row.dataset.artistEnc); }
    });
  }

  const followed = state.artists.filter(a => a.followed && a.id);
  if (!followed.length) {
    _drawnCards = '';
    el.innerHTML = `<div class="empty-state">
      <div class="icon">${icon('star-filled')}</div><h3>Keine Favoriten</h3>
      <p>Füge Artists über „Artist hinzufügen" hinzu.</p>
    </div>`;
    renderFavDetail();
    return;
  }
  const cards = JSON.stringify([_isWideLayout(), followed]);
  if (cards === _drawnCards && el.children.length === followed.length) {
    followed.forEach((a, i) => updateFavCard(el.children[i], a));
  } else {
    _drawnCards = cards;
    flip(el, '.fav-card', card => card.id, () => { el.innerHTML = followed.map(a => buildFavCard(a)).join(''); });
  }
  renderFavDetail();
}

/** Zustand einer stehenden Karte nachziehen: Auswahl, auf- oder zugeklappt, Inhalt. */
function updateFavCard(card, a) {
  const cs = state.favCardState[a.id] || {};
  const body = card.querySelector('.fav-events-body');
  if (!body) { card.classList.toggle('selected', state.favSelectedId === a.id); return; }
  const wasOpen = card.classList.contains('open'), open = !!cs.open;
  card.classList.toggle('open', open);
  if (!open) {
    if (wasOpen) expand(body, false);
    return;
  }
  const html = favBodyHtml(a, cs);
  const fill = () => {
    if (_drawnBodies.get(body) === html) return;
    _drawnBodies.set(body, html);
    body.innerHTML = html;
  };
  if (wasOpen) { if (_drawnBodies.get(body) !== html) resize(body, fill); } else { fill(); expand(body, true); }
}

/**
 * Build the HTML for a single favourite-artist card. On wide layouts the
 * card is just the header (full-width clickable, `.selected` when active);
 * on narrow layouts it additionally carries the inline accordion body.
 * @param {any} a artist catalogue entry
 * @returns {string}
 */
export function buildFavCard(a) {
  const cs = state.favCardState[a.id] || {};
  const isOpen = !!cs.open;
  const wide = _isWideLayout();
  const selected = wide && state.favSelectedId === a.id;
  const logoSrc = artistLogoSrc(a);
  const logoHtml = logoSrc
    ? `<div class="fav-artist-logo"><img class="${artistLogoClass(a)}" src="${imgUrl(logoSrc)}" alt=""></div>`
    : `<div class="fav-artist-logo">${icon('mic')}</div>`;
  const evimLabel = a.eventim_name
    ? `<div class="fav-artist-meta">Eventim: ${esc(a.eventim_name)}</div>` : '';
  const header = `<button class="unstyled fav-card-header" type="button" data-fav-id="${esc(a.id)}" data-fav-name="${esc(a.eventim_name||a.name)}" style="display:flex;align-items:center;gap:var(--space-8);padding:var(--space-8) var(--space-9)">
      ${logoHtml}
      <div style="flex:1;min-width:0">
        <div class="fav-artist-name">${esc(a.name)}</div>
        ${evimLabel}
      </div>
      <span class="fav-chevron">${icon('chevron-right')}</span>
    </button>`;
  if (wide) {
    return `<div class="fav-card ${selected?'selected':''}" id="fav-card-${esc(a.id)}">${header}</div>`;
  }
  const bodyHtml = isOpen ? favBodyHtml(a, cs) : '';
  return `<div class="fav-card ${isOpen?'open':''}" id="fav-card-${esc(a.id)}">
    ${header}
    <div class="fav-events-body"${isOpen ? '' : ' hidden'}>${bodyHtml}</div>
  </div>`;
}

/**
 * Pure helper: split a list of Eventim concerts into the "nearby" subset —
 * those whose city is one of the preferred cities, the home city, or
 * within `NEARBY_RADIUS_KM` of the home city (city-centre → city-centre).
 * Returns the nearby concerts in chronological order. Pure (no IO) so it
 * is unit-tested directly; `enrichNearby` supplies the geocoded coords.
 * City-name matching is case- and whitespace-insensitive.
 * @param {any[]} concerts
 * @param {string[]} preferred preferred-city names (any case)
 * @param {{lat:number, lon:number}|null} homeCoords
 * @param {Record<string, {lat:number, lon:number}|null>} cityCoordsMap lowercased city → coords
 * @param {string} homeCity home city name (any case; empty when unset)
 * @returns {any[]}
 */
export function computeNearby(concerts, preferred, homeCoords, cityCoordsMap, homeCity) {
  const pref = preferred.map(p => p.trim().toLowerCase()).filter(Boolean);
  const home = (homeCity || '').trim().toLowerCase();
  const out = [];
  for (const c of concerts) {
    const cityLower = (c.city || '').trim().toLowerCase();
    if (!cityLower) continue;
    let near = pref.includes(cityLower);
    if (!near && home && cityLower === home) near = true;
    if (!near && homeCoords) {
      const coords = cityCoordsMap[cityLower];
      if (coords && haversineKm(homeCoords, coords) <= NEARBY_RADIUS_KM) near = true;
    }
    if (near) out.push(c);
  }
  out.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  return out;
}

/**
 * Termine in der Nähe ermitteln: zuerst mit den bekannten Positionen, danach
 * mit jeder weiteren Stadt, die der Server findet. Er sucht nur etwa eine Stadt
 * pro Sekunde. Ohne Position des eigenen Standorts bleibt es bei den Städten,
 * deren Name passt.
 * @param {string} artistId
 */
async function enrichNearby(artistId) {
  const { concerts, loadedAt } = state.favCardState[artistId] || {};
  if (!concerts?.length) return;
  const preferred = (state.locationSettings.preferred || []).map(c => c.trim()).filter(Boolean);
  const homeCity = _homeCity();
  const cities = [...new Set(concerts.map(c => (c.city || '').trim().toLowerCase()).filter(Boolean))];
  const known = homeCity ? await knownCities([homeCity, ...cities]) : {};

  // Die Karte kann inzwischen zugeklappt (neues Objekt) oder neu geladen sein.
  const show = home => {
    const cs = state.favCardState[artistId];
    if (cs?.loadedAt !== loadedAt) return false;
    const before = cs.nearby?.length || 0;
    cs.nearby = computeNearby(concerts, preferred, home, known, homeCity);
    if (cs.nearby.length !== before) renderFavourites();
    return true;
  };
  let home = known[homeCity.toLowerCase()] ?? null;
  if (!show(home) || !homeCity) return;
  try {
    home ??= await geocodeCity(homeCity);
    if (!home) return;
    const wanted = preferred.map(p => p.toLowerCase()); // zählen auch ohne Position
    for (const city of cities.filter(c => !(c in known) && !wanted.includes(c))) {
      known[city] = await geocodeCity(city);
      if (!show(home)) return;
    }
    show(home);
  } catch (e) { console.error('Ortssuche:', e); }
}

/**
 * Build the body content for a card: loading / error / suggestions /
 * two concert sections (nearby first, then all chronologically). Shared
 * by the narrow accordion body and the wide detail panel.
 * @param {any} a artist catalogue entry
 * @param {any} cs card state
 * @returns {string}
 */
export function buildFavConcertsBody(a, cs) {
  if (cs.loading) {
    return `<div class="fav-loading">⏳ Lade Eventim-Events…</div>`;
  }
  if (cs.error) {
    return `<div class="fav-empty">${icon('circle-x')} ${esc(cs.error)}</div>`;
  }
  if (cs.suggestions && cs.suggestions.length) {
    return `<div class="fav-no-match">
      <div style="font-size:12px;color:var(--muted);margin-bottom:8px">
        Artist „${esc(a.name)}" nicht eindeutig auf Eventim gefunden. Ähnliche Treffer:
      </div>
      ${cs.suggestions.map(s => `
        <div class="fav-suggestion">
          <span>${esc(s.name)} <span style="color:var(--muted);font-size:11px">(${esc(s.event_count)} Events)</span></span>
          <button class="btn-sm" onclick="confirmEventimArtist(${jsArg(a.id)},${jsArg(s.name)})">Als Eventim-Artist setzen</button>
        </div>`).join('')}
    </div>`;
  }
  if (cs.concerts && cs.concerts.length) {
    const all = [...cs.concerts].sort((x, y) => (x.date || '').localeCompare(y.date || ''));
    const nearby = cs.nearby && cs.nearby.length
      ? [...cs.nearby].sort((x, y) => (x.date || '').localeCompare(y.date || ''))
      : [];
    let html = '';
    if (nearby.length) {
      html += `<div class="fav-section-title">${icon('map-pin')} Für dich</div>`;
      html += nearby.map(c => _favConcertRow(c, a)).join('');
      html += `<div class="fav-section-title">Alle Termine</div>`;
    }
    html += all.map(c => _favConcertRow(c, a)).join('');
    return html;
  }
  return `<div class="empty-state"><div class="icon">${icon('calendar')}</div><h3>Keine anstehenden Events</h3><p>Dieser Artist hat aktuell keine Termine auf Eventim.</p></div>`;
}

/**
 * One Eventim concert row (date block + venue/city/time + ticket link).
 * The `data-notif-enc` / `data-artist-enc` attrs are decoded by the
 * delegated click listener to open the notif-event modal.
 * @param {any} c concert
 * @param {any} a artist (name used in the modal title)
 * @returns {string}
 */
function _favConcertRow(c, a) {
  const d = parseDate(c.date);
  const cJson = encodeURIComponent(JSON.stringify(c));
  const aJson = encodeURIComponent(JSON.stringify(a.name));
  return `<div class="fav-event-row" role="button" tabindex="0" data-notif-enc="${cJson}" data-artist-enc="${aJson}" aria-label="${esc((c.venue||c.name||'Konzert')+(c.city?', '+c.city:''))}">
    <div class="date-block" style="padding-top:0">
      <div class="date-day" style="font-size:1.5rem">${d.day}</div>
      <div class="date-month">${d.month}</div>
      <div class="date-year">${d.year}</div>
    </div>
    <div class="concert-info">
      <div class="concert-venue">${esc(c.venue||c.name||'–')}</div>
      <div class="concert-city">${icon('map-pin')} ${esc(c.city)}</div>
      ${c.time ? `<div class="concert-time">${icon('clock')} ${esc(c.time)} Uhr</div>` : ''}
    </div>
    <div class="fav-event-actions">
      ${safeUrl(c.link) ? `<a href="${esc(safeUrl(c.link))}" target="_blank" rel="noopener" class="ticket-link-btn" onclick="event.stopPropagation()" style="font-size:11px">${icon('check')}</a>` : ''}
      ${c.inStock ? `<span style="font-size:10px;color:var(--tickets-color)">${icon('check')}</span>` : ''}
    </div>
  </div>`;
}

/** Inhalt einer Karte: Knopf zu den eigenen Abenden, darunter die Termine von Eventim. */
function favBodyHtml(a, cs) {
  const n = bandShows(a.name).length;
  const button = n ? `<button type="button" class="btn-sm fav-history" onclick="openBandCard(${jsArg(a.name)})">${icon('music')} ${n === 1 ? '1 Abend' : `${n} Abende`} mit dieser Band</button>` : '';
  return button + buildFavConcertsBody(a, cs);
}

/**
 * Render the wide-mode detail panel (`#fav-detail`). No-op on narrow
 * layouts (the panel is hidden by CSS and emptied here). Shows a
 * placeholder when no artist is selected, otherwise the artist header
 * plus `buildFavConcertsBody`.
 */
export function renderFavDetail() {
  const el = document.getElementById('fav-detail');
  if (!el) return;
  if (!_isWideLayout()) { el.innerHTML = ''; return; }
  const id = state.favSelectedId;
  const a = id && state.artists.find(x => x.id === id);
  if (!a) {
    el.innerHTML = `<div class="empty-state"><div class="icon">${icon('star')}</div><h3>Artist auswählen</h3><p>Klicke links auf einen Artist, um seine anstehenden Konzerte zu sehen.</p></div>`;
    return;
  }
  const cs = state.favCardState[a.id] || {};
  const logoSrc = artistLogoSrc(a);
  const logoHtml = logoSrc
    ? `<div class="fav-artist-logo"><img class="${artistLogoClass(a)}" src="${imgUrl(logoSrc)}" alt=""></div>`
    : `<div class="fav-artist-logo">${icon('mic')}</div>`;
  const evimLabel = a.eventim_name
    ? `<div class="fav-artist-meta">Eventim: ${esc(a.eventim_name)}</div>` : '';
  el.innerHTML = `<div class="fav-detail-header">
      ${logoHtml}
      <div style="flex:1;min-width:0">
        <div class="fav-artist-name">${esc(a.name)}</div>
        ${evimLabel}
      </div>
    </div>
    <div class="fav-detail-body">${favBodyHtml(a, cs)}</div>`;
}

/**
 * Decode URI-encoded concert/artist params and open the notif event modal.
 * Used by inline onclick in fav cards (params are pre-encoded to survive
 * HTML attribute escaping).
 * @param {string} cEnc URI-encoded concert JSON
 * @param {string} aEnc URI-encoded artist name
 */
export function openNotifEventModalEnc(cEnc, aEnc) {
  openNotifEventModal(JSON.parse(decodeURIComponent(cEnc)), JSON.parse(decodeURIComponent(aEnc)));
}

/**
 * Toggle a favourite card. On wide layouts selects the card (master/
 * detail); on narrow layouts opens/closes the inline accordion body. When
 * opening and the cached concerts are older than 5 minutes (or never
 * loaded), triggers a fresh Eventim lookup; otherwise just flips the
 * flag and re-renders.
 * @param {string} artistId
 * @param {string} eventimName
 */
export async function toggleFavCard(artistId, eventimName) {
  if (_isWideLayout()) return selectFavCard(artistId, eventimName);
  const cs = state.favCardState[artistId] || {};
  if (cs.open) { state.favCardState[artistId] = {...cs, open:false}; renderFavourites(); return; }
  const now = Date.now();
  if (cs.concerts !== undefined && cs.loadedAt && (now - cs.loadedAt) < 5*60*1000) {
    state.favCardState[artistId] = {...cs, open:true}; renderFavourites(); return;
  }
  state.favCardState[artistId] = {open:true, loading:true};
  renderFavourites();
  await loadFavArtistEvents(artistId, eventimName);
}

/**
 * Select a card in wide master/detail mode: mark it selected, render the
 * list + detail immediately, and fetch events when the cache is stale.
 * @param {string} artistId
 * @param {string} eventimName
 */
export async function selectFavCard(artistId, eventimName) {
  state.favSelectedId = artistId;
  const cs = state.favCardState[artistId] || {};
  const now = Date.now();
  state.favCardState[artistId] = {...cs, open:true};
  renderFavourites();
  if (cs.concerts !== undefined && cs.loadedAt && (now - cs.loadedAt) < 5*60*1000) {
    return;
  }
  state.favCardState[artistId] = {...cs, open:true, loading:true};
  renderFavourites();
  await loadFavArtistEvents(artistId, eventimName);
}

/**
 * Fetch Eventim artist-search results, resolve to an exact name match,
 * then fetch that artist's upcoming concerts and store them in
 * `state.favCardState`. When no exact match exists, store up to 5
 * suggestions for the user to disambiguate. After concerts arrive, the
 * nearby subset is computed asynchronously (progressive: the "Alle
 * Termine" section renders first, nearby fills in).
 * @param {string} artistId
 * @param {string} searchName
 */
export async function loadFavArtistEvents(artistId, searchName) {
  try {
    const r = await fetch(`/api/eventim/artist-search?q=${encodeURIComponent(searchName)}&top=8`);
    const data = await r.json();
    if (data.error) throw new Error(data.error);
    const exactMatch = (data.artists||[]).find(a=>a.name.toLowerCase()===searchName.toLowerCase());
    if (!exactMatch && (data.artists||[]).length > 0) {
      state.favCardState[artistId] = {open:true, loading:false, loadedAt:Date.now(), suggestions:data.artists.slice(0,5)};
      renderFavourites(); return;
    }
    const confirmedName = exactMatch ? exactMatch.name : searchName;
    const r2 = await fetch(`/api/eventim/artist-events?name=${encodeURIComponent(confirmedName)}`);
    const d2 = await r2.json();
    if (d2.error) throw new Error(d2.error);
    state.favCardState[artistId] = {open:true, loading:false, loadedAt:Date.now(), concerts:d2.concerts||[], confirmedName};
    renderFavourites();
    await enrichNearby(artistId);
  } catch(err) {
    state.favCardState[artistId] = {open:true, loading:false, error:err.message};
    renderFavourites();
  }
}

/**
 * Persist `eventim_name` on the artist (PUT /api/artists/:id), reload the
 * catalogue, then re-fetch that artist's Eventim events.
 * @param {string} artistId
 * @param {string} eventimName
 */
export async function confirmEventimArtist(artistId, eventimName) {
  try {
    await apiCall('/api/artists/' + encodeURIComponent(artistId), 'PUT', { eventim_name: eventimName });
    await reloadCatalogue();
  } catch (err) { showAlert(err.message, 'Fehler'); return; }
  state.favCardState[artistId] = {open:true, loading:true};
  renderFavourites();
  await loadFavArtistEvents(artistId, eventimName);
}

/**
 * Open the "Artist hinzufügen" modal, clearing the search field and
 * focusing it for immediate typing.
 */
export function openAddFavouriteModal() {
  document.getElementById('fav-search-input').value = '';
  document.getElementById('fav-search-results').innerHTML = '';
  openModal('add-fav-modal');
  setTimeout(()=>document.getElementById('fav-search-input').focus(), 100);
}

/**
 * Suchfeld im Dialog: Treffer aus der eigenen Artist-Liste erscheinen sofort,
 * die von Eventim nach kurzer Tipppause.
 */
export function onFavSearchInput() {
  const q = document.getElementById('fav-search-input').value.trim();
  clearTimeout(_favSearchTimeout);
  if (q.length < 2) { document.getElementById('fav-search-results').innerHTML = ''; return; }
  renderFavResults(q, { loading: true });
  _favSearchTimeout = setTimeout(() => doFavSearch(q), 400);
}

/**
 * Suchtreffer zusammenführen: zuerst Artists aus der Liste, dann was es nur bei
 * Eventim gibt. `canCreate`: Kein Treffer heißt genau so wie die Eingabe.
 * @param {string} q
 * @param {import('./state.js').Artist[]} artists
 * @param {{name: string, event_count: number}[]} eventim
 */
export function mergeArtistResults(q, artists, eventim) {
  const key = artistKey(q);
  const byKey = new Map(eventim.map(e => [artistKey(e.name), e]));
  const local = artists
    .filter(a => artistKey(a.name).includes(key) || artistKey(a.eventim_name).includes(key))
    .sort((a, b) => Number(artistKey(b.name).startsWith(key)) - Number(artistKey(a.name).startsWith(key)))
    .slice(0, 8)
    .map(a => ({ name: a.name, followed: !!a.followed, eventim: byKey.get(artistKey(a.eventim_name || a.name)) || null }));
  const known = new Set(artists.flatMap(a => [artistKey(a.name), artistKey(a.eventim_name)]));
  const remote = eventim.filter(e => !known.has(artistKey(e.name)));
  return { local, remote, canCreate: !known.has(key) && !byKey.has(key) };
}

/** @param {string} q @param {{eventim?: any[], loading?: boolean, error?: string}} [opts] */
function renderFavResults(q, { eventim = [], loading = false, error = '' } = {}) {
  const { local, remote, canCreate } = mergeArtistResults(q, state.artists, eventim);
  const events = e => (e ? `${esc(e.event_count)} anstehende Events bei Eventim` : '');
  const row = (name, sub, action) => `<div class="fav-suggestion" style="padding:10px 0">
      <div style="min-width:0"><div style="font-size:14px;overflow-wrap:anywhere">${esc(name)}</div>
        ${sub ? `<div style="font-size:11px;color:var(--muted)">${sub}</div>` : ''}</div>${action}</div>`;
  const follow = (name, eventimName) =>
    `<button class="btn-sm" onclick="addFavouriteArtist(${jsArg(name)},${jsArg(eventimName)})">${icon('star')} Folgen</button>`;
  const group = (title, rows) => (rows ? `<div class="fav-result-title">${title}</div>${rows}` : '');
  document.getElementById('fav-search-results').innerHTML =
    group('Aus der Artist-Liste', local.map(a => row(a.name, events(a.eventim),
      a.followed ? `<span class="fav-result-done">${icon('star-filled')} Favorit</span>` : follow(a.name, a.eventim?.name || ''))).join(''))
    + group('Bei Eventim', remote.map(e => row(e.name, events(e), follow(e.name, e.name))).join(''))
    + (loading ? '<div class="fav-loading">Suche auf Eventim…</div>' : '')
    + (error ? `<div class="fav-empty">Eventim ist gerade nicht erreichbar (${esc(error)}).</div>` : '')
    + (!loading && canCreate ? group('Nicht dabei?', row(`„${q}“`, 'Neu anlegen, danach kannst du Logo und Foto hinzufügen',
      `<button class="btn-sm" onclick="addFavouriteArtist(${jsArg(q)},'')">${icon('plus')} Anlegen</button>`)) : '');
}

/**
 * Eventim nach `q` durchsuchen und die Trefferliste ergänzen. Antworten auf
 * eine inzwischen geänderte Eingabe werden verworfen.
 * @param {string} q
 */
export async function doFavSearch(q) {
  const current = () => document.getElementById('fav-search-input').value.trim() === q;
  try {
    const r = await fetch(`/api/eventim/artist-search?q=${encodeURIComponent(q)}`);
    const data = await r.json();
    if (data.error) throw new Error(data.error);
    if (current()) renderFavResults(q, { eventim: data.artists || [] });
  } catch (err) {
    if (current()) renderFavResults(q, { error: err.message });
  }
}

/**
 * Artist zu den Favoriten hinzufügen. Gab es ihn noch nicht in der Liste,
 * öffnet sich seine Karte, um Logo und Foto zu ergänzen.
 * @param {string} name
 * @param {string} [eventimName] leer, wenn es keinen Treffer bei Eventim gibt
 */
export async function addFavouriteArtist(name, eventimName = '') {
  const key = artistKey(name);
  const known = state.artists.find(a => artistKey(a.name) === key || artistKey(a.eventim_name) === key);
  const link = eventimName ? { eventim_name: eventimName } : {};
  let added = null;
  try {
    if (known?.id) await apiCall('/api/artists/' + encodeURIComponent(known.id), 'PUT', { followed: true, ...link });
    else {
      const saved = await apiCall('/api/artists', 'POST', { name, followed: true, ...link });
      // Der Server kann eine andere Schreibweise einem vorhandenen Artist zuordnen.
      if (!known && !state.artists.some(a => a.id === saved.id)) added = saved;
    }
    await reloadCatalogue();
  } catch (err) { showAlert(err.message, 'Fehler'); return; }
  closeModal('add-fav-modal');
  const favTab = /** @type {HTMLElement | null} */ (document.querySelector('.tab[onclick*="favourites"]'));
  if (favTab) switchTab('favourites', favTab);
  window.dispatchEvent(new CustomEvent('datachange')); // Hervorhebung in Lineups
  if (added) window.openArtistDetail?.(state.artists.find(a => a.id === added.id) || added);
}

// Re-render when the layout mode flips so the accordion/detail switch is
// clean. Only matters while the favourites tab is visible.
window.addEventListener('resize', () => {
  clearTimeout(_favResizeT);
  _favResizeT = setTimeout(() => {
    const now = _isWideLayout();
    if (now !== _favLayoutWide) {
      _favLayoutWide = now;
      if (state.currentTab === 'favourites') renderFavourites();
    }
  }, 150);
});
