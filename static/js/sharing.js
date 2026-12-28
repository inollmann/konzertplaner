// ══════════════════════════════════════════════════════════════════════
// sharing.js — Events teilen, Ticket-Anfragen, Zusammenlegen, Verlassen
//
// Alle Beteiligten sind gleichberechtigt. Namen, Nachrichten und Titel stammen
// von anderen Konten und werden nur escaped ausgegeben.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, fmtDateShort, jsArg } from './utils.js';
import { openModal, closeModal, showAlert, showConfirm } from './ui.js';
import { apiCall, deleteEvent, reloadEvents, replaceEvent, withServerRatings, handleEventError } from './api.js';
import { isAdmin, isMe, leaveConsequence } from './access.js';
import { avatarHtml, concertPeople } from './avatar.js';
import { loadNotifications } from './notif-sync.js';
import { icon } from './icons.js';
import { friendsFirst } from './friends.js';

const $ = id => document.getElementById(id);
const NOTE_MAX = 10000;

let _shareEventId = null;
/** @type {{eventId: string, concertId: string}|null} */
let _ticket = null;
let _noteEventId = null;
/** Schützt vor Doppelklicks, solange eine Aktion läuft. */
let _busy = false;

/** Titel eines Events für Rückfragen. Nicht HTML-escaped. @param {any} ev */
export function eventTitle(ev) {
  return (ev.event_type === 'festival' ? ev.name : [].concat(ev.artist || []).join(' + ')) || 'Event';
}

/**
 * Aktion ausführen, danach Events und Benachrichtigungen auf den Serverstand
 * bringen, auch nach einem Fehler.
 * @param {() => Promise<any>} action
 * @returns {Promise<boolean>} ob die Aktion geklappt hat
 */
async function run(action) {
  if (_busy) return false;
  _busy = true;
  let ok = true;
  try {
    await action();
  } catch (err) {
    ok = false;
    showAlert(err.message, 'Fehler');
  }
  await Promise.allSettled([reloadEvents(), loadNotifications()]);
  _busy = false;
  window.dispatchEvent(new CustomEvent('datachange'));
  return ok;
}

function noAccountsHtml() {
  return `<div class="acc-row-sub">Es gibt noch keine anderen Konten.${isAdmin() ? ' Einladen kannst du im Menü unter „Benutzer“.' : ''}</div>`;
}

function personRowHtml(person, { type, name, checked = false, disabled = false, info = '' }) {
  return `<label class="acc-row person-row${disabled ? ' is-disabled' : ''}">
    <input type="${type}" name="${name}" value="${esc(person.id)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>
    ${avatarHtml({ ...person, status: undefined, pending: false }, { size: 32, decorative: true })}
    <span class="acc-row-main">${esc(person.name)}${info ? `<span class="acc-row-sub">${esc(info)}</span>` : ''}</span>
  </label>`;
}

/**
 * Personen in zwei Abschnitten: Freunde zuerst, dann alle anderen. Ohne
 * Freunde entfällt die Überschrift.
 * @param {any[]} people
 * @param {(p: any) => string} row
 */
function personGroupsHtml(people, row) {
  const { friends, others } = friendsFirst(people);
  if (!friends.length) return others.map(row).join('');
  const group = (title, list) => (list.length ? `<div class="sec-label person-group">${title}</div>${list.map(row).join('')}` : '');
  return group('Freunde', friends) + group('Weitere Personen', others);
}

const checkedValues = id => [...$(id).querySelectorAll('input:checked:not(:disabled)')].map(i => i.value);

// ── Teilen ────────────────────────────────────────────────────────────

/** Personen auswählen, die das Event bekommen sollen. @param {string} eventId */
export async function openShareModal(eventId) {
  try {
    const directory = (await apiCall('/api/directory')).filter(p => !isMe(p));
    const ev = getEvent(eventId);
    if (!ev) return;
    const members = new Set((ev.members || []).map(p => p.id));
    _shareEventId = eventId;
    const row = p => personRowHtml(p, {
      type: 'checkbox', name: 'share-user', checked: members.has(p.id), disabled: members.has(p.id),
      info: members.has(p.id) ? 'Hat das Event bereits' : '',
    });
    $('share-list').innerHTML = directory.length ? personGroupsHtml(directory, row) : noAccountsHtml();
    $('share-save').hidden = directory.every(p => members.has(p.id));
    openModal('share-modal');
  } catch (err) { showAlert(err.message, 'Fehler'); }
}

/** Event an die gewählten Personen weitergeben. */
export async function saveShares() {
  const ids = checkedValues('share-list');
  if (!ids.length) { showAlert('Bitte wähle mindestens eine Person aus.'); return; }
  if (await run(() => apiCall(`/api/events/${encodeURIComponent(_shareEventId)}/members`, 'POST', { user_ids: ids }))) {
    closeModal('share-modal');
  }
}

// ── Ticket für jemanden ───────────────────────────────────────────────

/**
 * Dialog öffnen, um bei einer anderen Person „Tickets gekauft“ anzufragen.
 * @param {string} eventId
 * @param {string} [concertId] leer beim Festival
 */
export async function openTicketModal(eventId, concertId = '') {
  try {
    const directory = (await apiCall('/api/directory')).filter(p => !isMe(p));
    const ev = getEvent(eventId);
    const concert = concertId ? ev?.concerts?.find(c => c.id === concertId) : null;
    if (!ev || (concertId && !concert)) return;
    const where = concert || ev;
    const people = new Map(concertPeople(ev, concert).map(a => [a.id, a]));
    _ticket = { eventId, concertId };
    $('ticket-event').textContent = [eventTitle(ev), where.date ? fmtDateShort(where.date, { weekday: true }) : '', where.venue, where.city]
      .filter(Boolean).join(' · ');
    $('ticket-list').innerHTML = directory.length ? personGroupsHtml(directory, p => {
      const a = people.get(p.id);
      const info = a?.status === 'tickets' ? 'Hat schon Tickets' : a?.pending ? 'Schon angefragt' : '';
      return personRowHtml(p, { type: 'radio', name: 'ticket-user', disabled: !!info, info });
    }) : noAccountsHtml();
    $('ticket-message').value = '';
    $('ticket-form').hidden = !directory.length;
    openModal('ticket-modal');
  } catch (err) { showAlert(err.message, 'Fehler'); }
}

/** Anfrage abschicken. */
export async function sendTicketRequest() {
  const [userId] = checkedValues('ticket-list');
  if (!userId) { showAlert('Bitte wähle eine Person aus.'); return; }
  const { eventId, concertId } = _ticket;
  if (await run(() => apiCall(`/api/events/${encodeURIComponent(eventId)}/ticket-requests`, 'POST',
    { user_id: userId, concert_id: concertId, message: $('ticket-message').value.trim() }))) closeModal('ticket-modal');
}

/** Eigene offene Anfrage zurückziehen. @param {string} requestId */
export function withdrawTicketRequest(requestId) {
  showConfirm('Ticket-Anfrage zurückziehen?', () => run(() =>
    apiCall('/api/ticket-requests/' + encodeURIComponent(requestId), 'DELETE')), 'Anfrage zurückziehen');
}

/**
 * Anfrage annehmen. Hat man das Event schon selbst angelegt, wird vorher
 * gefragt, ob beide zusammengelegt werden sollen.
 * @param {string} requestId
 */
export function acceptTicketRequest(requestId) {
  const url = `/api/ticket-requests/${encodeURIComponent(requestId)}/accept`;
  const notif = state.serverNotifs.find(n => n.request?.id === requestId);
  const accept = from => run(() => (from
    ? withServerRatings(() => apiCall(url, 'POST', { merge_from: from }))
    : apiCall(url, 'POST', {})));
  if (notif?.duplicates?.length) askMerge(notif, accept);
  else accept('');
}

/** Anfrage ablehnen. @param {string} requestId */
export function declineTicketRequest(requestId) {
  run(() => apiCall(`/api/ticket-requests/${encodeURIComponent(requestId)}/decline`, 'POST', {}));
}

// ── Zusammenlegen ─────────────────────────────────────────────────────

/**
 * Nachfragen, ob ein eigener, gleicher Eintrag im Event der anderen aufgehen soll.
 * @param {any} notif Benachrichtigung mit `event` und `duplicates`
 * @param {(from: string) => void} onChoice ID des eigenen Eintrags, leer = getrennt lassen
 */
function askMerge(notif, onChoice) {
  const dups = notif.duplicates;
  $('merge-event').textContent = notif.event?.title || 'Event';
  $('merge-list').innerHTML = dups.map((d, i) => `<label class="acc-row person-row">
      <input type="radio" name="merge-from" value="${esc(d.id)}"${i ? '' : ' checked'}>
      <span class="acc-row-main">${esc(d.title)}</span>
    </label>`).join('');
  const choose = from => { closeModal('merge-modal'); onChoice(from); };
  $('merge-yes').onclick = () => choose(checkedValues('merge-list')[0]);
  $('merge-no').onclick = () => choose('');
  openModal('merge-modal');
}

/** Zusammenlegen für ein bereits sichtbares Event anbieten. @param {string} notifId */
export function openMergeModal(notifId) {
  const notif = state.serverNotifs.find(n => n.id === notifId);
  if (!notif?.event || !notif.duplicates?.length) return;
  askMerge(notif, from => {
    if (from) run(() => withServerRatings(() => apiCall(`/api/events/${encodeURIComponent(notif.event.id)}/merge`, 'POST', { from })));
  });
}

/**
 * Richtung beim Zusammenlegen zweier eigener Duplikate: in das Event mit mehr
 * Beteiligten (das geteilte), bei Gleichstand in das ältere.
 * @param {any} a
 * @param {any} b
 * @param {any[]} events eigene Events in der Reihenfolge des Servers (älteste zuerst)
 * @returns {{target: any, source: any}}
 */
export function mergeDirection(a, b, events) {
  const count = ev => (ev.members || []).length;
  if (count(a) !== count(b)) return count(a) > count(b) ? { target: a, source: b } : { target: b, source: a };
  const age = ev => { const i = events.findIndex(e => e.id === ev.id); return i < 0 ? Infinity : i; };
  return age(a) <= age(b) ? { target: a, source: b } : { target: b, source: a };
}

/**
 * Hinweis in der Detailansicht, wenn das Event doppelt in der eigenen Liste steht.
 * @param {any} ev
 * @returns {string}
 */
export function duplicateHintHtml(ev) {
  const dups = (ev.duplicates || []).filter(d => getEvent(d.id));
  if (!dups.length) return '';
  return dups.map(d => `<div class="detail-share-row detail-duplicate">
    <span class="detail-share-info">Dieses Event steht doppelt in deiner Liste: ${esc(d.title)}</span>
    <button class="btn-sm" onclick="mergeDuplicate(${jsArg(ev.id)},${jsArg(d.id)})">Zusammenlegen</button>
  </div>`).join('');
}

/**
 * Zwei eigene Duplikate nach Rückfrage zusammenlegen.
 * @param {string} eventId
 * @param {string} otherId
 */
export function mergeDuplicate(eventId, otherId) {
  const ev = getEvent(eventId), other = getEvent(otherId);
  if (!ev || !other) return;
  const { target, source } = mergeDirection(ev, other, state.allEvents);
  const shared = (target.members || []).length > 1 ? ' geteilte' : '';
  showConfirm(`„${eventTitle(source)}“ in das${shared} Event „${eventTitle(target)}“ zusammenlegen? `
    + 'Deine Tags, Bewertungen, Tickets und persönlichen Notizen ziehen um, der andere Eintrag verschwindet aus deiner Liste.',
  async () => {
    const ok = await run(() => withServerRatings(() => apiCall(`/api/events/${encodeURIComponent(target.id)}/merge`, 'POST', { from: source.id })));
    if (ok && state.openDetailId === source.id) window.openDetail?.(target.id);
  }, 'Zusammenlegen');
}

// ── Verlassen ─────────────────────────────────────────────────────────

/** „Aus meiner Liste entfernen“ mit Nennung der Folge. @param {string} eventId */
export function confirmLeaveEvent(eventId) {
  const ev = getEvent(eventId);
  if (!ev) return;
  showConfirm(`„${eventTitle(ev)}“ aus deiner Liste entfernen? ${leaveConsequence(ev)}`,
    async () => { window.closeDetail?.(); await deleteEvent(eventId); loadNotifications(); }, 'Aus meiner Liste entfernen');
}

// ── Persönliche Notizen ───────────────────────────────────────────────

/** Persönliche Notiz bearbeiten. @param {string} eventId */
export function openNoteModal(eventId) {
  const ev = getEvent(eventId);
  if (!ev) return;
  _noteEventId = eventId;
  $('note-event').textContent = eventTitle(ev);
  $('note-text').value = ev.note || '';
  openModal('note-modal');
  $('note-text').focus();
}

/** Persönliche Notiz speichern; das gemeinsame Event ändert sich dadurch nicht. */
export async function saveNote() {
  const note = $('note-text').value.trim().slice(0, NOTE_MAX);
  const id = _noteEventId;
  try {
    const ev = await apiCall(`/api/events/${encodeURIComponent(id)}/note`, 'PUT', { note });
    const current = getEvent(id);
    if (ev?.id === id) replaceEvent(ev);
    else if (current) replaceEvent({ ...current, note });
    closeModal('note-modal');
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) { await handleEventError(err, 'Deine Notiz steht noch im Formular.'); }
}

// ── Detailansicht ─────────────────────────────────────────────────────

/**
 * Offene Anfragen eines Termins, die das eigene Konto betreffen, mit Aktionen.
 * @param {any} ev
 * @param {string} concertId leer beim Festival
 * @returns {string}
 */
export function ownRequestsHtml(ev, concertId) {
  return (ev.requests || []).filter(r => (r.concert_id || '') === concertId && (isMe(r.from) || isMe(r.to))).map(r => {
    const mine = isMe(r.from);
    const message = r.message ? `<div class="request-message">${esc(r.message)}</div>` : '';
    return `<div class="request-row">
      <div class="acc-row-main">
        <div>${mine ? `Du hast „Tickets gekauft“ für ${esc(r.to?.name)} angefragt.` : `${esc(r.from?.name)} hat Tickets für dich eingetragen.`}</div>
        ${message}
      </div>
      <div class="acc-row-actions" data-request="${esc(r.id)}">${mine
        ? '<button type="button" class="btn-sm" data-request-action="withdraw">Zurückziehen</button>'
        : `<button type="button" class="btn-sm primary" data-request-action="accept">${icon('check')} Annehmen</button>
           <button type="button" class="btn-sm" data-request-action="decline">Ablehnen</button>`}</div>
    </div>`;
  }).join('');
}

// Gilt für Detailansicht und Glocke.
document.addEventListener('click', e => {
  const btn = /** @type {any} */ (e.target).closest?.('[data-request-action]');
  if (!btn) return;
  const id = btn.closest('[data-request]').dataset.request;
  if (btn.dataset.requestAction === 'accept') acceptTicketRequest(id);
  else if (btn.dataset.requestAction === 'decline') declineTicketRequest(id);
  else withdrawTicketRequest(id);
});
