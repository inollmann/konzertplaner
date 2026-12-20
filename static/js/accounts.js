// ══════════════════════════════════════════════════════════════════════
// accounts.js — Konto, Benutzerverwaltung, Event-Freigaben, Abmelden
//
// Namen und Gerätekennungen stammen von anderen Personen und werden nur
// escaped ausgegeben. Zeilen-Aktionen laufen über data-Attribute und einen
// Listener je Liste statt über Inline-Handler.
// ══════════════════════════════════════════════════════════════════════

import { state, getEvent } from './state.js';
import { esc } from './utils.js';
import { openModal, closeModal, closeDrawer, showAlert, showConfirm, copyText } from './ui.js';
import { apiCall, cancelPendingKv, saveKv, fetchAll, replaceEvent, handleEventError } from './api.js';
import { forgetAccount } from './session.js';
import { isAdmin, sharingEnabled } from './access.js';

/** @type {any[]} */
let _users = [];
let _shareEventId = null;

const $ = id => document.getElementById(id);
const fail = err => showAlert(err.message, 'Fehler');

/**
 * Zeitstempel als deutsches Datum mit Uhrzeit; Angaben ohne Zeitzone sind UTC.
 * @param {string|null|undefined} v
 * @returns {string}
 */
export function fmtTimestamp(v) {
  if (!v) return 'nie';
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : v + 'Z');
  if (Number.isNaN(d.getTime())) return 'unbekannt';
  return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * Lesbarer Gerätename aus einem User-Agent, z. B. „Chrome auf Android“.
 * @param {string} ua
 * @returns {string}
 */
export function deviceLabel(ua) {
  const pick = list => (list.find(([re]) => re.test(ua || '')) || [])[1];
  const browser = pick([[/Edg/, 'Edge'], [/OPR\//, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'],
    [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const os = pick([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'],
    [/Mac OS X/, 'Mac'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']]);
  if (!browser && !os) return 'Unbekanntes Gerät';
  return browser && os ? `${browser} auf ${os}` : (browser || os);
}

// ── Menü und Abmelden ─────────────────────────────────────────────────

/** Konto-Einträge im Menü passend zum angemeldeten Konto ein- oder ausblenden. */
export function updateAccountMenu() {
  $('account-menu').hidden = !sharingEnabled();
  $('drawer-users').hidden = !isAdmin();
}

/** Abmelden, persönliche Browserdaten löschen und zur Login-Seite wechseln. */
export async function logout() {
  const pending = cancelPendingKv();
  try {
    await apiCall('/api/auth/logout', 'POST');
  } catch {
    Object.entries(pending).forEach(([k, v]) => saveKv(k, v));
    showAlert('Abmelden fehlgeschlagen. Bitte versuche es erneut.');
    return;
  }
  forgetAccount();
  location.assign('/login');
}

// ── Mein Konto ────────────────────────────────────────────────────────

/** „Mein Konto“ öffnen. */
export function openAccountModal() {
  closeDrawer();
  $('acc-name').value = state.user.name;
  $('acc-username').value = state.user.username;
  $('acc-pw-form').reset();
  openModal('account-modal');
  loadSessions();
}

/** Anzeigename und Benutzername speichern. @param {Event} e */
export async function saveAccount(e) {
  e.preventDefault();
  try {
    const user = await apiCall('/api/account', 'PUT', {
      name: $('acc-name').value.trim(), username: $('acc-username').value.trim().toLowerCase(),
    });
    state.user = { ...state.user, ...user };
    $('acc-name').value = state.user.name;
    $('acc-username').value = state.user.username;
    showAlert('Konto gespeichert.');
  } catch (err) { fail(err); }
}

/** Passwort ändern; alle anderen Geräte werden dabei abgemeldet. @param {Event} e */
export async function changePassword(e) {
  e.preventDefault();
  const pw = $('acc-pw-new').value;
  if (pw !== $('acc-pw-repeat').value) { showAlert('Die neuen Passwörter stimmen nicht überein.'); return; }
  try {
    await apiCall('/api/account/password', 'PUT', { current: $('acc-pw-current').value, new: pw });
    $('acc-pw-form').reset();
    showAlert('Passwort geändert. Alle anderen Geräte wurden abgemeldet.');
    loadSessions();
  } catch (err) { fail(err); }
}

async function loadSessions() {
  const el = $('acc-sessions');
  try {
    const sessions = await apiCall('/api/account/sessions');
    el.innerHTML = sessions.map(s => `<div class="acc-row">
      <div class="acc-row-main">
        <div>${esc(deviceLabel(s.user_agent))}${s.current ? ' <span class="acc-chip">Dieses Gerät</span>' : ''}</div>
        <div class="acc-row-sub">Zuletzt aktiv: ${esc(fmtTimestamp(s.last_seen))}</div>
      </div>
      ${s.current ? '' : `<button type="button" class="btn-sm danger" data-session="${esc(s.id)}">Entfernen</button>`}
    </div>`).join('');
  } catch (err) {
    el.innerHTML = `<div class="acc-row-sub">${esc(err.message)}</div>`;
  }
  el.onclick = async e => {
    const btn = e.target.closest('[data-session]');
    if (!btn) return;
    try {
      await apiCall('/api/account/sessions/' + encodeURIComponent(btn.dataset.session), 'DELETE');
    } catch (err) { fail(err); }
    loadSessions();
  };
}

// ── Benutzerverwaltung ────────────────────────────────────────────────

/** Benutzerverwaltung öffnen (nur Admins). */
export function openUsersModal() {
  closeDrawer();
  $('users-link').hidden = true;
  openModal('users-modal');
  loadUsers();
}

async function loadUsers() {
  const list = $('users-list'), inv = $('users-invites');
  list.onclick = onUserAction;
  inv.onclick = onInviteAction;
  try {
    const [users, invites] = await Promise.all([apiCall('/api/users'), apiCall('/api/invites')]);
    _users = users;
    list.innerHTML = users.map(userRowHtml).join('');
    inv.innerHTML = invites.length ? invites.map(i => `<div class="acc-row">
      <div class="acc-row-main">
        <div>Erstellt am ${esc(fmtTimestamp(i.created_at))}</div>
        <div class="acc-row-sub">Gültig bis ${esc(fmtTimestamp(i.expires_at))}</div>
      </div>
      <button type="button" class="btn-sm danger" data-invite="${esc(i.id)}">Zurückziehen</button>
    </div>`).join('') : '<div class="acc-row-sub">Keine offenen Einladungen.</div>';
  } catch (err) {
    list.innerHTML = `<div class="acc-row-sub">${esc(err.message)}</div>`;
  }
}

function userRowHtml(u) {
  const self = u.id === state.user?.id;
  const chips = [self ? 'Du' : '', u.is_admin ? 'Admin' : '', u.disabled ? 'Gesperrt' : ''].filter(Boolean)
    .map(c => `<span class="acc-chip">${c}</span>`).join(' ');
  const events = u.event_count === 1 ? '1 Event' : `${Number(u.event_count) || 0} Events`;
  // Es gibt nur den ersten Admin; ihn und das eigene Konto schützt auch der Server.
  const actions = self || u.is_admin ? '' : `<div class="acc-row-actions" data-user="${esc(u.id)}">
      <button type="button" class="btn-sm" data-action="reset">Passwort-Link</button>
      <button type="button" class="btn-sm" data-action="toggle">${u.disabled ? 'Entsperren' : 'Sperren'}</button>
      <button type="button" class="btn-sm danger" data-action="delete">Löschen</button>
    </div>`;
  return `<div class="acc-row">
    <div class="acc-row-main">
      <div>${esc(u.name)} ${chips}</div>
      <div class="acc-row-sub">${esc(u.username)} · ${events} · Zuletzt aktiv: ${esc(fmtTimestamp(u.last_seen))}</div>
    </div>
    ${actions}
  </div>`;
}

async function onUserAction(e) {
  const btn = e.target.closest('[data-action]');
  const user = btn && _users.find(u => u.id === btn.closest('[data-user]').dataset.user);
  if (!user) return;
  const url = '/api/users/' + encodeURIComponent(user.id);
  const run = async (method, path = '', body = undefined) => {
    try {
      const data = await apiCall(url + path, method, body);
      if (data?.url) showLink(`Passwort-Link für ${user.name}`, data);
    } catch (err) { fail(err); }
    loadUsers();
  };
  if (btn.dataset.action === 'reset') run('POST', '/reset');
  else if (btn.dataset.action === 'toggle') {
    if (user.disabled) run('PUT', '', { disabled: false });
    else showConfirm(`Konto „${user.name}“ sperren? Alle Geräte werden abgemeldet, die Daten bleiben erhalten.`,
      () => run('PUT', '', { disabled: true }), 'Konto sperren');
  } else {
    const n = Number(user.event_count) || 0;
    showConfirm(`Konto „${user.name}“ löschen? Gelöscht werden auch ${n === 1 ? '1 eigenes Event' : `${n} eigene Events`} ` +
      'samt Freigaben für andere, außerdem Tags, gefolgte Artists, Bewertungen und Einstellungen. ' +
      'Das lässt sich nicht rückgängig machen.', () => run('DELETE'), 'Konto löschen');
  }
}

async function onInviteAction(e) {
  const btn = e.target.closest('[data-invite]');
  if (!btn) return;
  try {
    await apiCall('/api/invites/' + encodeURIComponent(btn.dataset.invite), 'DELETE');
    $('users-link').hidden = true;
  } catch (err) { fail(err); }
  loadUsers();
}

/** Einmaligen Einladungslink für ein neues Konto erzeugen. */
export async function createAccountInvite() {
  try {
    showLink('Einladungslink', await apiCall('/api/invites', 'POST'));
  } catch (err) { fail(err); }
  loadUsers();
}

function showLink(title, { url, expires_at }) {
  $('users-link').hidden = false;
  $('users-link-title').textContent = title;
  $('users-link-url').value = location.origin + url;
  $('users-link-note').textContent =
    `Einmalig nutzbar, gültig bis ${fmtTimestamp(expires_at)}. Der Link wird nur jetzt angezeigt.`;
  $('users-link-copy').textContent = 'Kopieren';
  $('users-link').scrollIntoView({ block: 'nearest' });
}

/** Den angezeigten Link in die Zwischenablage kopieren. */
export async function copyAccountLink() {
  const input = $('users-link-url');
  if (await copyText(input.value)) $('users-link-copy').textContent = 'Kopiert';
  else { input.focus(); input.select(); }
}

// ── Teilen ────────────────────────────────────────────────────────────

/** Freigaben eines eigenen Events bearbeiten. @param {string} eventId */
export async function openShareModal(eventId) {
  const ev = getEvent(eventId);
  if (!ev) return;
  try {
    const directory = await apiCall('/api/directory');
    const shares = new Map((ev.shares || []).map(s => [s.user_id, s]));
    // Freigaben für inzwischen gesperrte Konten mit anzeigen, sonst entfielen sie still.
    const people = [...directory, ...(ev.shares || []).filter(s => !directory.some(p => p.id === s.user_id))
      .map(s => ({ id: s.user_id, name: s.name }))];
    _shareEventId = eventId;
    $('share-list').innerHTML = people.length ? people.map(p => {
      const share = shares.get(p.id);
      const level = !share ? 'none' : (share.can_edit ? 'edit' : 'view');
      const opt = (v, label) => `<option value="${v}"${v === level ? ' selected' : ''}>${label}</option>`;
      return `<label class="acc-row share-row">
        <span class="acc-row-main">${esc(p.name)}</span>
        <select data-share-user="${esc(p.id)}">${opt('none', 'Kein Zugriff')}${opt('view', 'Ansehen')}${opt('edit', 'Bearbeiten')}</select>
      </label>`;
    }).join('') : `<div class="acc-row-sub">Es gibt noch keine anderen Konten.${isAdmin() ? ' Einladen kannst du im Menü unter „Benutzer“.' : ''}</div>`;
    $('share-save').hidden = !people.length;
    openModal('share-modal');
  } catch (err) { fail(err); }
}

/** Gewählte Freigaben speichern. */
export async function saveShares() {
  const shares = [...document.querySelectorAll('#share-list [data-share-user]')]
    .filter(s => s.value !== 'none')
    .map(s => ({ user_id: s.dataset.shareUser, can_edit: s.value === 'edit' }));
  try {
    replaceEvent(await apiCall(`/api/events/${encodeURIComponent(_shareEventId)}/shares`, 'PUT', { shares }));
    closeModal('share-modal');
    window.dispatchEvent(new CustomEvent('datachange'));
  } catch (err) { handleEventError(err); }
}

/** Freigabe eines fremden Events für das eigene Konto beenden. @param {string} eventId */
export function leaveShare(eventId) {
  showConfirm('Freigabe verlassen? Das Event verschwindet aus deiner Liste. Nur die Person, der es gehört, kann es dir erneut freigeben.', async () => {
    try {
      await apiCall(`/api/events/${encodeURIComponent(eventId)}/share`, 'DELETE');
      await fetchAll();
      window.dispatchEvent(new CustomEvent('datachange'));
    } catch (err) { handleEventError(err); }
  }, 'Freigabe verlassen');
}
