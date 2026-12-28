// ══════════════════════════════════════════════════════════════════════
// tickets.js — das eigene Ticket: Papier, Fotos für die Sammlung, Einlass
//
// Der Normalfall ist das Papierticket: Ist es da, und wo liegt es? PDF oder
// QR-Code sind freiwillig. Alles gehört nur zum eigenen Konto, weder Beteiligte
// noch Freunde erfahren davon (tickets.py). Offline: ticket-offline.js.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, fmtDateLong, fmtDateShort, jsArg, localIso } from './utils.js';
import { openModal, closeModal, closeDrawer, showAlert, showConfirm } from './ui.js';
import { apiCall, handleEventError, reloadEvents, replaceEvent } from './api.js';
import { shrinkImage } from './image-resize.js';
import { icon } from './icons.js';
import { allStored, isUpcoming, offlineSupported, ownTickets, readOfflineTickets, ticketFileUrl } from './ticket-offline.js';

const $ = id => document.getElementById(id);

/** @type {{eventId: string, concertId: string}|null} */
let _edit = null;
/** Schützt vor doppeltem Speichern und Hochladen. */
let _busy = false;

/** Eigenes Ticket eines Termins. @param {any} ev @param {string} concertId leer beim Festival */
function findTarget(ev, concertId) {
  return concertId ? ev?.concerts?.find(c => c.id === concertId) : ev;
}

const filesOf = (ticket, kind) => (ticket?.files || []).filter(f => f.kind === kind);

/**
 * Stand des Tickets in Worten. Nicht HTML-escaped.
 * @param {{status?: string, place?: string}|null} ticket
 * @param {boolean} past
 */
export function ticketText(ticket, past) {
  const status = ticket?.status;
  if (status === 'here') return [past ? 'Papierticket aufgehoben' : 'Papierticket ist da', ticket.place].filter(Boolean).join(' · ');
  if (status === 'waiting') return past ? 'Papierticket kam nicht an' : 'Papierticket kommt noch';
  if (status === 'digital') return 'Nur digital';
  return '';
}

/** Vorschaubild, das sich vergrößern lässt. */
function photoHtml(file, label) {
  const url = ticketFileUrl(file.id);
  return `<button type="button" class="unstyled ticket-photo" onclick="openLightbox(${jsArg(url)})" aria-label="${esc(label)} vergrößern">
    <img src="${esc(url)}" alt="" loading="lazy"></button>`;
}

/** Öffnet PDF oder Code. Bilder in der App, PDFs im Betrachter des Geräts. */
function entryHtml(file, i, count, cls = 'btn-sm primary') {
  const label = `${icon('ticket')} Ticket${count > 1 ? ` ${i + 1}` : ''} öffnen`;
  const url = ticketFileUrl(file.id);
  return file.mime === 'application/pdf'
    ? `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`
    : `<button type="button" class="${cls}" onclick="openLightbox(${jsArg(url)})">${label}</button>`;
}

const entriesHtml = files => files.map((f, i) => entryHtml(f, i, files.length)).join('');

// ── Detailansicht ─────────────────────────────────────────────────────

/**
 * Zeile unter einem Termin, sobald ein Ticket gekauft oder etwas hinterlegt ist.
 * @param {any} ev
 * @param {any} [concert] fehlt beim Festival
 */
export function ticketHtml(ev, concert = null) {
  const c = concert || ev;
  if (!c.ticket && !(c.tags || []).includes('tickets')) return '';
  const past = !!c.date && (c.end_date || c.date) < localIso(new Date());
  const text = ticketText(c.ticket, past);
  return `<div class="detail-ticket">
    <span class="detail-people-text">${icon('ticket')} ${text ? esc(text) : 'Mein Ticket'}</span>
    ${entriesHtml(filesOf(c.ticket, 'entry'))}
    <button type="button" class="btn-sm" onclick="openMyTicket(${jsArg(ev.id)},${jsArg(concert ? concert.id : '')})">${
      icon(c.ticket ? 'pencil' : 'plus')} ${c.ticket ? 'Bearbeiten' : 'Ticket festhalten'}</button>
    ${photosHtml(filesOf(c.ticket, 'photo'))}
  </div>`;
}

const photosHtml = files => (files.length ? `<div class="ticket-photos">${files.map(f => photoHtml(f, 'Ticketfoto')).join('')}</div>` : '');

/** Dateien zu Terminen, die jemand aus dem Event entfernt hat. @param {any} ev */
export function lostTicketsHtml(ev) {
  const files = (ev.lost_tickets || []).flatMap(t => t.files);
  if (!files.length) return '';
  return `<div class="detail-comment"><div class="detail-comment-label">Tickets zu entfernten Terminen<span class="note-scope">nur für dich sichtbar</span></div>
    ${fileListHtml(files)}</div>`;
}

// ── Bearbeiten ────────────────────────────────────────────────────────

/** Dateien mit Vorschau bzw. Name und Löschen. */
function fileListHtml(files) {
  return files.map(f => `<div class="acc-row ticket-file">
    ${f.mime === 'application/pdf' ? entryHtml(f, 0, 1, 'btn-sm') : photoHtml(f, f.name || 'Bild')}
    <span class="acc-row-main acc-row-sub">${esc(f.name || (f.kind === 'photo' ? 'Foto' : 'Ticket'))}</span>
    <button type="button" class="btn-icon delete" onclick="removeTicketFile(${jsArg(f.id)})" aria-label="Datei löschen" title="Löschen">${icon('trash-2')}</button>
  </div>`).join('');
}

function drawFiles() {
  const ticket = findTarget(getEvent(_edit.eventId), _edit.concertId)?.ticket;
  $('my-ticket-photos').innerHTML = fileListHtml(filesOf(ticket, 'photo'));
  $('my-ticket-entries').innerHTML = fileListHtml(filesOf(ticket, 'entry'));
}

const formStatus = () => document.querySelector('input[name="my-ticket-status"]:checked')?.value || '';

/** Der Ort zählt nur, wenn das Papierticket da ist. */
export function updateTicketForm() {
  $('my-ticket-place-group').hidden = formStatus() !== 'here';
}

/** Eigenes Ticket eines Termins bearbeiten. @param {string} eventId @param {string} [concertId] leer beim Festival */
export function openMyTicket(eventId, concertId = '') {
  const ev = getEvent(eventId);
  const c = findTarget(ev, concertId);
  if (!c) return;
  _edit = { eventId, concertId };
  const [own] = ownTickets([ev]).filter(t => t.concertId === concertId);
  $('my-ticket-event').textContent = own ? whenWhere(own, true) : '';
  const status = c.ticket?.status || '';
  document.querySelectorAll('input[name="my-ticket-status"]').forEach(input => { input.checked = input.value === status; });
  $('my-ticket-place').value = c.ticket?.place || '';
  const places = new Set(ownTickets(state.allEvents).map(t => t.place).filter(Boolean));
  $('my-ticket-places').innerHTML = [...places].map(p => `<option value="${esc(p)}"></option>`).join('');
  $('my-ticket-offline').textContent = offlineSupported()
    ? 'Bis zum Konzert liegt die Datei auch auf diesem Gerät und öffnet sich ohne Netz unter „Meine Tickets“ im Menü. Am zuverlässigsten ist ein Screenshot des Codes.'
    : 'Ohne Netz öffnen geht nur, wenn du die App über HTTPS aufrufst.';
  updateTicketForm();
  drawFiles();
  openModal('my-ticket-modal');
}

const targetUrl = path => `/api/events/${encodeURIComponent(_edit.eventId)}/${path}`;

async function saveForm() {
  const ticket = findTarget(getEvent(_edit.eventId), _edit.concertId)?.ticket;
  const status = formStatus();
  const place = status === 'here' ? $('my-ticket-place').value.trim() : '';
  if (status === (ticket?.status || '') && place === (ticket?.place || '')) return;
  replaceEvent(await apiCall(targetUrl('ticket'), 'PUT', { concert_id: _edit.concertId, status, place }));
}

/** Eine Aktion nach der anderen, danach alles neu zeichnen. @param {() => Promise<void>} action */
async function run(action) {
  if (_busy) return false;
  _busy = true;
  const buttons = document.querySelectorAll('#my-ticket-modal .form-actions button, #my-ticket-modal .ticket-add');
  buttons.forEach(b => { b.disabled = true; });
  try {
    await action();
    window.dispatchEvent(new CustomEvent('datachange'));
    return true;
  } catch (err) {
    await handleEventError(err);
    return false;
  } finally {
    _busy = false;
    buttons.forEach(b => { b.disabled = false; });
  }
}

/** Stand und Ort speichern und schließen. */
export async function saveMyTicket() {
  if (await run(saveForm)) closeModal('my-ticket-modal');
}

/**
 * Gewählte Dateien hochladen. Vorher wird das Formular gespeichert, damit nichts
 * davon verloren geht.
 * @param {HTMLInputElement} input
 * @param {'photo'|'entry'} kind
 */
export async function addTicketFiles(input, kind) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  const { eventId, concertId } = _edit;
  await run(async () => {
    await saveForm();
    for (const file of files) {
      const form = new FormData();
      const pdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      form.append('file', pdf ? file : await shrinkImage(file, 'ticket'), file.name);
      form.append('kind', kind);
      form.append('concert_id', concertId);
      replaceEvent(await apiCall(`/api/events/${encodeURIComponent(eventId)}/ticket-files`, 'POST', form));
    }
  });
  if (_edit.eventId === eventId && _edit.concertId === concertId) drawFiles();
}

/** Datei nach Rückfrage löschen. @param {string} id */
export function removeTicketFile(id) {
  showConfirm('Diese Datei endgültig löschen?', async () => {
    await run(async () => { await apiCall(ticketFileUrl(id), 'DELETE'); await reloadEvents(); });
    if (_edit && getEvent(_edit.eventId)) drawFiles();
  }, 'Datei löschen');
}

// ── Übersicht ─────────────────────────────────────────────────────────

/** Titel, Termin und Ort. Nicht HTML-escaped. @param {import('./ticket-offline.js').OwnTicket} t */
function whenWhere(t, title = false) {
  return [title ? t.title : '', t.date ? fmtDateShort(t.date, { weekday: true }) : 'Datum offen', t.time ? `${t.time} Uhr` : '', t.venue, t.city]
    .filter(Boolean).join(' · ');
}

/**
 * Anstehende Tickets und die Sammlung.
 * @param {import('./ticket-offline.js').OwnTicket[]} tickets
 * @param {boolean} online
 */
export function overviewHtml(tickets, online) {
  const rows = tickets.filter(isUpcoming).map(t => {
    const entries = filesOf(t, 'entry');
    return `<div class="acc-row">
      <div class="acc-row-main"><strong>${esc(t.title)}</strong>
        <div class="acc-row-sub">${esc(whenWhere(t))}</div>
        <div class="ticket-state${t.status === 'here' || entries.length ? ' is-ready' : ''}">${esc(ticketText(t, false) || (entries.length ? 'Digital hinterlegt' : 'Noch nichts festgehalten'))}${
          allStored(entries) ? `<span class="acc-row-sub"> · ${icon('check')} auch ohne Netz</span>` : ''}</div>
      </div>
      <div class="acc-row-actions">${online ? entriesHtml(entries) : entriesHtml(entries.filter(f => allStored([f])))}
        ${online ? `<button type="button" class="btn-sm" onclick="openMyTicket(${jsArg(t.eventId)},${jsArg(t.concertId)})" aria-label="Ticket bearbeiten: ${esc(t.title)}">${icon('pencil')}</button>` : ''}
      </div>
    </div>`;
  }).join('');
  const upcoming = rows || '<p class="acc-hint">Keine anstehenden Konzerte mit Ticket. Markiere einen Termin mit „Tickets gekauft“, dann erscheint er hier.</p>';
  if (!online) return upcoming;
  const photos = [...tickets].reverse().flatMap(t => filesOf(t, 'photo').map(f => `<figure class="ticket-item">
    ${photoHtml(f, `Ticket: ${t.title}`)}
    <figcaption>${esc(t.title)}<span class="acc-row-sub">${esc([t.date ? fmtDateLong(t.date) : '', t.city].filter(Boolean).join(' · '))}</span></figcaption>
  </figure>`)).join('');
  return `<div class="sec-label">Anstehend</div>${upcoming}
    <div class="sec"><div class="sec-label">Sammlung</div>${photos ? `<div class="ticket-grid">${photos}</div>`
      : '<p class="acc-hint">Hier erscheinen die Fotos deiner Tickets.</p>'}</div>`;
}

function drawOverview() {
  $('my-tickets-list').innerHTML = overviewHtml(ownTickets(state.allEvents), true);
}

/** „Meine Tickets“ öffnen; ohne Verbindung mit dem, was auf dem Gerät liegt. */
export async function openMyTickets() {
  closeDrawer();
  if (!state.user) {
    if (!await openOfflineTickets()) showAlert('Auf diesem Gerät sind keine Tickets gespeichert.');
    return;
  }
  $('my-tickets-hint').textContent = 'Nur für dich sichtbar.';
  $('my-tickets-reload').hidden = true;
  drawOverview();
  openModal('my-tickets-modal');
}

/**
 * Beim Start ohne Verbindung die gespeicherten Tickets zeigen.
 * @returns {Promise<boolean>} ob es welche gibt
 */
export async function openOfflineTickets() {
  const tickets = await readOfflineTickets();
  if (!tickets?.length) return false;
  $('my-tickets-hint').textContent = 'Der Server ist nicht erreichbar. Das hier liegt auf deinem Gerät.';
  $('my-tickets-reload').hidden = false;
  $('my-tickets-list').innerHTML = overviewHtml(tickets, false);
  openModal('my-tickets-modal');
  return true;
}

for (const type of ['datachange', 'ticketsoffline']) {
  window.addEventListener(type, () => {
    if (state.user && $('my-tickets-modal')?.classList.contains('open')) drawOverview();
  });
}
