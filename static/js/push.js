// ══════════════════════════════════════════════════════════════════════
// push.js — Push-Benachrichtigungen auf diesem Gerät
//
// Ein Abo besteht aus zwei Hälften: der Browser hält es, der Server kennt es
// zur Anmeldung dieses Geräts. `kp-push` im localStorage merkt sich, dass das
// Konto Push hier eingeschaltet hat. Es wird mit den anderen persönlichen Daten
// gelöscht (session.js), daran erkennt syncPush() fremde Abos.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';
import { esc } from './utils.js';
import { apiCall } from './api.js';
import { icon } from './icons.js';

const WANTED = 'kp-push';
const URL_PARAM = 'notification';

/** Schlüssel wie in `KINDS` in push.py. */
const KINDS = [
  ['dates', 'Neue Termine gefolgter Artists'],
  ['changes', 'Verlegte und abgesagte Konzerte'],
  ['tickets', 'Ticket-Anfragen'],
  ['shares', 'Geteilte Events'],
  ['friends', 'Freundschaftsanfragen'],
  ['songs', 'Song des Monats'],
  ['reminders', 'Erinnerung am Tag vor dem Konzert'],
  ['ratings', 'Bewerten am Tag nach dem Konzert'],
];

/** Warum es nicht geht und was dagegen hilft. */
const HINTS = {
  insecure: 'Push braucht eine verschlüsselte Verbindung. Öffne die App über ihre https-Adresse.',
  'ios-tab': 'Auf iPhone und iPad geht das nur in der installierten App: Tippe in Safari auf Teilen → „Zum Home-Bildschirm“, '
    + 'öffne die App von dort und schalte Push hier ein.',
  unsupported: 'Dieser Browser unterstützt keine Push-Nachrichten. Auf iPhone und iPad brauchst du mindestens iOS 16.4.',
  blocked: 'Benachrichtigungen sind für diese Seite blockiert.\n'
    + 'Im Browser: Tippe in der Adressleiste auf das Symbol vor der Adresse und erlaube Benachrichtigungen.\n'
    + 'In der installierten App: Erlaube sie in den Einstellungen deines Geräts bei dieser App.\n'
    + 'Lade die App danach neu.',
};

const $ = id => document.getElementById(id);

/** @type {{public_key: string, endpoint: string|null, kinds: Record<string, boolean>}|null} */
let _server = null;
let _on = false;
let _busy = false;
let _note = '';

/**
 * Was dieses Gerät kann, unabhängig davon, ob Push eingeschaltet ist.
 * @returns {'insecure'|'ios-tab'|'unsupported'|'blocked'|'ready'}
 */
export function pushSupport() {
  const nav = /** @type {any} */ (navigator);
  if (!window.isSecureContext) return 'insecure';
  if (!nav.serviceWorker || !('PushManager' in window) || !('Notification' in window)) {
    // iPads geben sich als Mac aus, haben aber einen Touchscreen.
    const ios = /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
    const installed = nav.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches;
    return ios && !installed ? 'ios-tab' : 'unsupported';
  }
  return Notification.permission === 'denied' ? 'blocked' : 'ready';
}

/** Ein Service Worker, der nie fertig wird, darf nichts aufhalten. @returns {Promise<PushManager>} */
async function pushManager() {
  const failed = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Push ist noch nicht bereit. Lade die App neu und versuche es noch einmal.')), 8000);
  });
  const registration = await Promise.race([navigator.serviceWorker.ready, failed]);
  return /** @type {ServiceWorkerRegistration} */ (registration).pushManager;
}

/** @param {ArrayBuffer|null|undefined} buffer */
const base64url = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer || new ArrayBuffer(0))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Abo mit dem aktuellen Schlüssel des Servers, sonst ein neues. */
async function subscription(manager, publicKey) {
  const existing = await manager.getSubscription();
  if (existing) {
    if (base64url(existing.options?.applicationServerKey) === publicKey) return existing;
    await existing.unsubscribe();
  }
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
}

/** Browser und Server auf denselben Stand bringen. */
async function connect() {
  const manager = await pushManager();
  const sub = await subscription(manager, _server.public_key);
  if (sub.endpoint === _server.endpoint) return;
  await apiCall('/api/account/push', 'PUT', sub.toJSON());
  _server.endpoint = sub.endpoint;
}

/** Abo nur im Browser beenden; der Server kennt es dann schon nicht mehr. Wirft nie. */
export async function dropSubscription() {
  if (pushSupport() === 'insecure' || !navigator.serviceWorker || !('PushManager' in window)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  } catch { /* bleibt ohne Wirkung: gesendet wird nur an gültige Anmeldungen */ }
}

/**
 * Beim Start: Abo eines früheren Kontos beenden, das eigene nach neuer Anmeldung,
 * neuem Schlüssel oder Ablauf wiederherstellen. Fragt nie nach der Erlaubnis.
 */
export async function syncPush() {
  if (!state.features.push || pushSupport() !== 'ready') return;
  if (!localStorage.getItem(WANTED)) { await dropSubscription(); return; }
  if (Notification.permission !== 'granted') return;
  try {
    _server = await apiCall('/api/account/push');
    await connect();
  } catch { /* beim nächsten Start noch einmal */ }
}

/** Ziel einer angetippten Nachricht aus der Adresse nehmen, leer = keins. @returns {string} */
export function takePushTarget() {
  const url = new URL(location.href);
  const id = url.searchParams.get(URL_PARAM) || '';
  if (id) {
    url.searchParams.delete(URL_PARAM);
    history.replaceState(history.state, '', url);
  }
  return id;
}

// ── Einstellungen in „Mein Konto“ ─────────────────────────────────────

/** Bereich zeichnen und den Stand vom Server holen. */
export async function openPushSettings() {
  const el = $('push-settings');
  if (!el) return;
  el.onchange = onChange;
  el.onclick = e => { if (e.target.closest('[data-push="test"]')) sendTest(); };
  _server = null; _on = false; _note = '';
  draw();
  if (pushSupport() !== 'ready') return;
  try {
    const server = await apiCall('/api/account/push');
    const sub = Notification.permission === 'granted' ? await (await pushManager()).getSubscription() : null;
    _server = server;
    _on = !!sub && sub.endpoint === server.endpoint;
  } catch (err) { _note = err.message; }
  draw();
}

const row = (attrs, label, on) => `<label class="toggle-row push-row">${esc(label)}
  <input type="checkbox" role="switch" ${attrs} ${on ? 'checked' : ''}><span class="toggle-track"></span></label>`;

function draw() {
  const el = $('push-settings');
  if (!el) return;
  const support = pushSupport();
  const note = `<p class="push-status" role="status">${esc(HINTS[support] || _note || (_server ? '' : 'Lade …'))}</p>`;
  if (support !== 'ready' || !_server) { el.innerHTML = note; return; }
  const focus = document.activeElement?.closest?.('#push-settings [data-push]')?.dataset.push;
  el.innerHTML = `${row('data-push="device"', 'Auf diesem Gerät', _on)}
    ${_on ? `<div class="push-kinds">
      ${KINDS.map(([kind, label]) => row(`data-push="${kind}"`, label, _server.kinds[kind])).join('')}
      <p class="push-status">Die Auswahl gilt für alle deine Geräte. An Konzerte erinnert dich die App, wenn du „Tickets gekauft“ markiert hast. Termine, Songs und Erinnerungen kommen nur zwischen 9 und 21 Uhr.</p>
    </div>
    <div class="push-test"><button type="button" class="btn-sm" data-push="test">${icon('bell')} Testnachricht senden</button></div>`
    : '<p class="push-status">Dein Gerät meldet sich dann auch, wenn die App zu ist.</p>'}
    ${note}`;
  if (focus) el.querySelector(`[data-push="${focus}"]`)?.focus();
}

/** Aktion ausführen; solange zählt keine weitere, das Zeichnen danach zeigt den echten Stand. @param {() => Promise<string|void>} action */
async function run(action) {
  _busy = true; _note = '';
  draw();
  try { _note = await action() || ''; } catch (err) { _note = err.message; }
  _busy = false;
  draw();
}

function onChange(e) {
  const input = e.target.closest('[data-push]');
  if (!input || _busy) return;
  const { push } = input.dataset, on = input.checked;
  if (push !== 'device') {
    run(async () => { _server.kinds = await apiCall('/api/account/push/kinds', 'PATCH', { [push]: on }); });
  } else if (on) {
    // Vor allem anderen: Safari erlaubt die Frage nur unmittelbar nach dem Tippen.
    const permission = Notification.requestPermission();
    run(() => turnOn(permission));
  } else run(turnOff);
}

/** @param {Promise<NotificationPermission>} asked */
async function turnOn(asked) {
  if (await asked !== 'granted') return 'Ohne deine Erlaubnis kann das Gerät nichts anzeigen.';
  try {
    await connect();
  } catch (err) {
    if (err.name === 'AbortError' || err.name === 'NotAllowedError') throw new Error('Der Push-Dienst deines Browsers ist nicht erreichbar oder abgeschaltet.');
    throw err;
  }
  localStorage.setItem(WANTED, '1');
  _on = true;
}

async function turnOff() {
  await apiCall('/api/account/push', 'DELETE');
  localStorage.removeItem(WANTED);
  _server.endpoint = null;
  _on = false;
  await dropSubscription();
}

function sendTest() {
  if (_busy) return;
  run(async () => {
    await apiCall('/api/account/push/test', 'POST');
    return 'Gesendet. Die Nachricht sollte gleich erscheinen.';
  });
}
