// ══════════════════════════════════════════════════════════════════════
// ui.js — generic DOM/UI helpers shared across modules
//
// Modal, drawer, lightbox, popover and tab-switching plumbing.
// No domain logic lives here. switchTab updates DOM tab state and
// state.currentTab, then dispatches a `tabchange` CustomEvent so main.js
// can run the tab-specific renders (renderList/renderCalendar/initMap/…)
// and apply per-tab default filters without creating import cycles.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc, fmtDateLong, fmtPrice, imgUrl, jsArg } from './utils.js';
import { icon } from './icons.js';
import { RAIL } from './nav.js';
import { glide, slideIn } from './motion.js';

/**
 * Es gibt nur eine Filterleiste, sie hängt in der Zeile des Tabs, der sie braucht.
 * @param {string} tab
 */
function placeFilterBar(tab) {
  document.getElementById(tab + '-filters')?.append(document.getElementById('filter-bar'));
  const dates = document.getElementById('date-filter-group');
  if (dates) dates.hidden = tab !== 'map';
}

/**
 * Activate a top-level tab: set `state.currentTab`, mark the tab button
 * (`.active`, `aria-current`), show the matching `<main>` panel, place the
 * filter bar, then dispatch a `tabchange` CustomEvent on `window`
 * (detail = tab) so main.js can perform the tab-specific render /
 * default-filter setup (e.g. renderList, renderCalendar, initMap,
 * renderShows, renderFavourites). This split keeps ui.js free of
 * render-module imports.
 * @param {string} tab
 * @param {HTMLElement} el the clicked tab button
 */
export function switchTab(tab, el) {
  const tabs = [...document.querySelectorAll('.tab')];
  const last = tabs.findIndex(t => t.classList.contains('active'));
  const changed = state.currentTab !== tab;
  state.currentTab = tab;
  glide(() => document.getElementById('tabs'), () => tabs.forEach(t => {
    t.classList.toggle('active', t === el);
    if (t === el) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }));
  for (const key of ['list', 'calendar', 'map', 'shows', 'favourites', 'friends']) {
    document.getElementById('tab-' + key).style.display = key === tab ? 'block' : 'none';
  }
  placeFilterBar(tab);
  if (changed) enterPanel(document.getElementById('tab-' + tab), tabs.indexOf(el) < last ? -1 : 1);
  window.dispatchEvent(new CustomEvent('tabchange', { detail: tab }));
}

/**
 * Inhalt eines Tabs in Richtung des Wechsels hereingleiten lassen: am Handy
 * seitlich, neben der Säule senkrecht. Bewegt werden die Teile, nicht `<main>`:
 * das schneidet ab, damit die Seite dabei nicht breiter oder länger wird.
 * @param {HTMLElement} main
 * @param {1|-1} dir
 */
function enterPanel(main, dir) {
  const way = window.matchMedia?.(RAIL).matches ? { y: 14 * dir } : { x: 14 * dir };
  for (const part of main.children) slideIn(part, way);
}

/**
 * Open the modal with the given id and lock body scroll.
 * @param {string} id
 */
export function openModal(id) {
  document.getElementById(id).classList.add('open');
  document.body.style.overflow = 'hidden';
}

/**
 * Close the modal with the given id and restore body scroll.
 * @param {string} id
 */
export function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('open');
  document.body.style.overflow = '';
}

/**
 * Bild zeigen und fragen, wohin es soll (z. B. nach Strg+V).
 * @param {Blob} blob
 * @param {{label: string, run: (blob: Blob) => void}[]} targets
 */
export function chooseImageTarget(blob, targets) {
  const img = /** @type {HTMLImageElement} */ (document.getElementById('adm-choice-preview'));
  if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(blob);
  document.getElementById('image-choice-actions').replaceChildren(...targets.map(({ label, run }) => {
    const btn = document.createElement('button');
    btn.className = 'btn-save';
    btn.textContent = label;
    btn.onclick = () => { closeModal('image-choice-modal'); run(blob); };
    return btn;
  }));
  openModal('image-choice-modal');
}

/**
 * Close a modal when its backdrop (the element with `id`) is clicked directly.
 * @param {string} id
 * @param {MouseEvent} e
 */
export function closeMbg(id, e) {
  if (e.target === document.getElementById(id)) closeModal(id);
}

/** Toggle the side drawer open/closed. */
export function toggleDrawer() {
  document.getElementById('drawer-backdrop').classList.toggle('open');
}

/** Close the side drawer if the click landed on the overlay backdrop. */
export function closeDrawerOnBg(e) {
  if (e.target.classList.contains('drawer-overlay')) toggleDrawer();
}

/** Force-close the side drawer. */
export function closeDrawer() {
  document.getElementById('drawer-backdrop').classList.remove('open');
}

/**
 * Show the full-size image lightbox with the given src.
 * @param {string} src
 */
export function openLightbox(src) {
  document.getElementById('lightbox-img').src = src;
  document.getElementById('lightbox').classList.add('open');
}

/** Close the image lightbox. */
export function closeLightbox() {
  document.getElementById('lightbox').classList.remove('open');
}

/**
 * Position and fill the calendar/concert popover from a concert object.
 * Accepts both MouseEvent (positioned at cursor) and FocusEvent (positioned
 * at the element's bounding rect). Stays inside the window.
 * @param {any} e trigger event
 * @param {any} c concert descriptor with artist/date/time/venue/price,
 *   optionally subtitle and tags
 */
export function showPopover(e, c) {
  const p = document.getElementById('popover');
  p.innerHTML = `<div class="pop-title">${esc(c.artist || '')}</div>
    ${c.subtitle ? `<div class="pop-row">${esc(c.subtitle)}</div>` : ''}
    <div class="pop-row">${icon('calendar')} <span>${fmtDateLong(c.date)}${c.end_date && c.end_date !== c.date ? ' – ' + fmtDateLong(c.end_date) : ''}</span></div>
    ${c.time ? `<div class="pop-row">${icon('clock')} <span>${esc(c.time)} Uhr</span></div>` : ''}
    <div class="pop-row">${icon('map-pin')} <span>${esc([c.venue, c.city].filter(Boolean).join(', '))}</span></div>
    ${c.price ? `<div class="pop-row">€ <span>${fmtPrice(c.price)}</span></div>` : ''}
    ${c.tags?.includes('tickets') ? `<div class="pop-row">${icon('ticket')} <span>Tickets gekauft</span></div>`
      : c.tags?.includes('watchlist') ? `<div class="pop-row">${icon('bookmark')} <span>Merkliste</span></div>` : ''}`;
  let x, y, above;
  if (typeof e.clientX === 'number') {
    x = e.clientX + 12;
    y = e.clientY - 10;
    above = e.clientY - 12;
  } else {
    const rect = (e.currentTarget || e.target)?.getBoundingClientRect?.();
    x = (rect?.left ?? 0) + 12;
    y = (rect?.bottom ?? 0) + 4;
    above = (rect?.top ?? 0) - 4;
  }
  // Am rechten und unteren Rand nach links bzw. über den Auslöser ausweichen.
  x = Math.max(8, Math.min(x, window.innerWidth - p.offsetWidth - 8));
  const flipped = y + p.offsetHeight > window.innerHeight - 8;
  if (flipped) y = Math.max(8, above - p.offsetHeight);
  p.style.transformOrigin = flipped ? 'left bottom' : 'left top';
  p.style.left = x + 'px';
  p.style.top = y + 'px';
  p.classList.add('vis');
}

/** Hide the popover. */
export function hidePopover() {
  document.getElementById('popover').classList.remove('vis');
}

/**
 * Text in die Zwischenablage kopieren. Über http (Heimnetz) gibt es
 * `navigator.clipboard` nicht, dort hilft `execCommand`.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* Ersatzweg unten */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* nicht unterstützt */ }
  ta.remove();
  return ok;
}

/**
 * Show a non-blocking alert dialog with an OK button. Creates the modal
 * element on first call, reuses it afterwards. Replaces native `alert()`.
 * @param {string} message
 * @param {string} [title='Hinweis']
 */
export function showAlert(message, title = 'Hinweis') {
  let m = document.getElementById('alert-dialog');
  if (!m) {
    m = document.createElement('div');
    m.id = 'alert-dialog';
    m.className = 'modal-backdrop';
    m.innerHTML = `<div class="modal" style="max-width:380px">
      <div class="modal-title"><span id="alert-dialog-title">Hinweis</span>
        <button class="btn-close" onclick="closeModal('alert-dialog')">${icon('x')}</button></div>
      <p id="alert-dialog-msg" style="margin-bottom:20px;line-height:1.5"></p>
      <div class="form-actions">
        <button class="btn-save" id="alert-dialog-ok">OK</button>
      </div>
    </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeModal('alert-dialog'); });
    document.getElementById('alert-dialog-ok').addEventListener('click', () => closeModal('alert-dialog'));
  }
  document.getElementById('alert-dialog-title').textContent = title;
  document.getElementById('alert-dialog-msg').textContent = message;
  openModal('alert-dialog');
}

/**
 * Show a confirmation dialog with Ja/Nein buttons. Calls `onConfirm` when
 * the user clicks "Ja". Creates the modal element on first call, reuses it
 * afterwards. Replaces native `confirm()`.
 * @param {string} message
 * @param {() => void} onConfirm
 * @param {string} [title='Bestätigen']
 */
export function showConfirm(message, onConfirm, title = 'Bestätigen') {
  let m = document.getElementById('confirm-dialog');
  if (!m) {
    m = document.createElement('div');
    m.id = 'confirm-dialog';
    m.className = 'modal-backdrop';
    m.innerHTML = `<div class="modal" style="max-width:380px">
      <div class="modal-title"><span id="confirm-dialog-title">Bestätigen</span>
        <button class="btn-close" onclick="closeModal('confirm-dialog')">${icon('x')}</button></div>
      <p id="confirm-dialog-msg" style="margin-bottom:20px;line-height:1.5"></p>
      <div class="form-actions">
        <button class="btn-cancel" id="confirm-dialog-no">Abbrechen</button>
        <button class="btn-save" id="confirm-dialog-yes">Bestätigen</button>
      </div>
    </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeModal('confirm-dialog'); });
    document.getElementById('confirm-dialog-no').addEventListener('click', () => closeModal('confirm-dialog'));
  }
  document.getElementById('confirm-dialog-title').textContent = title;
  document.getElementById('confirm-dialog-msg').textContent = message;
  document.getElementById('confirm-dialog-yes').onclick = () => {
    closeModal('confirm-dialog');
    if (onConfirm) onConfirm();
  };
  openModal('confirm-dialog');
}
