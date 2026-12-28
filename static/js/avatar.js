// ══════════════════════════════════════════════════════════════════════
// avatar.js — runde Profilbilder, einzeln und als Stapel je Konzert
//
// Einzige Stelle, an der Personen als Bild dargestellt werden. Der Status
// steckt nie nur in der Ringfarbe: dazu kommen ein Zeichen und ein Text.
// ══════════════════════════════════════════════════════════════════════

import { esc, imgUrl } from './utils.js';
import { icon } from './icons.js';
import { sharingEnabled, otherMembers } from './access.js';

/** @typedef {{id:string, name:string, avatar:string|null, status?:string, pending?:boolean}} Attendee */

const STATUS_LABEL = { tickets: 'Tickets gekauft', watchlist: 'Merkliste' };
/** Ab der nächsten Person steht „+n“. */
const STACK_MAX = 4;

/**
 * Erster Buchstabe eines Namens; Emojis und zusammengesetzte Zeichen bleiben
 * ganz, unsichtbare Zeichen am Anfang zählen nicht.
 * @param {string|null|undefined} name
 * @returns {string}
 */
export function avatarInitial(name) {
  const s = String(name ?? '').normalize('NFC').replace(/^[\s\p{C}\p{M}]+/u, '');
  const seg = typeof Intl.Segmenter === 'function'
    ? [...new Intl.Segmenter('de', { granularity: 'grapheme' }).segment(s.slice(0, 64))][0]?.segment
    : [...s][0];
  if (!seg) return '?';
  // Gestapelte Akzente würden aus dem Kreis ragen; Emoji-Folgen sind kürzer.
  const first = [...seg].length > 12 ? [...seg][0] : seg;
  const upper = first.toLocaleUpperCase('de');
  return [...upper].length > [...first].length ? first : upper; // „ß“ bleibt „ß“
}

/**
 * Status als Text: „Merkliste, Tickets angefragt“.
 * @param {Attendee} a
 * @returns {string}
 */
export function statusLabel(a) {
  return [STATUS_LABEL[a.status] || '', a.pending ? 'Tickets angefragt' : ''].filter(Boolean).join(', ');
}

/**
 * Rundes Profilbild oder der erste Buchstabe.
 * @param {Attendee|null|undefined} person
 * @param {{size?: number, decorative?: boolean}} [opts] `decorative`: der Name steht daneben
 * @returns {string}
 */
export function avatarHtml(person, { size = 32, decorative = false } = {}) {
  const status = person?.status && Object.hasOwn(STATUS_LABEL, person.status) ? person.status : '';
  const cls = [status && `is-${status}`, person?.pending && 'is-pending'].filter(Boolean).join(' ');
  const text = person ? [person.name, statusLabel(person)].filter(Boolean).join(': ') : 'Unbekannt';
  const mark = person?.pending ? 'clock' : status === 'tickets' ? 'check' : status ? 'star-filled' : '';
  return `<span class="avatar ${cls}" style="--avatar-size:${Number(size)}px" ${decorative
    ? 'aria-hidden="true"' : `role="img" aria-label="${esc(text)}" title="${esc(text)}"`}>` +
    `<span class="avatar-face"><span class="avatar-initial" aria-hidden="true">${esc(avatarInitial(person?.name))}</span>` +
    `${person?.avatar ? `<img src="${imgUrl(person.avatar)}" alt="" loading="lazy">` : ''}</span>` +
    `${mark ? `<span class="avatar-mark">${icon(mark)}</span>` : ''}</span>`;
}

// Fehlt das Bild (gelöscht, offline), bleibt der Buchstabe darunter sichtbar.
document.addEventListener('error', e => {
  const img = /** @type {any} */ (e.target);
  if (img?.matches?.('.avatar img')) img.remove();
}, true);

const rank = a => (a.status === 'tickets' ? 0 : a.status ? 1 : 2);

/**
 * Personen mit Tag oder offener Ticket-Anfrage für ein Konzert bzw. Festival,
 * Tickets zuerst.
 * @param {any} ev
 * @param {any} [concert] fehlt beim Festival
 * @returns {Attendee[]}
 */
export function concertPeople(ev, concert = null) {
  const out = (concert || ev).attendees?.map(a => ({ ...a })) || [];
  for (const r of ev.requests || []) {
    if ((r.concert_id || '') !== (concert ? concert.id : '') || !r.to) continue;
    const known = out.find(a => a.id === r.to.id);
    if (known) known.pending = known.status !== 'tickets';
    else out.push({ ...r.to, pending: true });
  }
  return out.sort((a, b) => rank(a) - rank(b));
}

/**
 * Personen über alle Termine eines Events, je Person der stärkste Status.
 * @param {any} ev
 * @returns {Attendee[]}
 */
export function eventPeople(ev) {
  const all = ev.event_type === 'festival' ? concertPeople(ev) : (ev.concerts || []).flatMap(c => concertPeople(ev, c));
  const byId = new Map();
  for (const a of all) {
    const seen = byId.get(a.id);
    if (!seen || rank(a) < rank(seen)) byId.set(a.id, a);
  }
  return [...byId.values()].sort((a, b) => rank(a) - rank(b));
}

/** In Listen erscheinen Personen erst, wenn außer dem eigenen Konto jemand dabei ist. */
export function showsPeople(ev) {
  return sharingEnabled() && (otherMembers(ev).length > 0 || (ev.requests || []).length > 0);
}

/**
 * Überlappender Stapel, ab fünf Personen mit „+n“.
 * @param {Attendee[]} people
 * @param {{size?: number, max?: number}} [opts] `max`: ab der nächsten Person steht „+n“
 * @returns {string}
 */
export function avatarStackHtml(people, { size = 24, max = STACK_MAX } = {}) {
  if (!people.length) return '';
  const rest = people.slice(max);
  const restText = rest.map(a => [a.name, statusLabel(a)].filter(Boolean).join(': ')).join('\n');
  return `<span class="avatar-stack" style="--avatar-size:${Number(size)}px">${
    people.slice(0, max).map(a => avatarHtml(a, { size })).join('')}${
    rest.length ? `<span class="avatar-more" role="img" aria-label="${esc(restText.replace(/\n/g, '; '))}" title="${esc(restText)}">+${rest.length}</span>` : ''}</span>`;
}

/**
 * Wer dabei ist, als Satz: „Tickets gekauft: Anna, Tim · Merkliste: Bo“. Nicht HTML-escaped.
 * @param {Attendee[]} people
 * @returns {string}
 */
export function peopleText(people) {
  const part = (label, list) => (list.length ? `${label}: ${list.map(a => a.name).join(', ')}` : '');
  return [
    part(STATUS_LABEL.tickets, people.filter(a => a.status === 'tickets')),
    part(STATUS_LABEL.watchlist, people.filter(a => a.status === 'watchlist')),
    part('Tickets angefragt', people.filter(a => a.pending)),
  ].filter(Boolean).join(' · ');
}
