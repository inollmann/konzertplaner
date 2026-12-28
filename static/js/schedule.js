// ══════════════════════════════════════════════════════════════════════
// schedule.js — Spielplan eines Festivals ansehen und Auftritte auswählen
//
// Der Plan gehört allen Beteiligten, die Auswahl nur dem eigenen Konto. Wer sie
// freigibt, zeigt sie seinen Freunden; was der Server davon liefert, ist schon auf
// die Auftritte im eigenen Plan umgerechnet.
// Bearbeiten und Import aus einem Bild: schedule-editor.js.
// Namen und Bühnen sind fremde Inhalte und werden escaped.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc, favouriteCheck, fmtDateShort, jsArg, localIso } from './utils.js';
import { openModal, closeModal } from './ui.js';
import { apiCall, handleEventError, replaceEvent } from './api.js';
import { icon } from './icons.js';
import { avatarHtml, avatarStackHtml } from './avatar.js';
import { nameList, sharingEnabled } from './access.js';
import { byTime, clock, comparePicks, conflicts, currentDay, daysOf, spans, stageColors, stagesOf } from './schedule-data.js';

const $ = id => document.getElementById(id);
const NARROW = '(max-width: 640px)';
/** Höhe einer Minute; 30 Minuten müssen für Band und Uhrzeit reichen. */
const PX = 1.4;

/** @typedef {{id: string, name: string, avatar: string|null, picks: string[], missing: any[]}} Friend */
/** `friends`: `null`, solange nichts geladen ist. @type {{eventId: string, day: string, opener: any, friends: Friend[]|null, failed: boolean, unfolded: Map<string, boolean>}|null} */
let _open = null;

// ── Eigene Auswahl ────────────────────────────────────────────────────

/** Auswahl, die noch nicht gespeichert ist, je Event. @type {Map<string, string[]>} */
const _unsaved = new Map();

const picksOf = ev => _unsaved.get(ev.id) ?? ev.schedule_picks ?? [];

/** Speichert nacheinander, damit keine ältere Antwort eine neuere überschreibt. */
let _last = Promise.resolve();
const inTurn = job => (_last = _last.then(job));

/** Auftritt wählen oder abwählen; angezeigt wird es sofort. */
function togglePick(ev, actId) {
  const picks = picksOf(ev);
  const running = _unsaved.has(ev.id);
  _unsaved.set(ev.id, picks.includes(actId) ? picks.filter(id => id !== actId) : [...picks, actId]);
  draw();
  if (!running) inTurn(() => savePicks(ev.id));
}

/** Immer nur eine Anfrage; was währenddessen dazukommt, geht mit der nächsten mit. */
async function savePicks(eventId) {
  try {
    let sent, ev;
    do {
      sent = _unsaved.get(eventId);
      ev = await apiCall(`/api/events/${encodeURIComponent(eventId)}/schedule-picks`, 'PUT', { picks: sent });
    } while (_unsaved.get(eventId) !== sent);
    _unsaved.delete(eventId);
    replaceEvent(ev);
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) {
    _unsaved.delete(eventId);
    await handleEventError(err);
  }
}

// ── Freunde ───────────────────────────────────────────────────────────

/** Eigene Auswahl freigeben oder wieder für sich behalten. @param {any} input */
export function shareSchedule(input) {
  const eventId = _open?.eventId, shared = input.checked;
  if (!eventId) return;
  input.disabled = true;
  inTurn(async () => {
    try {
      replaceEvent(await apiCall(`/api/events/${encodeURIComponent(eventId)}/schedule-shared`, 'PUT', { shared }));
      input.disabled = false; // erst danach zeigt das Neuzeichnen wieder den gespeicherten Stand
      window.dispatchEvent(new CustomEvent('datachange'));
    } catch (err) {
      input.disabled = false;
      await handleEventError(err);
    }
  });
}

/** Auswahl der Freunde holen. Ohne Netz bleibt stehen, was zuletzt da war. */
async function loadFriends() {
  const open = _open;
  if (!open || !sharingEnabled()) return;
  try {
    open.friends = await apiCall(`/api/events/${encodeURIComponent(open.eventId)}/schedule-friends`);
    open.failed = false;
  } catch {
    open.failed = !open.friends;
  }
  if (_open === open) draw();
}

const dayFriends = (day, acts) => (_open?.friends || []).map(f => ({
  ...f, picks: f.picks.filter(id => acts.some(a => a.id === id)), missing: f.missing.filter(a => a.day === day),
})).filter(f => f.picks.length || f.missing.length);

/** Je Freund: was ihr an diesem Tag zusammen seht und wo ihr euch trennt. */
function friendsHtml(acts, mine, friends) {
  if (_open?.failed) return '<p class="acc-hint">Die Auswahl deiner Freunde lässt sich gerade nicht laden.</p>';
  return friends.map(f => {
    const { together, splits } = comparePicks(acts, mine, f.picks);
    const short = [together.length ? `${together.length} zusammen` : 'nichts zusammen', splits.length ? `${splits.length}× getrennt` : ''].filter(Boolean).join(' · ');
    const lines = [
      together.length ? `<li>Zusammen: ${together.map(a => `<b>${esc(a.band)}</b> ${esc(a.start)}`).join(', ')}</li>` : '',
      ...splits.map(s => `<li>Getrennt ${clock(s.from)}–${clock(s.to)}: du bei <b>${esc(s.mine.band)}</b>, ${esc(f.name)} bei <b>${esc(s.theirs.band)}</b></li>`),
      f.missing.length ? `<li>Fehlt in deinem Plan: ${f.missing.map(a => `<b>${esc(a.band)}</b> ${esc(a.start)}`).join(', ')}</li>` : '',
      !together.length && !splits.length && f.picks.length
        ? `<li>${esc(f.name)} sieht: ${byTime(acts.filter(a => f.picks.includes(a.id))).map(a => `<b>${esc(a.band)}</b> ${esc(a.start)}`).join(', ')}</li>` : '',
    ].join('');
    return `<details class="schedule-friend" data-friend="${esc(f.id)}"${_open?.unfolded.get(f.id) ?? friends.length === 1 ? ' open' : ''}>
      <summary data-friend="${esc(f.id)}">${avatarHtml(f, { size: 28, decorative: true })}<span class="schedule-friend-name">${esc(f.name)}</span><span class="schedule-friend-sum">${short}</span>${icon('chevron-right')}</summary>
      <ul>${lines}</ul></details>`;
  }).join('');
}

/** Schalter und Hinweis, wer die eigene Auswahl sieht. */
function drawSharing(ev) {
  const on = !!ev.schedule_shared, input = $('schedule-share');
  $('schedule-share-row').hidden = !sharingEnabled();
  if (!input.disabled) input.checked = on;
  $('schedule-hint').textContent = `Tippe an, was du sehen willst. ${!on || !sharingEnabled() ? 'Deine Auswahl siehst nur du.'
    : ev.friends_hidden ? 'Das Event ist im Freundschafts-Feed unsichtbar. Deshalb sehen deine Auswahl nur Freunde, die an diesem Event beteiligt sind.'
      : 'Deine Auswahl sehen alle deine Freunde, die dieses Festival in ihrer Liste haben.'}`;
}

// ── Texte ─────────────────────────────────────────────────────────────

const dayLabel = day => fmtDateShort(day, { weekday: true });
const timeText = act => (act.end ? `${act.start}–${act.end}` : act.start);
const stageText = act => act.stage || 'Bühne offen';

/** Überschneidungen in Worten. @param {ReturnType<typeof conflicts>} list */
function conflictsHtml(list, withDay) {
  if (!list.length) return '';
  return `<ul class="schedule-conflicts">${list.map(({ a, b, from, to }) =>
    `<li>${esc(`${withDay ? `${dayLabel(a.day)}: ` : ''}${a.band} und ${b.band} überschneiden sich von ${clock(from)} bis ${clock(to)} Uhr.`)}</li>`).join('')}</ul>`;
}

// ── Detailansicht ─────────────────────────────────────────────────────

/** Block unter einem Festival: anlegen oder öffnen, dazu die eigene Auswahl. @param {any} ev */
export function scheduleHtml(ev) {
  const acts = ev.schedule || [];
  const past = !!ev.date && (ev.end_date || ev.date) < localIso(new Date());
  if (!acts.length && past) return '';
  if (!acts.length) {
    return `<div class="detail-schedule"><span class="detail-people-text">${icon('list')} Spielplan</span>
      <button type="button" class="btn-sm" onclick="openScheduleEditor(${jsArg(ev.id)})">${icon('plus')} Spielplan anlegen</button></div>`;
  }
  const picks = picksOf(ev);
  const chosen = byTime(acts.filter(a => picks.includes(a.id)));
  const days = daysOf(acts), colorOf = stageColors(acts);
  const lists = daysOf(chosen).map(day => `${days.length > 1 ? `<div class="schedule-own-day">${esc(dayLabel(day))}</div>` : ''}
    <ul>${chosen.filter(a => a.day === day).map(a => `<li><span class="schedule-own-time">${esc(timeText(a))}</span> <b>${esc(a.band)}</b> <span class="schedule-own-stage ${colorOf(a.stage)}">${esc(stageText(a))}</span></li>`).join('')}</ul>`).join('');
  return `<div class="detail-schedule">
    <span class="detail-people-text">${icon('list')} Spielplan${chosen.length ? ' · deine Auswahl' : ''}</span>
    <button type="button" class="btn-sm" onclick="openSchedule(${jsArg(ev.id)})">Spielplan öffnen</button>
    ${chosen.length ? `<div class="schedule-own">${lists}${conflictsHtml(conflicts(acts, picks), days.length > 1)}</div>` : ''}
  </div>`;
}

// ── Fenster ───────────────────────────────────────────────────────────

/** Spielplan öffnen. @param {string} eventId */
export function openSchedule(eventId) {
  const ev = getEvent(eventId);
  if (!ev?.schedule?.length) return;
  _open = { eventId, day: currentDay(daysOf(ev.schedule), new Date()), opener: document.activeElement, friends: null, failed: false, unfolded: new Map() };
  $('schedule-title').textContent = ev.name;
  $('schedule-body').scrollTop = 0;
  draw();
  openModal('schedule-modal');
  $('schedule-close').focus();
  loadFriends();
}

/** Schließen. @returns {string} Event, dessen Plan zu sehen war */
export function closeSchedule() {
  if (!_open) return '';
  const { eventId, opener } = _open;
  _open = null;
  closeModal('schedule-modal');
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  return eventId;
}

/** Alle Klicks im Fenster. @param {any} e */
export function scheduleClick(e) {
  const btn = e.target.closest('button[data-act], button[data-day]');
  const ev = _open && getEvent(_open.eventId);
  if (!btn || !ev) return;
  if (btn.dataset.act) { togglePick(ev, btn.dataset.act); return; }
  _open.day = btn.dataset.day;
  draw();
  $('schedule-body').scrollTo?.({ top: 0 });
}

/** Neu zeichnen, ohne dass der Fokus verloren geht. */
function draw() {
  const ev = _open && getEvent(_open.eventId);
  if (!_open) return;
  if (!ev?.schedule?.length) { closeSchedule(); return; }
  const days = daysOf(ev.schedule);
  if (!days.includes(_open.day)) _open.day = days[0];
  const focus = /** @type {any} */ (document.activeElement)?.dataset || {};

  $('schedule-days').hidden = days.length < 2;
  $('schedule-days').innerHTML = days.map(day =>
    `<button type="button" data-day="${esc(day)}" class="${day === _open.day ? 'active' : ''}" aria-pressed="${day === _open.day}">${esc(dayLabel(day))}</button>`).join('');
  const picks = picksOf(ev);
  const clashes = conflicts(ev.schedule, picks).filter(c => c.a.day === _open.day);
  $('schedule-conflicts').innerHTML = conflictsHtml(clashes, false);
  const acts = ev.schedule.filter(a => a.day === _open.day);
  drawSharing(ev);
  for (const d of /** @type {any} */ (document.querySelectorAll('#schedule-friends details'))) _open.unfolded.set(d.dataset.friend, d.open);
  const friends = dayFriends(_open.day, acts);
  $('schedule-friends').innerHTML = friendsHtml(acts, picks, friends);
  const isFav = favouriteCheck(state.artists);
  const colorOf = stageColors(ev.schedule);
  const narrow = !!window.matchMedia?.(NARROW).matches;
  const button = act => actButton(act, { picked: picks.includes(act.id), clashes, isFav, color: colorOf(act.stage), friends: friends.filter(f => f.picks.includes(act.id)), narrow });
  $('schedule-body').innerHTML = narrow ? listHtml(acts, button) : tableHtml(acts, button, colorOf);

  const key = ['act', 'day', 'friend'].find(k => focus[k]), value = key && focus[key];
  if (value) /** @type {any} */ ([...document.querySelectorAll(`#schedule-modal :is(button, summary)[data-${key}]`)].find((/** @type {any} */ b) => b.dataset[key] === value))?.focus({ preventScroll: true });
}

function actButton(act, { picked, clashes, isFav, color, friends, narrow }) {
  const others = clashes.flatMap(({ a, b }) => (a.id === act.id ? [b.band] : b.id === act.id ? [a.band] : []));
  const clash = others.length ? `Überschneidung mit ${others.join(', ')}` : '';
  const fav = isFav(act.band);
  const label = [act.band, act.end ? `${act.start} bis ${act.end} Uhr` : `ab ${act.start} Uhr`, stageText(act), fav ? 'in deinen Favoriten' : '', friends.length ? `auch gewählt von ${nameList(friends)}` : '', clash].filter(Boolean).join(', ');
  return `<button type="button" class="schedule-act ${color}${clash ? ' is-clash' : ''}" data-act="${esc(act.id)}" aria-pressed="${picked}" aria-label="${esc(label)}" title="${esc([act.band, timeText(act), clash].filter(Boolean).join(' · '))}">
    <span class="schedule-band${fav ? ' is-fav' : ''}">${esc(act.band)}</span>
    <span class="schedule-meta"><span>${esc(timeText(act))}</span><span class="schedule-stage">${esc(stageText(act))}</span>${avatarStackHtml(friends, { size: 16, max: narrow ? 4 : 2 })}</span>
    ${clash ? `<span class="schedule-clash">${esc(clash)}</span>` : ''}
    ${picked ? icon('check') : ''}
  </button>`;
}

/** Am Handy der Reihe nach: Für mehrere Bühnen nebeneinander sind die Namen zu lang. */
function listHtml(acts, button) {
  return `<ul class="schedule-list">${byTime(acts).map(a => `<li>${button(a)}</li>`).join('')}</ul>`;
}

/** Eine Spalte je Bühne, die Höhe entspricht der Zeit. */
function tableHtml(acts, button, colorOf) {
  const times = spans(acts);
  const all = [...times.values()];
  const first = Math.floor(Math.min(...all.map(t => t.from)) / 60) * 60;
  const last = Math.ceil(Math.max(...all.map(t => t.to)) / 60) * 60;
  const hours = Array.from({ length: (last - first) / 60 + 1 }, (_, i) => first + i * 60);
  const y = t => Math.round((t - first) * PX);
  const stages = stagesOf(acts);
  return `<div class="schedule-table" style="--stages:${stages.length};--hour:${60 * PX}px">
    <div class="schedule-axis" aria-hidden="true" style="height:${y(last)}px">${hours.map(t => `<span style="top:${y(t)}px">${clock(t)}</span>`).join('')}</div>
    ${stages.map(stage => `<section aria-label="${esc(stage || 'Bühne offen')}">
      <h3 class="${colorOf(stage)}">${esc(stage || 'Bühne offen')}</h3>
      <ul style="height:${y(last)}px">${byTime(acts.filter(a => a.stage === stage)).map(a => {
    const t = times.get(a.id);
    return `<li style="top:${y(t.from)}px;height:${Math.max(y(t.to) - y(t.from) - 2, 20)}px"${t.to - t.from < 35 ? ' class="is-short"' : ''}>${button(a)}</li>`;
  }).join('')}</ul></section>`).join('')}
  </div>`;
}

window.addEventListener('datachange', () => { if (_open) draw(); });
// Auf dem Festival bleibt der Plan oft offen, während das Handy in der Tasche steckt.
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadFriends(); });
window.matchMedia?.(NARROW).addEventListener?.('change', () => { if (_open) draw(); });
