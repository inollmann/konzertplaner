// ══════════════════════════════════════════════════════════════════════
// calendar-feed.js — Kalender-Abo in „Mein Konto“: geheimer Link, unter dem
// Kalender-Apps die eigenen Termine abrufen (calendar_feed.py)
// ══════════════════════════════════════════════════════════════════════

import { apiCall } from './api.js';
import { icon } from './icons.js';
import { copyText, showConfirm } from './ui.js';
import { esc } from './utils.js';

const URL_API = '/api/account/calendar';
const KINDS = [['tickets', 'Tickets gekauft'], ['watchlist', 'Merkliste'], ['untagged', 'Ohne Tag']];

/** @type {{url: string|null, kinds: Record<string, boolean>|null}|null} */
let _feed = null;
let _note = '';
let _busy = false;

const box = () => document.getElementById('calendar-feed');

/** Bereich zeichnen und den Stand vom Server holen. */
export async function openCalendarFeed() {
  const el = box();
  if (!el) return;
  el.onclick = onClick;
  el.onchange = onChange;
  _feed = null; _note = ''; _busy = false;
  draw();
  await run(async () => { _feed = await apiCall(URL_API); });
}

function draw() {
  const el = box();
  if (!el) return;
  const note = `<p class="push-status" role="status">${esc(_note || (_feed ? '' : 'Lade …'))}</p>`;
  if (!_feed) { el.innerHTML = note; return; }
  if (!_feed.url) {
    el.innerHTML = `<p class="acc-hint">Mit einem Abo-Link zeigt dein Kalender deine Konzerte und hält sie von selbst aktuell.</p>
      <button type="button" class="btn-sm" data-calfeed="create">${icon('calendar')} Abo-Link erstellen</button>${note}`;
    return;
  }
  const active = /** @type {HTMLElement|null} */ (document.activeElement);
  const focus = el.contains(active) ? active?.dataset.calfeed : '';
  const helpOpen = !!el.querySelector('details')?.open;
  el.innerHTML = `<div class="cat-add-row">
      <input type="text" readonly data-calfeed="url" aria-label="Abo-Link" value="${esc(location.origin + _feed.url)}">
      <button type="button" class="btn-save" data-calfeed="copy">Kopieren</button>
    </div>
    <p class="push-status">Wer den Link kennt, sieht deine Termine. Gib ihn nur an deine Kalender-App weiter.</p>
    <div class="push-kinds">
      ${KINDS.map(([kind, label]) => `<label class="toggle-row push-row">${label}
        <input type="checkbox" role="switch" data-calfeed="${kind}" ${_feed?.kinds?.[kind] ? 'checked' : ''}><span class="toggle-track"></span></label>`).join('')}
    </div>
    <details class="calfeed-help" ${helpOpen ? 'open' : ''}><summary>So abonnierst du den Kalender</summary><ul>
      <li><strong>iPhone, iPad:</strong> In der Kalender-App unter „Kalender“ ein Kalenderabo hinzufügen und den Link einfügen.</li>
      <li><strong>Google Kalender (Android):</strong> Am Computer auf calendar.google.com unter „Weitere Kalender“ den Punkt „Per URL“ wählen. Danach erscheint er auch auf dem Handy. Google ruft den Link selbst ab, dein Server muss dafür aus dem Internet erreichbar sein.</li>
      <li>Wie oft aktualisiert wird, bestimmt die Kalender-App. Bei Google kann es einen Tag dauern.</li>
    </ul></details>
    <div class="push-test">
      <button type="button" class="btn-sm" data-calfeed="renew">Neuer Link</button>
      <button type="button" class="btn-sm danger" data-calfeed="remove">Abo beenden</button>
    </div>${note}`;
  if (focus) /** @type {HTMLElement|null} */ (el.querySelector(`[data-calfeed="${focus}"]`))?.focus();
}

/** Aktion ausführen; das Zeichnen danach zeigt den echten Stand. @param {() => Promise<string|void>} action */
async function run(action) {
  if (_busy) return;
  _busy = true;
  try { _note = await action() || ''; } catch (err) { _note = err.message; }
  _busy = false;
  draw();
}

const renew = () => run(async () => { _feed = await apiCall(URL_API, 'POST'); });

function onClick(e) {
  const target = e.target.closest('[data-calfeed]');
  switch (target?.dataset.calfeed) {
    case 'url': target.select(); break;
    case 'copy': copy(); break;
    case 'create': renew(); break;
    case 'renew':
      showConfirm('Neuen Link erstellen? Der bisherige funktioniert dann nicht mehr, du musst den Kalender überall neu abonnieren.',
        renew, 'Neuer Link');
      break;
    case 'remove':
      showConfirm('Kalender-Abo beenden? Der Link funktioniert dann nicht mehr.', () => run(async () => {
        await apiCall(URL_API, 'DELETE');
        _feed = { url: null, kinds: null };
      }), 'Abo beenden');
  }
}

function onChange(e) {
  const input = e.target.closest('input[type="checkbox"][data-calfeed]');
  if (!input) return;
  if (_busy) { input.checked = !input.checked; return; }
  run(async () => { _feed = await apiCall(URL_API, 'PATCH', { [input.dataset.calfeed]: input.checked }); });
}

async function copy() {
  const input = /** @type {HTMLInputElement|null} */ (box()?.querySelector('[data-calfeed="url"]'));
  if (!input) return;
  if (await copyText(input.value)) {
    const button = box()?.querySelector('[data-calfeed="copy"]');
    if (button) button.textContent = 'Kopiert';
  } else { input.focus(); input.select(); }
}
