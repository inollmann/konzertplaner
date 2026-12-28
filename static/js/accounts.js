// ══════════════════════════════════════════════════════════════════════
// accounts.js — eigenes Konto und Profil, Benutzerverwaltung, Abmelden
//
// Namen und Gerätekennungen stammen von anderen Personen und werden nur
// escaped ausgegeben. Zeilen-Aktionen laufen über data-Attribute und einen
// Listener je Liste statt über Inline-Handler.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc } from './utils.js';
import { openModal, closeModal, closeDrawer, showAlert, showConfirm, copyText } from './ui.js';
import { apiCall, cancelPendingKv, restorePendingKv, reloadEvents } from './api.js';
import { fetchAuthStatus } from './auth.js';
import { avatarHtml } from './avatar.js';
import { forgetAccount } from './session.js';
import { isAdmin, sharingEnabled } from './access.js';
import { openCalendarFeed } from './calendar-feed.js';
import { dropSubscription, openPushSettings } from './push.js';

/** @type {any[]} */
let _users = [];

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

/** Menü passend zum angemeldeten Konto: Profil unten links (auch in der Säule), Admin-Einträge, Abmelden. */
export function updateAccountMenu() {
  $('account-menu').hidden = !sharingEnabled();
  $('drawer-users').hidden = !(sharingEnabled() && isAdmin());
  $('drawer-admin').hidden = !isAdmin();
  $('drawer-design-tool').hidden = !isAdmin();
  $('drawer-footer').hidden = !sharingEnabled();
  $('nav-me').hidden = !sharingEnabled();
  if (!state.user) return;
  $('drawer-avatar').innerHTML = $('nav-me').innerHTML = avatarHtml(selfPerson(), { size: 36, decorative: true });
  $('drawer-name').textContent = state.user.first_name || state.user.name;
}

/** Eigenes Konto als Person; der Buchstabe kommt vom Vornamen. */
function selfPerson() {
  const u = state.user;
  return { id: u.id, name: u.first_name || u.name, avatar: u.avatar ?? null };
}

// Name oder Bild geändert: auch die Anzeige in Events hängt daran.
window.addEventListener('profilechange', async () => {
  try {
    const { user } = await fetchAuthStatus();
    if (!user || user.id !== state.user?.id) return;
    state.user = user;
    updateAccountMenu();
    renderAccountAvatar();
    if (await reloadEvents()) window.dispatchEvent(new CustomEvent('datachange'));
  } catch { /* offline: erscheint beim nächsten Laden */ }
});

/** Abmelden, persönliche Browserdaten löschen und zur Login-Seite wechseln. */
export async function logout() {
  const pending = cancelPendingKv();
  try {
    await apiCall('/api/auth/logout', 'POST');
  } catch {
    restorePendingKv(pending);
    showAlert('Abmelden fehlgeschlagen. Bitte versuche es erneut.');
    return;
  }
  // Der Server sendet ab jetzt nichts mehr; das Abo im Browser ist damit nutzlos.
  await dropSubscription();
  forgetAccount();
  location.assign('/login');
}

// ── Mein Konto ────────────────────────────────────────────────────────

/** „Mein Konto“ öffnen. */
export function openAccountModal() {
  closeDrawer();
  $('acc-first').value = state.user.first_name || '';
  $('acc-last').value = state.user.last_name || '';
  $('acc-username').value = state.user.username;
  $('acc-pw-form').reset();
  renderAccountAvatar();
  openModal('account-modal');
  openCalendarFeed();
  openPushSettings();
  loadSessions();
}

function renderAccountAvatar() {
  $('acc-avatar').innerHTML = avatarHtml(selfPerson(), { size: 72 });
  $('acc-avatar-remove').hidden = !state.user.avatar;
}

/** Vor-, Nach- und Benutzernamen speichern. @param {Event} e */
export async function saveAccount(e) {
  e.preventDefault();
  try {
    await apiCall('/api/account', 'PUT', {
      first_name: $('acc-first').value.trim(), last_name: $('acc-last').value.trim(),
      username: $('acc-username').value.trim().toLowerCase(),
    });
    window.dispatchEvent(new CustomEvent('profilechange'));
    showAlert('Konto gespeichert.');
  } catch (err) { fail(err); }
}

// ── Pflichtangabe des Namens ──────────────────────────────────────────

/**
 * Nach dem Namen fragen, solange er fehlt. Der Dialog lässt sich nicht
 * schließen; erreichbar bleiben nur Speichern und Abmelden.
 */
export function askForProfile() {
  if (!sharingEnabled() || state.user.profile_complete !== false) return;
  $('profile-first').value = state.user.first_name || '';
  $('profile-last').value = state.user.last_name || '';
  setBackgroundInert(true);
  openModal('profile-modal');
  $('profile-first').focus();
}

function setBackgroundInert(on) {
  for (const el of document.body.children) {
    if (el.id !== 'profile-modal' && el.id !== 'alert-dialog') /** @type {HTMLElement} */ (el).inert = on;
  }
}

/** Namen aus dem Pflichtdialog speichern. @param {Event} e */
export async function saveProfile(e) {
  e.preventDefault();
  const error = $('profile-error');
  error.hidden = true;
  try {
    await apiCall('/api/account', 'PUT', {
      first_name: $('profile-first').value.trim(), last_name: $('profile-last').value.trim(), username: state.user.username,
    });
    setBackgroundInert(false);
    closeModal('profile-modal');
    window.dispatchEvent(new CustomEvent('profilechange'));
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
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
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.name;
  return `<div class="acc-row">
    ${avatarHtml({ id: u.id, name: u.name, avatar: u.avatar }, { size: 36, decorative: true })}
    <div class="acc-row-main">
      <div>${esc(fullName)} ${chips}</div>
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
    showConfirm(`Konto „${user.name}“ löschen? Events, die sonst niemand hat, werden gelöscht; geteilte bleiben bei den anderen. ` +
      'Tags, persönliche Notizen, Bewertungen und Einstellungen dieses Kontos gehen verloren. ' +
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
