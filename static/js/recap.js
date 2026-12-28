// ══════════════════════════════════════════════════════════════════════
// recap.js — Jahresrückblick: das Konzertjahr als Karten zum Durchwischen
//
// Vollbild als `<dialog>` (Fokus, Escape und Zurück zum Auslöser macht der
// Browser). Gewischt wird mit Scroll-Snap, dazu Pfeile, Punkte und
// Pfeiltasten. Zahlen kommen aus recap-data.js, das Bild aus recap-image.js.
//
// Das Bild entsteht im Voraus: Safari erlaubt `navigator.share` nur direkt im
// Klick. Ausgaben stehen erst darauf, wenn man sie einschaltet.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { dlBlob, esc, fmtDateLong, fmtPrice, imgUrl, localIso, pipColor } from './utils.js';
import { icon } from './icons.js';
import { play } from './motion.js';
import { closeDrawer, showAlert, switchTab } from './ui.js';
import { buildRecap, defaultRecapYear, recapYears } from './recap-data.js';
import { drawRecapImage } from './recap-image.js';

/** @typedef {import('./recap-data.js').Recap} Recap */

const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const MAX_CITIES = 6;
const MAX_ACTS = 5;

/** @type {any} */ let _dialog = null;
/** @type {Recap|null} */ let _recap = null;
let _index = 0;
/** Karten, deren Balken schon gewachsen sind. */
const _grown = new Set();
/** Fertiges Bild; `run` macht überholte Zeichnungen erkennbar. */
let _image = { run: 0, url: '', /** @type {File|null} */ file: null };

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const find = sel => _dialog.querySelector(sel);
const cards = () => [..._dialog.querySelectorAll('.recap-card')];

// ── Karten ────────────────────────────────────────────────────────────

/** 1, 4 oder 9 Poster: Im quadratischen Raster behalten sie ihr Seitenverhältnis. */
function posterGrid(posters) {
  const cols = [3, 2, 1].find(size => posters.length >= size * size);
  if (!cols) return '';
  return `<div class="recap-posters" style="--cols:${cols}" aria-hidden="true">${posters.slice(0, cols * cols).map(id => `<img src="${imgUrl(id)}" alt="">`).join('')}</div>`;
}

/** @param {Recap} r */
function coverHtml({ year, shows, running }) {
  const posters = [...new Set(shows.map(s => s.ev.poster).filter(Boolean))];
  return `<section class="recap-card is-cover${posters.length ? '' : ' is-flood'}" aria-label="Dein Konzertjahr ${year}">
    ${posterGrid(posters)}
    <div class="recap-end">
      <p class="recap-lead">Dein Konzertjahr</p>
      <p class="recap-huge" style="--chars:4">${year}</p>
      ${running ? `<p class="recap-note">Stand ${fmtDateLong(localIso(new Date()))}</p>` : ''}
    </div>
  </section>`;
}

/** @param {Recap} r */
function showsHtml({ shows, concerts, festivals, months }) {
  const max = Math.max(...months), peaks = months.filter(n => n === max).length;
  const parts = [concerts && count(concerts, 'Konzert', 'Konzerte'), festivals && count(festivals, 'Festival', 'Festivals')].filter(Boolean);
  const chart = months.map((n, i) => (n ? count(n, 'Show', 'Shows') + ` im ${MONTHS[i]}` : '')).filter(Boolean).join(', ');
  return `<section class="recap-card is-flood" aria-label="Shows">
    <p class="recap-huge" style="--chars:${String(shows.length).length}">${shows.length}</p>
    <p class="recap-lead">${shows.length === 1 ? 'Show' : 'Shows'}</p>
    <p class="recap-text">${parts.join(' und ')}${max > 1 && peaks === 1 ? `. Am meisten los war im ${MONTHS[months.indexOf(max)]}.` : ''}</p>
    <div class="recap-months" role="img" aria-label="${chart}">${months.map((n, i) =>
      `<span class="recap-month"><span class="recap-blocks" data-grow="y">${'<i></i>'.repeat(n)}</span><small>${MONTHS[i][0]}</small></span>`).join('')}</div>
  </section>`;
}

/** @param {Recap} r */
function bestHtml({ best }) {
  if (!best) {
    return `<section class="recap-card" aria-label="Bester Abend">
      <div class="recap-end">
        <p class="recap-lead">Welcher Abend war der beste?</p>
        <p class="recap-text">Für dieses Jahr hast du noch nichts bewertet. Gib deinen Shows Punkte, dann steht hier dein Favorit.</p>
        <button class="btn-save" type="button" data-recap="rate">Shows bewerten</button>
      </div>
    </section>`;
  }
  const { ev, c, title, acts } = best;
  const rest = acts.length - MAX_ACTS;
  return `<section class="recap-card is-best" aria-label="Bester Abend">
    ${ev.poster ? `<img class="recap-poster" src="${imgUrl(ev.poster)}" alt="">` : ''}
    <div class="recap-end">
      <p class="recap-kicker">Bester Abend</p>
      <h3 class="recap-title">${esc(title)}</h3>
      <p class="recap-text">${[fmtDateLong(c.date), esc(c.city), esc(c.venue)].filter(Boolean).join(' · ')}</p>
      <div class="recap-acts">${acts.slice(0, MAX_ACTS).map(({ act, rating }) => `<div class="recap-act">
        <span>${esc(act)}</span><b style="background:${pipColor(rating, rating)}" aria-label="${rating} von 10">${rating}</b>
      </div>`).join('')}${rest > 0 ? `<p class="recap-note">und ${count(rest, 'weiterer Act', 'weitere Acts')}</p>` : ''}</div>
    </div>
  </section>`;
}

/** @param {Recap} r */
function citiesHtml({ cities }) {
  if (!cities.length) return '';
  const rest = cities.length - MAX_CITIES;
  return `<section class="recap-card" aria-label="Städte">
    <p class="recap-huge is-half" style="--chars:${String(cities.length).length}">${cities.length}</p>
    <p class="recap-lead">${cities.length === 1 ? 'Stadt' : 'Städte'}</p>
    <ol class="recap-cities">${cities.slice(0, MAX_CITIES).map(({ name, count: n }) => `<li>
      <span>${esc(name)}</span><b aria-label="${count(n, 'Show', 'Shows')}">${n}</b>
      <i data-grow="x" style="width:${n / cities[0].count * 100}%"></i>
    </li>`).join('')}</ol>
    ${rest > 0 ? `<p class="recap-note">und ${count(rest, 'weitere', 'weitere')}</p>` : ''}
  </section>`;
}

const euro = n => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

/** @param {Recap} r */
function spentHtml({ spent }) {
  if (!spent) return '';
  const total = euro(spent.total);
  return `<section class="recap-card is-spent" aria-label="Ausgaben">
    <p class="recap-lead">So viel waren dir deine Abende wert</p>
    <div class="recap-ticket">
      <div><small>Tickets gesamt</small><p class="recap-total" style="--chars:${total.length}">${total}</p></div>
      ${spent.count > 1 ? `<dl>
        <div><dt>Im Schnitt pro Show</dt><dd>${euro(spent.total / spent.count)}</dd></div>
        <div><dt>Teuerster Abend</dt><dd>${esc(spent.top.title)}<br>${fmtPrice(spent.top.price)}</dd></div>
      </dl>` : `<dl><div><dt>Show</dt><dd>${esc(spent.top.title)}</dd></div></dl>`}
    </div>
    ${spent.missing ? `<p class="recap-note">Bei ${count(spent.missing, 'Show', 'Shows')} fehlt der Preis.</p>` : ''}
  </section>`;
}

/** @param {Recap} r */
function shareHtml({ spent }) {
  return `<section class="recap-card is-share" aria-label="Bild zum Teilen">
    <p class="recap-lead">Zum Teilen</p>
    <div class="recap-preview"><p class="recap-note" role="status">Bild wird erstellt …</p></div>
    ${spent ? `<label class="toggle-row push-row recap-toggle"><span>Ausgaben zeigen</span>
      <input type="checkbox" role="switch" class="sr-only" data-recap="spent"><span class="toggle-track"></span></label>` : ''}
    <div class="recap-actions"></div>
  </section>`;
}

// ── Bild ──────────────────────────────────────────────────────────────

function dropImage() {
  if (_image.url) URL.revokeObjectURL(_image.url);
  _image = { run: _image.run + 1, url: '', file: null };
}

/** Bild zeichnen und samt Schaltflächen einsetzen. */
async function makeImage() {
  dropImage();
  const { run } = _image, recap = _recap;
  const box = find('.recap-preview'), actions = find('.recap-actions');
  actions.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const blob = await drawRecapImage(recap, { spent: !!find('[data-recap="spent"]')?.checked });
    if (run !== _image.run) return;
    _image.file = new File([blob], `konzertjahr-${recap.year}.png`, { type: 'image/png' });
    _image.url = URL.createObjectURL(blob);
  } catch (err) {
    if (run !== _image.run) return;
    console.error('Bild zum Rückblick:', err);
    box.innerHTML = '<p class="recap-note" role="status">Das Bild ließ sich nicht erstellen.</p>';
    actions.innerHTML = '';
    return;
  }
  box.innerHTML = `<img src="${_image.url}" alt="Dein Konzertjahr ${recap.year} als Bild">`;
  // Teilen gibt es nur über HTTPS und nicht in jedem Browser.
  const canShare = !!navigator.canShare?.({ files: [_image.file] });
  const button = (key, cls, name, text) => `<button class="${cls}" type="button" data-recap="${key}">${icon(name)} ${text}</button>`;
  const active = /** @type {any} */ (document.activeElement)?.dataset?.recap;
  actions.innerHTML = canShare
    ? button('save', 'btn-cancel', 'download', 'Speichern') + button('share', 'btn-save', 'upload', 'Teilen')
    : button('save', 'btn-save', 'download', 'Bild speichern');
  if (active === 'save' || active === 'share') find(`[data-recap="${active}"]`)?.focus();
}

async function shareImage() {
  try {
    await navigator.share({ files: [_image.file] });
  } catch (err) {
    if (err.name !== 'AbortError') saveImage(); // abgebrochen ist kein Fehler
  }
}

function saveImage() {
  if (_image.file) dlBlob(_image.file, _image.file.name, 'image/png');
}

// ── Blättern ──────────────────────────────────────────────────────────

/** @param {number} i @param {ScrollBehavior} [behavior] */
function goTo(i, behavior = 'smooth') {
  const list = cards(), card = list[Math.max(0, Math.min(i, list.length - 1))];
  const track = find('.recap-track');
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  track.scrollTo?.({ left: card.offsetLeft - (track.clientWidth - card.offsetWidth) / 2, behavior: calm ? 'instant' : behavior });
}

/** Karte in der Mitte übernehmen: Punkte, Pfeile und einmalig wachsende Balken. */
function setActive(i) {
  _index = i;
  const list = cards();
  list.forEach((card, n) => card.classList.toggle('is-active', n === i));
  _dialog.querySelectorAll('.recap-dots button').forEach((dot, n) => {
    if (n === i) dot.setAttribute('aria-current', 'true');
    else dot.removeAttribute('aria-current');
  });
  find('[data-recap="prev"]').disabled = i === 0;
  find('[data-recap="next"]').disabled = i === list.length - 1;
  if (_grown.has(i)) return;
  _grown.add(i);
  list[i].querySelectorAll('[data-grow]').forEach((bar, n) => {
    play(bar, [{ transform: bar.dataset.grow === 'x' ? 'scaleX(0)' : 'scaleY(0)' }, { transform: 'none' }], { duration: 420, delay: n * 35, fill: 'backwards' });
  });
}

function onScroll() {
  const track = find('.recap-track'), mid = track.scrollLeft + track.clientWidth / 2;
  const off = cards().map(c => Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid));
  const nearest = off.indexOf(Math.min(...off));
  if (nearest !== _index) setActive(nearest);
}

// ── Fenster ───────────────────────────────────────────────────────────

function render(year) {
  _recap = buildRecap(year);
  _grown.clear();
  find('.recap-track').innerHTML = [coverHtml, showsHtml, bestHtml, citiesHtml, spentHtml, shareHtml].map(html => html(_recap)).join('');
  find('.recap-dots').innerHTML = cards().map((card, i) =>
    `<button type="button" data-recap-to="${i}" aria-label="${esc(card.getAttribute('aria-label'))}"></button>`).join('');
  goTo(0, 'instant');
  setActive(0);
  makeImage();
}

function create() {
  _dialog = document.createElement('dialog');
  _dialog.className = 'recap';
  _dialog.setAttribute('aria-label', 'Jahresrückblick');
  _dialog.innerHTML = `<div class="recap-bar">
      <div class="recap-year"><select aria-label="Jahr"></select>${icon('chevron-right')}</div>
      <button class="btn-close" type="button" data-recap="close" aria-label="Schließen">${icon('x')}</button>
    </div>
    <div class="recap-track" tabindex="-1" autofocus></div>
    <div class="recap-nav">
      <button type="button" data-recap="prev" aria-label="Zurück">${icon('chevron-left')}</button>
      <div class="recap-dots"></div>
      <button type="button" data-recap="next" aria-label="Weiter">${icon('chevron-right')}</button>
    </div>`;
  document.body.append(_dialog);

  const actions = {
    close: closeRecap,
    prev: () => goTo(_index - 1),
    next: () => goTo(_index + 1),
    save: saveImage,
    share: shareImage,
    rate: () => { closeRecap(); switchTab('shows', document.querySelector('.tab[aria-label="Shows"]')); },
  };
  _dialog.addEventListener('click', e => {
    const el = e.target.closest('[data-recap], [data-recap-to]');
    if (el?.dataset.recapTo) goTo(Number(el.dataset.recapTo));
    else if (el) actions[el.dataset.recap]?.();
  });
  _dialog.addEventListener('change', e => {
    if (e.target.matches('select')) { setYear(Number(e.target.value)); }
    else if (e.target.dataset.recap === 'spent') makeImage();
  });
  _dialog.addEventListener('keydown', e => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || e.target.matches('select')) return;
    e.preventDefault();
    goTo(_index + step);
  });
  _dialog.addEventListener('close', () => {
    _dialog.classList.remove('open');
    document.body.style.overflow = '';
    dropImage();
  });
  find('.recap-track').addEventListener('scroll', onScroll, { passive: true });
}

function setYear(year) {
  find('select').value = String(year);
  render(year);
}

/** Rückblick öffnen, ohne Angabe mit dem passenden Jahr. @param {number} [year] */
export function openRecap(year) {
  closeDrawer();
  const years = recapYears();
  if (!years.length) {
    showAlert('Sobald du ein Event mit Ticket besucht oder bewertet hast, findest du hier deinen Rückblick.', 'Noch kein Konzertjahr');
    return;
  }
  if (!_dialog) create();
  if (_dialog.open) return;
  find('select').innerHTML = years.map(y => `<option>${y}</option>`).join('');
  _dialog.classList.add('open'); // hält update.js und das Neuigkeiten-Popup zurück
  document.body.style.overflow = 'hidden';
  _dialog.showModal();
  setYear(year && years.includes(year) ? year : defaultRecapYear(years));
}

/** Rückblick schließen. */
export function closeRecap() { _dialog?.close(); }

/** Einstieg über den Diagrammen im Tab „Shows“; ohne besuchte Shows ausgeblendet. */
export function renderRecapTeaser() {
  const teaser = document.getElementById('recap-teaser');
  const year = defaultRecapYear(recapYears());
  teaser.hidden = !year;
  if (year) teaser.querySelector('span').textContent = `Dein Konzertjahr ${year}`;
}

for (const type of ['tabchange', 'datachange', 'ratingchange']) {
  window.addEventListener(type, () => { if (state.currentTab === 'shows') renderRecapTeaser(); });
}
