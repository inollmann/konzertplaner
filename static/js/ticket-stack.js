// ══════════════════════════════════════════════════════════════════════
// ticket-stack.js — die Ticketsammlung als Stapel zum Durchblättern
//
// Vollbild als `<dialog>`. Geblättert wird mit normalem Scrollen (Scroll-Snap),
// damit Wischen, Mausrad und Schwung wie gewohnt gehen: Die Tickets liegen in
// einer klebenden Bühne, ihre Lage folgt aus der Scrollposition.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, fmtDateLong, isDone, localIso, pipColor, ratedConcert } from './utils.js';
import { icon } from './icons.js';
import { ratedActs } from './ratings.js';
import { ownTickets, ticketFileUrl } from './ticket-offline.js';

/** So viele Tickets sind unter dem obersten zu sehen. */
const DEPTH = 4;
const MAX_ACTS = 3;

/** @typedef {{file: any, ticket: import('./ticket-offline.js').OwnTicket}} StackItem */

/** @type {any} */ let _dialog = null;
/** @type {StackItem[]} */ let _items = [];
let _index = -1;
/** Scrollweg von einem Ticket zum nächsten. */
let _step = 1;

const find = sel => _dialog.querySelector(sel);

/** Alle Ticketfotos, das neueste Konzert zuerst. @param {any[]} events @returns {StackItem[]} */
export function stackItems(events) {
  return ownTickets(events).reverse()
    .flatMap(ticket => ticket.files.filter(f => f.kind === 'photo').map(file => ({ file, ticket })));
}

/**
 * Lage eines Tickets im Stapel. `depth` 0 liegt oben, 1 darunter; unter 0 ist es
 * schon weggeblättert.
 * @param {number} depth @param {number} i bestimmt, wie schief es liegt
 */
export function cardPose(depth, i) {
  const tilt = ((i * 47) % 7 - 3) * 0.9;
  if (depth < -1 || depth > DEPTH + 1) return null;
  if (depth < 0) return { y: depth * 115, shift: 0, scale: 1, rotate: depth * 7, opacity: 1 };
  return { y: 0, shift: depth * 22, scale: 1 - depth * 0.045, rotate: tilt * Math.min(1, depth), opacity: Math.min(1, DEPTH + 1 - depth) };
}

/** Bewertungen, sofern sie zu genau diesem Termin gehören. @param {StackItem['ticket']} t */
function ratingsHtml(t) {
  const ev = state.allEvents.find(e => e.id === t.eventId), today = localIso(new Date());
  if (!ev) return '';
  const c = t.concertId ? ev.concerts.find(x => x.id === t.concertId) : ev;
  if (!c || !isDone(c, today) || (t.concertId && ratedConcert(ev.concerts, today) !== c)) return '';
  const acts = ratedActs(ev).sort((a, b) => b.rating - a.rating);
  return acts.slice(0, MAX_ACTS).map(({ act, rating }) =>
    `<span class="ts-act">${esc(act)} <b style="background:${pipColor(rating, rating)}" aria-label="${rating} von 10">${rating}</b></span>`).join('');
}

/** @param {StackItem} item @param {number} i @param {number} count */
export function captionHtml({ ticket: t }, i, count) {
  return `<h3>${esc(t.title)}</h3>
    <p>${esc([t.date ? fmtDateLong(t.date) : '', t.venue, t.city].filter(Boolean).join(' · '))}</p>
    <div class="ts-acts">${ratingsHtml(t)}</div>
    <small>${i + 1} von ${count}</small>`;
}

/** Tickets passend zur Scrollposition legen. */
function layout() {
  const pos = find('.ts-scroll').scrollTop / _step;
  _dialog.querySelectorAll('.ts-card').forEach((card, i) => {
    const pose = cardPose(i - pos, i);
    card.style.visibility = pose ? '' : 'hidden';
    if (!pose) return;
    const img = card.querySelector('img');
    if (!img.src) img.src = ticketFileUrl(_items[i].file.id);
    card.style.transform = `translateY(calc(${pose.y}% + ${pose.shift}px)) scale(${pose.scale}) rotate(${pose.rotate}deg)`;
    card.style.opacity = String(pose.opacity);
  });
  const top = Math.max(0, Math.min(_items.length - 1, Math.round(pos)));
  if (top !== _index) setTop(top);
}

function setTop(i) {
  _index = i;
  find('.ts-caption').innerHTML = captionHtml(_items[i], i, _items.length);
  _dialog.querySelectorAll('.ts-card').forEach((card, n) => { card.tabIndex = n === i ? 0 : -1; card.inert = n !== i; });
  find('[data-ts="prev"]').disabled = i === 0;
  find('[data-ts="next"]').disabled = i === _items.length - 1;
}

/** @param {number} i @param {ScrollBehavior} [behavior] */
function goTo(i, behavior = 'smooth') {
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const top = Math.max(0, Math.min(i, _items.length - 1)) * _step;
  find('.ts-scroll').scrollTo?.({ top, behavior: calm ? 'instant' : behavior });
}

/** Stützstellen zum Einrasten; hängen an der Höhe des Fensters. */
function measure() {
  const { clientHeight } = find('.ts-scroll');
  _step = Math.max(1, clientHeight * 0.55);
  find('.ts-snaps').innerHTML = _items.map((_, i) => `<i style="top:${i * _step}px"></i>`).join('');
  find('.ts-snaps').style.height = `${clientHeight + (_items.length - 1) * _step}px`;
}

/** Oberstes Ticket bildschirmfüllend, quer liegende am Handy gedreht. */
function zoom() {
  const box = find('.ts-zoom'), img = box.querySelector('img'), source = _dialog.querySelectorAll('.ts-card img')[_index];
  if (!source?.naturalWidth) return;
  const ratio = source.naturalWidth / source.naturalHeight, vw = window.innerWidth - 16, vh = window.innerHeight - 16;
  const upright = Math.min(vw, vh * ratio), turned = Math.min(vh, vw * ratio);
  img.src = source.src;
  img.style.width = `${Math.max(upright, turned)}px`;
  img.style.rotate = turned > upright * 1.15 ? '90deg' : '';
  if (!img.style.rotate) img.style.width = `${upright}px`;
  box.hidden = false;
  box.focus();
}

function closeZoom() {
  find('.ts-zoom').hidden = true;
  _dialog.querySelectorAll('.ts-card')[_index]?.focus();
}

function create() {
  _dialog = document.createElement('dialog');
  _dialog.className = 'ticket-stack';
  _dialog.setAttribute('aria-label', 'Ticket-Stapel');
  _dialog.innerHTML = `<button class="btn-close ts-close" type="button" data-ts="close" aria-label="Schließen">${icon('x')}</button>
    <div class="ts-scroll" tabindex="-1" autofocus><div class="ts-stage"></div><div class="ts-snaps" aria-hidden="true"></div></div>
    <div class="ts-foot">
      <button type="button" data-ts="prev" aria-label="Vorheriges Ticket">${icon('arrow-up')}</button>
      <div class="ts-caption" aria-live="polite"></div>
      <button type="button" data-ts="next" aria-label="Nächstes Ticket">${icon('arrow-down')}</button>
    </div>
    <button type="button" class="ts-zoom" data-ts="unzoom" aria-label="Verkleinern" hidden><img alt=""></button>`;
  document.body.append(_dialog);
  const actions = {
    close: closeTicketStack,
    prev: () => goTo(_index - 1),
    next: () => goTo(_index + 1),
    zoom,
    unzoom: closeZoom,
  };
  _dialog.addEventListener('click', e => actions[e.target.closest('[data-ts]')?.dataset.ts]?.());
  _dialog.addEventListener('keydown', e => {
    const by = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
    if (!by || !find('.ts-zoom').hidden) return;
    e.preventDefault();
    goTo(_index + by);
  });
  _dialog.addEventListener('cancel', e => { if (!find('.ts-zoom').hidden) { e.preventDefault(); closeZoom(); } });
  _dialog.addEventListener('close', () => {
    _dialog.classList.remove('open');
    find('.ts-stage').innerHTML = '';
    find('.ts-zoom').hidden = true;
    find('.ts-zoom img').removeAttribute('src');
  });
  find('.ts-scroll').addEventListener('scroll', layout, { passive: true });
  window.addEventListener('resize', () => {
    if (!_dialog.open) return;
    const i = _index;
    if (!find('.ts-zoom').hidden) closeZoom();
    measure();
    goTo(i, 'instant');
    layout();
  });
}

/** Stapel öffnen. @param {string} [fileId] dieses Ticket liegt oben */
export function openTicketStack(fileId) {
  _items = stackItems(state.allEvents);
  if (!_items.length) return;
  if (!_dialog) create();
  if (_dialog.open) return;
  _index = -1;
  find('.ts-stage').innerHTML = _items.map(({ ticket }, i) =>
    `<button type="button" class="unstyled ts-card" style="z-index:${_items.length - i}" data-ts="zoom" aria-label="${esc(`Ticket: ${ticket.title}`)} vergrößern"><img alt="" draggable="false"></button>`).join('');
  _dialog.classList.add('open'); // hält update.js und das Neuigkeiten-Popup zurück
  _dialog.showModal();
  measure();
  goTo(Math.max(0, _items.findIndex(({ file }) => file.id === fileId)), 'instant');
  layout();
}

/** Stapel schließen. */
export function closeTicketStack() { _dialog?.close(); }

/** Einstieg über der Sammlung: die obersten drei Tickets aufgefächert. @param {StackItem[]} items */
export function stackTeaserHtml(items) {
  if (!items.length) return '';
  return `<button type="button" class="unstyled ts-teaser" onclick="openTicketStack()">
    <span class="ts-fan" aria-hidden="true">${items.slice(0, 3).reverse().map(({ file }) => `<img src="${esc(ticketFileUrl(file.id))}" alt="">`).join('')}</span>
    <span>Stapel durchblättern<small>${items.length} ${items.length === 1 ? 'Ticket' : 'Tickets'}</small></span>
    ${icon('chevron-right')}
  </button>`;
}
