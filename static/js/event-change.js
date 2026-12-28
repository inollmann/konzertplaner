// ══════════════════════════════════════════════════════════════════════
// event-change.js — abgesagte und verlegte Konzerte laut Eventim
//
// Der Server vergleicht Events mit Eventim und liefert Abweichungen je Konzert
// bzw. Festival als `change`. Die App gibt sie immer als Aussage von Eventim
// wieder und ändert nichts von selbst: Neues Datum und neuen Ort übernimmt erst
// ein Klick, bei einer Absage bleiben Tags und Tickets, wie sie sind.
// ══════════════════════════════════════════════════════════════════════

import { esc, fmtDateLong, jsArg, safeUrl } from './utils.js';
import { apiCall, handleEventError, reloadCatalogue, replaceEvent } from './api.js';
import { icon } from './icons.js';

/** Laufende Übernahmen, gegen Doppelklicks. @type {Set<string>} */
const _applying = new Set();

const place = (venue, city) => [venue, city].filter(Boolean).join(', ');
const dayText = c => [[c.date, c.end_date !== c.date && c.end_date].filter(Boolean).map(fmtDateLong).join(' – '),
  c.time && `${c.time} Uhr`].filter(Boolean).join(', ');

/** @param {any} change @returns {'cancelled'|'date'|'place'|null} das Wichtigste zuerst */
function changeKind(change) {
  if (!change) return null;
  return change.cancelled ? 'cancelled' : change.date ? 'date' : place(change.venue, change.city) ? 'place' : null;
}

const LABELS = { cancelled: 'Abgesagt', date: 'Verlegt', place: 'Neuer Ort' };
const TITLES = { cancelled: 'Laut Eventim abgesagt', date: 'Laut Eventim verlegt', place: 'Neuer Ort laut Eventim' };

/** „Laut Eventim verlegt“ usw., leer ohne Änderung. @param {any} change @returns {string} */
export function changeTitle(change) {
  const kind = changeKind(change);
  return kind ? TITLES[kind] : '';
}

/**
 * Sätze für die Detailansicht. Nicht HTML-escaped.
 * @param {any} change
 * @param {any} [current] Konzert oder Festival, wie es gespeichert ist
 * @returns {string[]}
 */
export function changeTexts(change, current = {}) {
  const kind = changeKind(change);
  if (!kind) return [];
  if (kind === 'cancelled') return [TITLES.cancelled];
  const where = place(change.venue, change.city);
  // Die Uhrzeit steht beim neuen Datum. Ändert sich nur der Ort, gehört eine andere Uhrzeit dorthin.
  const time = kind === 'place' && change.time && change.time !== current.time ? `, ${change.time} Uhr` : '';
  return [change.date && `${TITLES.date}: ${dayText(change)}`, where && `${TITLES.place}: ${where}${time}`].filter(Boolean);
}

/**
 * Alt und neu für eine Benachrichtigung. Nicht HTML-escaped.
 * @param {any} change `change` einer Benachrichtigung `event_change`
 * @returns {{same: string, steps: {from: string, to: string}[]}} `same`: was gleich bleibt
 */
export function changeSteps(change) {
  const kind = changeKind(change);
  const c = change || {};
  const oldDate = fmtDateLong(c.old_date), oldPlace = place(c.old_venue, c.old_city);
  const newDate = kind === 'cancelled' || !c.date ? '' : dayText(c);
  const newPlace = kind === 'cancelled' ? '' : place(c.venue, c.city);
  return {
    same: [newDate ? '' : oldDate, newPlace ? '' : oldPlace].filter(Boolean).join(' · '),
    steps: [{ from: oldDate, to: newDate }, { from: oldPlace, to: newPlace }].filter(s => s.to),
  };
}

/** Kurze Marke in der Terminzeile; der Karte gibt changeTitle() den hörbaren Text. @param {any} change */
export function changeMarkerHtml(change) {
  const kind = changeKind(change);
  if (!kind) return '';
  return `<div class="cr-change is-${kind}" title="${TITLES[kind]}">${icon(kind === 'cancelled' ? 'circle-x' : kind === 'date' ? 'calendar' : 'map-pin')} ${LABELS[kind]}</div>`;
}

/**
 * Hinweis in der Detailansicht.
 * @param {any} ev
 * @param {any} [concert] fehlt beim Festival
 * @returns {string}
 */
export function changeNoticeHtml(ev, concert = null) {
  const current = concert || ev;
  const { change } = current;
  const kind = changeKind(change);
  if (!kind) return '';
  const link = safeUrl(change.link);
  const apply = kind === 'cancelled' ? '' : `<button type="button" class="btn-sm primary" onclick="applyEventChange(${jsArg(ev.id)},${jsArg(concert ? concert.id : '')},this)">${icon('check')} Übernehmen</button>`;
  return `<div class="detail-change is-${kind}">
    <div class="detail-change-text">${changeTexts(change, current).map(t => `<div>${esc(t)}</div>`).join('')}</div>
    ${link || apply ? `<div class="detail-change-actions">
      ${link ? `<a class="btn-sm" href="${esc(link)}" target="_blank" rel="noopener">${icon('arrow-up-right')} Auf Eventim ansehen</a>` : ''}
      ${apply}
    </div>` : ''}
  </div>`;
}

/**
 * Neues Datum und neuen Ort von Eventim übernehmen.
 * @param {string} eventId
 * @param {string} concertId leer beim Festival
 * @param {HTMLButtonElement} [button]
 */
export async function applyEventChange(eventId, concertId, button) {
  const key = JSON.stringify([eventId, concertId]);
  if (_applying.has(key)) return;
  _applying.add(key);
  if (button) button.disabled = true;
  try {
    replaceEvent(await apiCall(`/api/events/${encodeURIComponent(eventId)}/change`, 'POST', { concert_id: concertId || null }));
    window.dispatchEvent(new CustomEvent('datachange'));
    // Ein neuer Ort kann auch im Katalog neu sein.
    try {
      await reloadCatalogue();
      window.dispatchEvent(new CustomEvent('datachange'));
    } catch { /* offline: beim nächsten Laden */ }
  } catch (err) {
    await handleEventError(err);
  } finally {
    _applying.delete(key);
    if (button) button.disabled = false;
  }
}
