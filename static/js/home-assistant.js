// ══════════════════════════════════════════════════════════════════════
// home-assistant.js — Zugang für die Sensoren in „Mein Konto“
//
// Der Server kennt nur den Hash des Zugangs. Die fertige Konfiguration mit dem
// Schlüssel lässt sich deshalb nur direkt nach dem Erstellen anzeigen.
// ══════════════════════════════════════════════════════════════════════

import { esc, fmtTimestamp } from './utils.js';
import { apiCall } from './api.js';
import { copyText, showConfirm } from './ui.js';

const $ = id => document.getElementById(id);

/** @type {{active: boolean, last_used_at: string|null}|null} */
let _access = null;
let _token = '';
let _onlyTickets = false;
let _note = '';

/** Felder der Antwort, die am Sensor „Nächstes Konzert“ als Attribute stehen. */
const ATTRIBUTES = ['date', 'end_date', 'time', 'start', 'venue', 'city', 'tour', 'support', 'tickets', 'festival'];

/**
 * Konfiguration für die RESTful-Integration von Home Assistant.
 * @param {string} origin  Adresse der App
 * @param {string} token
 * @param {boolean} [onlyTickets]
 * @returns {string}
 */
export function sensorYaml(origin, token, onlyTickets = false) {
  return `rest:
  - resource: "${origin}/api/homeassistant${onlyTickets ? '?tickets=1' : ''}"
    headers:
      Authorization: "Bearer ${token}"
    scan_interval: 900
    sensor:
      - name: "Nächstes Konzert"
        unique_id: konzertplaner_naechstes_konzert
        icon: mdi:music-circle
        value_template: "{{ value_json.title or 'Keines geplant' }}"
        json_attributes:
${ATTRIBUTES.map(name => `          - ${name}`).join('\n')}
      - name: "Tage bis zum Konzert"
        unique_id: konzertplaner_tage_bis_zum_konzert
        icon: mdi:calendar-clock
        unit_of_measurement: "d"
        value_template: "{{ value_json.days }}"
        availability: "{{ value_json.days is not none }}"
`;
}

/** Bereich zeichnen und den Stand vom Server holen. */
export async function openHomeAssistantSettings() {
  const el = $('ha-settings');
  if (!el) return;
  el.onclick = onClick;
  el.onchange = e => {
    if (e.target.dataset.ha !== 'tickets') return;
    _onlyTickets = e.target.checked;
    $('ha-yaml').value = sensorYaml(location.origin, _token, _onlyTickets);
  };
  _access = null; _token = ''; _onlyTickets = false; _note = '';
  draw();
  await load();
}

async function load() {
  try { _access = await apiCall('/api/account/homeassistant'); } catch (err) { _note = err.message; }
  draw();
}

const button = (action, label, cls = '') => `<button type="button" class="btn-sm ${cls}" data-ha="${action}">${label}</button>`;

function draw() {
  const el = $('ha-settings');
  if (!el) return;
  const note = `<p class="push-status" role="status">${esc(_note || (_access ? '' : 'Lade …'))}</p>`;
  if (!_access) { el.innerHTML = note; return; }
  if (_token) {
    el.innerHTML = `<p class="push-status">Füge das in Home Assistant in die <code>configuration.yaml</code> ein und starte Home Assistant neu. Der Schlüssel darin wird nur jetzt angezeigt.</p>
      <label class="toggle-row push-row">Nur Konzerte mit Ticket
        <input type="checkbox" role="switch" data-ha="tickets" ${_onlyTickets ? 'checked' : ''}><span class="toggle-track"></span></label>
      <textarea class="ha-yaml" id="ha-yaml" rows="12" readonly spellcheck="false" aria-label="Konfiguration für Home Assistant">${esc(sensorYaml(location.origin, _token, _onlyTickets))}</textarea>
      <div class="acc-row-actions">${button('copy', 'Kopieren')}${button('delete', 'Zugang beenden', 'danger')}</div>
      <p class="push-status">Gibt es dort schon einen Block „rest:“, füge nur die Zeilen darunter an. Home Assistant muss die Adresse hinter „resource“ erreichen können.</p>${note}`;
    return;
  }
  el.innerHTML = _access.active
    ? `<p class="push-status">Zugang eingerichtet. Zuletzt abgefragt: ${esc(fmtTimestamp(_access.last_used_at))}</p>
      <div class="acc-row-actions">${button('renew', 'Neu erstellen')}${button('delete', 'Zugang beenden', 'danger')}</div>${note}`
    : `<p class="push-status">Zeigt dein nächstes Konzert und die Tage bis dahin als Sensoren, für Dashboards und Automationen.</p>
      <div class="acc-row-actions">${button('create', 'Zugang erstellen')}</div>${note}`;
}

/** @param {() => Promise<void>} action */
async function run(action) {
  _note = '';
  try { await action(); } catch (err) { _note = err.message; }
  draw();
}

const create = () => run(async () => {
  _token = (await apiCall('/api/account/homeassistant', 'POST')).token;
  _access = { active: true, last_used_at: null };
});

const remove = () => run(async () => {
  await apiCall('/api/account/homeassistant', 'DELETE');
  _token = '';
  _access = { active: false, last_used_at: null };
});

async function onClick(e) {
  const btn = e.target.closest('button[data-ha]');
  if (!btn) return;
  const action = btn.dataset.ha;
  if (action === 'create') create();
  else if (action === 'renew') showConfirm('Einen neuen Schlüssel erstellen? Der bisherige gilt dann nicht mehr, du musst ihn in Home Assistant ersetzen.', create, 'Zugang neu erstellen');
  else if (action === 'delete') showConfirm('Zugang beenden? Die Sensoren in Home Assistant bekommen dann keine Daten mehr.', remove, 'Zugang beenden');
  else {
    const area = $('ha-yaml');
    if (await copyText(area.value)) btn.textContent = 'Kopiert';
    else { area.focus(); area.select(); }
  }
}
