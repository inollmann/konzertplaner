// ══════════════════════════════════════════════════════════════════════
// friends.js — Tab „Freunde“: Personen, Freundschaftsanfragen und Feed
//
// Freunde sehen gegenseitig ihre Events (außer den ausgeblendeten). Der Feed
// führt die Events aller Freunde zusammen, jedes Event einmal, mit den
// Freunden, die es in ihrer Liste haben. „Gemeinsam“ zeigt je Freund, wo man
// zusammen war und was ansteht (shared-shows.js). Namen, Titel und Orte stammen von
// anderen Konten und werden nur escaped ausgegeben.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, jsArg, imgUrl, safeUrl, localIso, parseDate, fmtDateShort, fmtDateLong, fmtPrice, eventEarliestDate, eventLatestDate } from './utils.js';
import { openModal, showAlert, showConfirm, switchTab } from './ui.js';
import { apiCall } from './api.js';
import { sharingEnabled, isAdmin } from './access.js';
import { avatarHtml, avatarStackHtml, eventPeople, concertPeople, peopleText } from './avatar.js';
import { loadNotifications } from './notif-sync.js';
import { renderSongs } from './songs.js';
import { icon } from './icons.js';
import { flip, glide } from './motion.js';
import { sharedSummary, sharedWith } from './shared-shows.js';

/** @typedef {import('./access.js').Person} Person */
/** @typedef {{friends: any[], incoming: any[], outgoing: any[], others: any[]}} FriendLists */

const $ = id => document.getElementById(id);
/** Auf breiten Bildschirmen stehen die Personen als Spalte neben dem Feed. */
const WIDE = '(min-width: 900px)';

/** @type {FriendLists} */
let _lists = { friends: [], incoming: [], outgoing: [], others: [] };
let _feed = [];
/** @type {import('./shared-shows.js').SharedShow[]} */
let _shared = [];
/** @type {'upcoming'|'past'|'shared'} */
let _when = 'upcoming';
/** ID des gewählten Freundes, leer = alle. */
let _who = '';
/** Personenbereich am Handy; null = offen, solange es keine Freunde gibt. */
let _peopleOpen = /** @type {boolean|null} */ (null);
let _loading = null;
let _again = false;
let _busy = false;
/** Zuletzt gezeichneter Inhalt je Element. */
const _html = new WeakMap();

// ── Reine Hilfsfunktionen ─────────────────────────────────────────────

/**
 * Feed nach Zeitraum und Freund filtern. Anstehend: frühestes Datum zuerst;
 * vergangen: neuestes zuerst. Ein Event gilt als anstehend, solange sein
 * letzter Termin nicht vorbei ist.
 * @param {any[]} feed
 * @param {{when: 'upcoming'|'past', who?: string, todayIso: string}} opts
 * @returns {any[]}
 */
export function filterFeed(feed, { when, who = '', todayIso }) {
  const past = ev => !!eventLatestDate(ev) && eventLatestDate(ev) < todayIso;
  const out = feed.filter(ev => past(ev) === (when === 'past') && (!who || (ev.friends || []).some(f => f.id === who)));
  const key = ev => (when === 'past' ? eventLatestDate(ev) : eventEarliestDate(ev));
  return out.sort((a, b) => (when === 'past' ? key(b).localeCompare(key(a)) : key(a).localeCompare(key(b))));
}

/**
 * Freunde eines Feed-Events mit ihrem stärksten Status; wer keinen Tag
 * gesetzt hat, steht ohne Status dahinter.
 * @param {any} ev
 * @returns {import('./avatar.js').Attendee[]}
 */
export function feedPeople(ev) {
  const people = eventPeople({ ...ev, requests: [] });
  const known = new Set(people.map(p => p.id));
  return [...people, ...(ev.friends || []).filter(f => !known.has(f.id))];
}

/**
 * Personen fürs Teilen-Fenster: Freunde zuerst, Reihenfolge sonst unverändert.
 * @template {{friend?: boolean}} T
 * @param {T[]} people
 * @returns {{friends: T[], others: T[]}}
 */
export function friendsFirst(people) {
  return { friends: people.filter(p => p.friend), others: people.filter(p => !p.friend) };
}

/**
 * Zeitraum eines Events als Text: „14. Nov. – 2. Dez.“. Nicht HTML-escaped.
 * @param {any} ev
 * @returns {string}
 */
export function feedDates(ev) {
  const first = eventEarliestDate(ev);
  const last = eventLatestDate(ev);
  if (!first) return '';
  return first === last ? fmtDateShort(first, { weekday: true }) : `${fmtDateShort(first)} – ${fmtDateShort(last)}`;
}

/**
 * Ort eines Events: Venue und Stadt, bei Touren die Städte. Nicht HTML-escaped.
 * @param {any} ev
 * @returns {string}
 */
export function feedPlace(ev) {
  if (ev.event_type === 'festival') return [ev.venue, ev.city].filter(Boolean).join(', ');
  const concerts = ev.concerts || [];
  if (concerts.length === 1) return [concerts[0].venue, concerts[0].city].filter(Boolean).join(', ');
  const cities = [...new Set(concerts.map(c => c.city).filter(Boolean))];
  return cities.length > 3 ? `${cities.slice(0, 3).join(', ')} +${cities.length - 3}` : cities.join(', ');
}

const titleOf = ev => (ev.event_type === 'festival' ? ev.name : [].concat(ev.artist || []).join(' + ')) || 'Event';

// ── Laden ─────────────────────────────────────────────────────────────

/** Personen und Feed holen. Läuft schon eine Abfrage, folgt genau eine weitere. */
function load() {
  if (_loading) { _again = true; return _loading; }
  _loading = (async () => {
    try {
      do {
        _again = false;
        const [lists, feed, shared] = await Promise.all([apiCall('/api/friends'), apiCall('/api/friends/feed'), apiCall('/api/friends/shared')]);
        _lists = { friends: [], incoming: [], outgoing: [], others: [], ...lists };
        _feed = Array.isArray(feed) ? feed : [];
        _shared = Array.isArray(shared) ? shared : [];
      } while (_again);
    } finally { _loading = null; }
  })();
  return _loading;
}

/** Tab „Freunde“ laden und zeichnen. */
export async function renderFriends() {
  renderSongs();
  if (!sharingEnabled()) {
    setHtml('friends-people', '');
    setHtml('friends-feed', `<div class="empty-state"><div class="icon">${icon('users')}</div><h3>Keine Freunde im Lokalmodus</h3><p>Freunde gibt es erst, wenn die Anmeldung aktiv ist.</p></div>`);
    return;
  }
  try {
    await load();
  } catch (err) {
    setHtml('friends-feed', `<div class="empty-state"><h3>Nicht geladen</h3><p>${esc(err.message)}</p></div>`);
    return;
  }
  if (_who && !_lists.friends.some(f => f.id === _who)) _who = '';
  draw();
}

/** Nur neu zeichnen, wenn sich etwas geändert hat: sonst gehen Fokus und Scrollstand verloren. */
function setHtml(id, html) {
  const el = $(id);
  if (!el || _html.get(el) === html) return;
  _html.set(el, html);
  el.innerHTML = html;
}

function draw() {
  const scrolled = $('friends-who')?.scrollLeft;
  setHtml('friends-people', peopleHtml());
  const cards = feedHtml(), box = $('friends-feed');
  if (box && _html.get(box) !== cards) {
    flip(box, '.friend-card', card => card.dataset.friendEvent || card.dataset.sharedWith || card.dataset.sharedShow, () => setHtml('friends-feed', cards));
  }
  if (scrolled) $('friends-who')?.scrollTo(scrolled, 0);
  const people = $('friends-people');
  const feed = $('friends-feed');
  if (people) people.onclick = onPeopleClick;
  if (feed) { feed.onclick = onFeedClick; feed.onkeydown = onFeedKey; }
}

// Spalte oder einklappbarer Bereich: beim Wechsel der Breite neu zeichnen.
window.matchMedia?.(WIDE).addEventListener?.('change', () => { if (state.currentTab === 'friends') draw(); });

// ── Personen ──────────────────────────────────────────────────────────

const ACTION_LABEL = {
  accept: `${icon('check')} Annehmen`, decline: 'Ablehnen', withdraw: 'Zurückziehen', remove: 'Entfernen', request: `${icon('plus')} Anfragen`,
};

function actionBtn(action, person, primary = false) {
  return `<button type="button" class="btn-sm${primary ? ' primary' : action === 'remove' ? ' danger' : ''}" data-friend-action="${action}" data-user="${esc(person.id)}"
    aria-label="${esc(`${ACTION_LABEL[action].replace(/<[^>]*>/g, '').trim()}: ${person.name}`)}">${ACTION_LABEL[action]}</button>`;
}

function personRow(person, sub, actions, more = '') {
  return `<div class="acc-row friend-row">
    ${avatarHtml(person, { size: 32, decorative: true })}
    <span class="acc-row-main">${esc(person.name)}${sub ? `<span class="acc-row-sub">${esc(sub)}</span>` : ''}${more}</span>
    <span class="acc-row-actions">${actions}</span>
  </div>`;
}

function section(title, rows) {
  return rows.length ? `<div class="friends-section"><div class="sec-label">${title}</div>${rows.join('')}</div>` : '';
}

const since = (label, iso) => (iso ? `${label} ${fmtDateLong(String(iso).slice(0, 10))}` : '');

/** Was man mit einem Freund gemeinsam hat, führt zu „Gemeinsam“. */
function sharedLink(person) {
  const text = sharedSummary(sharedWith(_shared, person.id, localIso(new Date())));
  return text ? `<button type="button" class="unstyled friend-shared-link" data-shared-with="${esc(person.id)}"
    aria-label="${esc(`Gemeinsame Konzerte mit ${person.name}: ${text}`)}">${esc(text.split(' · ')[0])}${icon('chevron-right')}</button>` : '';
}

function peopleHtml() {
  const { friends, incoming, outgoing, others } = _lists;
  const wide = window.matchMedia?.(WIDE).matches;
  const open = wide || (_peopleOpen ?? !friends.length);
  const body = [
    section('Anfragen an dich', incoming.map(p => personRow(p, since('Angefragt am', p.requested_at), actionBtn('accept', p, true) + actionBtn('decline', p)))),
    section('Deine Anfragen', outgoing.map(p => personRow(p, since('Angefragt am', p.requested_at), actionBtn('withdraw', p)))),
    section('Freunde', friends.map(p => personRow(p, since('Befreundet seit', p.since), actionBtn('remove', p), sharedLink(p)))),
    section('Weitere Personen', others.map(p => personRow(p, '', actionBtn('request', p)))),
  ].join('') || `<p class="acc-hint">Es gibt noch keine anderen Konten.${isAdmin() ? ' Einladen kannst du im Menü unter „Benutzer“.' : ''}</p>`;
  const summary = [`${friends.length} ${friends.length === 1 ? 'Freund' : 'Freunde'}`,
    incoming.length ? `${incoming.length} ${incoming.length === 1 ? 'Anfrage' : 'Anfragen'}` : ''].filter(Boolean).join(' · ');
  const head = `<span class="friends-people-title">Personen</span><span class="friends-people-count">${summary}</span>`;
  return `${wide ? `<div class="friends-people-toggle">${head}</div>` : `<button type="button" class="unstyled friends-people-toggle" aria-expanded="${open}" aria-controls="friends-people-body" data-friends-toggle>
      ${head}${icon(open ? 'arrow-up' : 'arrow-down')}
    </button>`}
    <div class="friends-people-body${open ? '' : ' is-collapsed'}" id="friends-people-body">
      <p class="acc-hint">Freunde sehen gegenseitig ihre Events, außer denen, die im Event als „In Freundschafts-Feed unsichtbar“ markiert sind.</p>
      ${body}
    </div>`;
}

function onPeopleClick(e) {
  const t = /** @type {any} */ (e.target);
  if (t.closest('[data-friends-toggle]')) {
    _peopleOpen = !(_peopleOpen ?? !_lists.friends.length);
    draw();
    $('friends-people').querySelector('[data-friends-toggle]')?.focus();
    return;
  }
  const link = t.closest('[data-shared-with]');
  if (link) { openShared(link.dataset.sharedWith); return; }
  const btn = t.closest('[data-friend-action]');
  if (btn) friendAction(btn.dataset.friendAction, btn.dataset.user);
}

const enc = encodeURIComponent;
const REQUESTS = {
  request: id => apiCall('/api/friends/requests', 'POST', { user_id: id }),
  accept: id => apiCall(`/api/friends/${enc(id)}/accept`, 'POST', {}),
  decline: id => apiCall(`/api/friends/${enc(id)}/decline`, 'POST', {}),
  withdraw: id => apiCall(`/api/friends/${enc(id)}`, 'DELETE'),
  remove: id => apiCall(`/api/friends/${enc(id)}`, 'DELETE'),
};

/** Aktion ausführen, danach Benachrichtigungen und (falls offen) den Tab auf den Serverstand bringen. */
async function run(action) {
  if (_busy) return;
  _busy = true;
  try {
    await action();
  } catch (err) {
    showAlert(err.message, 'Fehler');
  }
  await Promise.allSettled([loadNotifications(), state.currentTab === 'friends' ? renderFriends() : null]);
  _busy = false;
}

/**
 * Freundschaftsanfrage stellen, beantworten, zurückziehen oder die Freundschaft beenden.
 * Beenden nur nach Rückfrage.
 * @param {string} action request | accept | decline | withdraw | remove
 * @param {string} userId
 */
export function friendAction(action, userId) {
  const go = REQUESTS[action];
  if (!go || !userId) return;
  if (action !== 'remove') { run(() => go(userId)); return; }
  const name = _lists.friends.find(p => p.id === userId)?.name || 'dieser Person';
  showConfirm(`Freundschaft mit ${name} beenden? Ihr seht dann gegenseitig eure Events nicht mehr.`,
    () => run(() => go(userId)), 'Freund entfernen');
}

/** Tab „Freunde“ öffnen, z. B. aus einer Benachrichtigung. */
export function openFriendsTab() {
  $('notif-panel')?.classList.remove('open');
  switchTab('friends', $('tab-btn-friends'));
}

// ── Feed ──────────────────────────────────────────────────────────────

/** @param {'upcoming'|'past'|'shared'} when */
export function setFriendsWhen(when) {
  _when = when;
  glide(() => $('friends-feed')?.querySelector('.list-when'), draw);
}

/** @param {string} who ID eines Freundes, leer = alle */
export function setFriendsWho(who) { _who = who; draw(); }

/** Gemeinsame Konzerte mit einem Freund zeigen; am Handy liegen sie unter den Personen. */
function openShared(who) {
  _who = who;
  setFriendsWhen('shared');
  const feed = $('friends-feed');
  if (!window.matchMedia?.(WIDE).matches) feed?.scrollIntoView?.({ block: 'start' });
  feed?.querySelector('.list-when .active')?.focus({ preventScroll: true });
}

function feedControlsHtml() {
  const whenBtn = (key, label) => `<button type="button" class="${_when === key ? 'active' : ''}" aria-pressed="${_when === key}" onclick="setFriendsWhen('${key}')">${label}</button>`;
  const chip = (id, label) => `<button type="button" class="filter-chip${_who === id ? ' active-friend' : ''}" aria-pressed="${_who === id}" onclick="setFriendsWho(${jsArg(id)})">${label}</button>`;
  const chips = _lists.friends.length > 1
    ? `<div class="list-filters" id="friends-who"><div class="filter-bar">${chip('', 'Alle')}${_lists.friends.map(f => chip(f.id, esc(f.name))).join('')}</div></div>` : '';
  return `<div class="list-bar"><div class="list-when" role="group" aria-label="Ansicht">${whenBtn('upcoming', 'Anstehend')}${whenBtn('past', 'Vergangen')}${whenBtn('shared', 'Gemeinsam')}</div></div>${chips}`;
}

function emptyFeedHtml() {
  const [title, text] = !_lists.friends.length
    ? ['Noch keine Freunde', 'Frag andere unter „Personen“ an. Sobald sie annehmen, erscheinen hier ihre Events.']
    : _when === 'past'
      ? ['Keine vergangenen Events', 'Deine Freunde haben hier noch nichts, was schon vorbei ist.']
      : ['Keine anstehenden Events', 'Deine Freunde haben gerade nichts Anstehendes in ihren Listen.'];
  return `<div class="empty-state"><div class="icon">${icon('users')}</div><h3>${title}</h3><p>${text}</p></div>`;
}

function thumbHtml(ev) {
  return ev.poster
    ? `<img class="friend-card-poster" src="${imgUrl(ev.poster)}" alt="" loading="lazy">`
    : `<span class="friend-card-poster is-empty">${icon(ev.event_type === 'festival' ? 'disc' : 'music')}</span>`;
}

function feedCardHtml(ev) {
  const isFest = ev.event_type === 'festival';
  const people = feedPeople(ev);
  const dates = feedDates(ev);
  const place = feedPlace(ev);
  const names = people.map(p => p.name).join(', ');
  const label = [titleOf(ev), dates, place, peopleText(people) || names].filter(Boolean).join(' · ');
  return `<div class="friend-card" role="button" tabindex="0" data-friend-event="${esc(ev.id)}" aria-label="${esc(label)}">
    ${thumbHtml(ev)}
    <div class="friend-card-main">
      <div class="friend-card-head">
        <span class="type-badge ${isFest ? 'festival' : 'tour'}">${isFest ? 'Festival' : 'Tour'}</span>
        ${ev.in_my_list ? '<span class="acc-chip">In deiner Liste</span>' : ''}
      </div>
      <div class="friend-card-title">${esc(titleOf(ev))}</div>
      ${!isFest && ev.tour_name ? `<div class="friend-card-sub">${esc(ev.tour_name)}</div>` : ''}
      <div class="friend-card-meta">
        ${dates ? `<span>${icon('calendar')} ${esc(dates)}</span>` : ''}
        ${place ? `<span>${icon('map-pin')} ${esc(place)}</span>` : ''}
      </div>
      <div class="friend-card-people">${avatarStackHtml(people, { size: 24 })}<span class="friend-card-names">${esc(names)}</span></div>
    </div>
  </div>`;
}

function feedHtml() {
  if (_when === 'shared') return feedControlsHtml() + sharedHtml();
  const list = filterFeed(_feed, { when: _when, who: _who, todayIso: localIso(new Date()) });
  return feedControlsHtml() + (list.length ? `<div class="friends-feed-list">${list.map(feedCardHtml).join('')}</div>` : emptyFeedHtml());
}

// ── Gemeinsam ─────────────────────────────────────────────────────────

/** Eine Karte je Freund oder, bei nur einem oder gewähltem Freund, die Termine mit ihm. */
function sharedHtml() {
  const { friends } = _lists;
  if (!friends.length) return emptyFeedHtml();
  const todayIso = localIso(new Date());
  const one = friends.length === 1 ? friends[0] : friends.find(f => f.id === _who);
  if (one) return sharedShowsHtml(one, sharedWith(_shared, one.id, todayIso));
  return `<div class="friends-feed-list">${friends.map(f => sharedFriendHtml(f, sharedWith(_shared, f.id, todayIso))).join('')}</div>`;
}

function sharedFriendHtml(friend, together) {
  const next = together.sure[0];
  const lines = [
    sharedSummary(together) || 'Noch nichts Gemeinsames',
    next && `Als Nächstes: ${[titleOf(next.ev), fmtDateShort(next.c.date, { weekday: true }), next.c.city].filter(Boolean).join(', ')}`,
  ].filter(Boolean);
  return `<div class="friend-card is-person" role="button" tabindex="0" data-shared-with="${esc(friend.id)}" aria-label="${esc([friend.name, ...lines].join('. '))}">
    ${avatarHtml(friend, { size: 48, decorative: true })}
    <div class="friend-card-main">
      <span class="friend-card-title">${esc(friend.name)}</span>
      ${lines.map(l => `<div class="friend-card-meta">${esc(l)}</div>`).join('')}
    </div>
  </div>`;
}

function sharedShowsHtml(friend, { past, sure, maybe }) {
  const group = (title, list) => (list.length
    ? `<div class="list-month-header"><span>${title}</span><small>${list.length}</small></div>
      <div class="friends-feed-list">${list.map(m => sharedCardHtml(friend, m)).join('')}</div>` : '');
  const years = [...new Set(past.map(m => m.c.date.slice(0, 4)))];
  return group('Steht an', sure) + group('Vielleicht zusammen', maybe)
    + years.map(y => group(`Zusammen erlebt ${y}`, past.filter(m => m.c.date.startsWith(y)))).join('')
    || `<div class="empty-state"><div class="icon">${icon('users')}</div><h3>Noch nichts Gemeinsames</h3>
      <p>Habt ${esc(friend.name)} und du für dasselbe Konzert „Tickets gekauft“ oder „Merkliste“ markiert, steht es hier.</p></div>`;
}

/** Wer dabei ist: bei sicheren Terminen nur weitere Freunde, sonst der Stand von beiden. */
function sharedPeopleText(friend, { kind, ticket, friendTicket, others }) {
  if (kind === 'maybe') {
    if (friendTicket) return `${friend.name} hat Tickets, du hast es auf der Merkliste`;
    return ticket ? `Du hast Tickets, ${friend.name} hat es auf der Merkliste` : 'Bei euch beiden auf der Merkliste';
  }
  const names = _lists.friends.filter(f => others.includes(f.id)).map(f => f.name);
  return names.length ? `Auch dabei: ${names.join(', ')}` : '';
}

function sharedCardHtml(friend, meeting) {
  const { ev, c } = meeting;
  const isFest = ev.event_type === 'festival';
  const year = meeting.kind === 'past';
  const dates = c.end_date && c.end_date !== c.date
    ? `${fmtDateShort(c.date)} – ${fmtDateShort(c.end_date, { year })}` : fmtDateShort(c.date, { weekday: true, year });
  const place = [c.venue, c.city].filter(Boolean).join(', ');
  const people = sharedPeopleText(friend, meeting);
  return `<div class="friend-card" role="button" tabindex="0" data-shared-event="${esc(ev.id)}" data-shared-show="${esc(`${ev.id}/${isFest ? '' : c.id}`)}"
    aria-label="${esc([titleOf(ev), dates, place, people].filter(Boolean).join(' · '))}">
    ${thumbHtml(ev)}
    <div class="friend-card-main">
      <span class="friend-card-title">${esc(titleOf(ev))}</span>
      <div class="friend-card-meta">
        <span>${icon('calendar')} ${esc(dates)}</span>
        ${place ? `<span>${icon('map-pin')} ${esc(place)}</span>` : ''}
      </div>
      ${people ? `<div class="friend-card-meta">${esc(people)}</div>` : ''}
    </div>
  </div>`;
}

const FEED_CARD = '[data-friend-event], [data-shared-with], [data-shared-event]';

function openCard({ dataset }) {
  if (dataset.sharedWith) openShared(dataset.sharedWith);
  else if (dataset.sharedEvent) window.openDetail(dataset.sharedEvent);
  else openFriendEvent(dataset.friendEvent);
}

function onFeedClick(e) {
  const card = /** @type {any} */ (e.target).closest(FEED_CARD);
  if (card) openCard(card);
}

function onFeedKey(e) {
  const card = /** @type {any} */ (e.target).closest?.(FEED_CARD);
  if (!card || e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  openCard(card);
}

/**
 * Event aus dem Feed öffnen: das eigene in der Detailansicht, sonst schreibgeschützt.
 * @param {string} id
 */
export function openFriendEvent(id) {
  const ev = _feed.find(x => x.id === id);
  if (!ev) return;
  if (ev.in_my_list && state.allEvents.some(x => x.id === id)) { window.openDetail(id); return; }
  $('friend-event-title').textContent = titleOf(ev);
  $('friend-event-body').innerHTML = friendEventHtml(ev);
  openModal('friend-event-modal');
}

// ── Schreibgeschützte Ansicht ─────────────────────────────────────────

function termHtml(item, acts, people, festival) {
  const d = parseDate(item.date);
  const link = safeUrl(item.ticket_link);
  return `<div class="friend-term">
    <div class="date-block${festival ? ' festival-date' : ''}">
      <div class="date-day">${d.day}</div><div class="date-month">${d.month}</div><div class="date-year">${d.year}</div>
      ${item.end_date ? `<div class="date-end">${icon('arrow-right')} ${fmtDateShort(item.end_date)}</div>` : ''}
    </div>
    <div class="concert-info">
      <div class="concert-venue">${esc(item.venue) || '–'}</div>
      <div class="concert-city">${icon('map-pin')} ${esc(item.city)}</div>
      ${item.time ? `<div class="concert-time">${icon('clock')} ${esc(item.time)} Uhr</div>` : ''}
      ${acts.length ? `<div class="concert-support-acts">${acts.map(a => `<span class="act-chip">${esc(a)}</span>`).join('')}</div>`
        : item.no_support ? '<div class="concert-support-acts" style="color:var(--muted)">ohne Support</div>' : ''}
      ${item.price || link ? `<div class="friend-term-extra">${item.price ? `<span>${fmtPrice(item.price)}</span>` : ''}${link ? `<a href="${esc(link)}" target="_blank" rel="noopener" class="ticket-link-btn">Ticketlink</a>` : ''}</div>` : ''}
      ${people.length ? `<div class="detail-people-row">${avatarStackHtml(people, { size: 28 })}<span class="detail-people-text">${esc(peopleText(people))}</span></div>` : ''}
    </div>
  </div>`;
}

/**
 * Inhalt der schreibgeschützten Ansicht eines Freundes-Events.
 * @param {any} ev
 * @returns {string}
 */
export function friendEventHtml(ev) {
  const isFest = ev.event_type === 'festival';
  const poster = ev.poster
    ? `<img class="friend-event-poster" src="${imgUrl(ev.poster)}" alt="" onclick="openLightbox(${jsArg(imgUrl(ev.poster))})" title="Poster vergrößern">`
    : '';
  const terms = isFest
    ? termHtml(ev, ev.bands_to_watch || [], concertPeople({ ...ev, requests: [] }), true)
    : (ev.concerts || []).map(c => termHtml(c, c.support_present || [], concertPeople({ ...ev, requests: [] }, c), false)).join('');
  const friends = ev.friends || [];
  return `<div class="friend-event-head">
      ${poster}
      <div>
        <span class="type-badge ${isFest ? 'festival' : 'tour'}">${isFest ? 'Festival' : 'Tour'}</span>
        ${!isFest && ev.tour_name ? `<div class="detail-subtitle">${esc(ev.tour_name)}</div>` : ''}
        ${!isFest && ev.support?.length ? `<div class="detail-support"><span style="color:var(--muted)">Support: </span>${esc(ev.support.join(' · '))}</div>` : ''}
        <div class="acc-row-sub">In der Liste von ${esc(friends.map(f => f.name).join(', ') || 'Freunden')}</div>
      </div>
    </div>
    <div class="friend-terms">${terms}</div>`;
}
