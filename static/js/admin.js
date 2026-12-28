// ══════════════════════════════════════════════════════════════════════
// admin.js — Dialog „Datenbank“: Größen und doppelte Katalogeinträge
// ══════════════════════════════════════════════════════════════════════

import { esc, imgUrl } from './utils.js';
import { openModal, closeDrawer, showAlert, showConfirm } from './ui.js';
import { apiCall, reloadCatalogue, reloadEvents, withServerRatings } from './api.js';
import { avatarHtml } from './avatar.js';
import { icon } from './icons.js';

const $ = id => document.getElementById(id);
/** @type {any[]} */
let _groups = [];

/**
 * Bytes als deutsche Größenangabe, z. B. „1,4 MB“.
 * @param {any} bytes
 * @returns {string}
 */
export function fmtBytes(bytes) {
  let n = Number(bytes);
  if (bytes === null || bytes === undefined || !Number.isFinite(n) || n < 0) return 'unbekannt';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${n.toLocaleString('de-DE', { maximumFractionDigits: i ? 1 : 0 })} ${units[i]}`;
}

const count = (v, one, many) => `${(Number(v) || 0).toLocaleString('de-DE')} ${Number(v) === 1 ? one : many}`;

/** Dialog „Datenbank“ öffnen (nur Admins). */
export function openStorageModal() {
  closeDrawer();
  openModal('storage-modal');
  loadStorage();
  loadDuplicates();
}

async function loadStorage() {
  const el = $('storage-sizes');
  try {
    const s = await apiCall('/api/admin/storage');
    const row = (label, value, sub = '') => `<div class="acc-row"><div class="acc-row-main">${label}${
      sub ? `<div class="acc-row-sub">${sub}</div>` : ''}</div><div class="storage-value">${value}</div></div>`;
    el.innerHTML = row('Datenbank gesamt', esc(fmtBytes(s.total_bytes)), 'Events, Kataloge, Konten und Bilder')
      + row('davon Bilder', esc(fmtBytes(s.images?.bytes)), esc(count(s.images?.count, 'Bild', 'Bilder')))
      + (s.ticket_files?.count ? row('davon Ticketdateien', esc(fmtBytes(s.ticket_files.bytes)), esc(count(s.ticket_files.count, 'Datei', 'Dateien'))) : '')
      + (s.unused_images?.count ? row('davon unbenutzt', esc(fmtBytes(s.unused_images.bytes)),
        `${esc(count(s.unused_images.count, 'Bild', 'Bilder'))}, nach einer Woche ohne Verwendung automatisch gelöscht`) : '')
      + (s.free_bytes === null || s.free_bytes === undefined ? '' : row('Freier Speicherplatz', esc(fmtBytes(s.free_bytes))))
      + (s.copies || []).map(c => row('Sicherungskopie', esc(fmtBytes(c.bytes)), esc(c.name))).join('');
    $('storage-accounts').innerHTML = (s.accounts || []).map(a => `<div class="acc-row">
      ${avatarHtml({ id: a.id, name: a.name, avatar: a.avatar }, { size: 32, decorative: true })}
      <div class="acc-row-main">${esc(a.name)}<div class="acc-row-sub">${esc(count(a.events, 'Event', 'Events'))} · ${esc(count(a.images, 'Bild', 'Bilder'))}</div></div>
      <div class="storage-value">${esc(fmtBytes(a.image_bytes))}</div>
    </div>`).join('');
  } catch (err) {
    el.innerHTML = `<div class="acc-row-sub">${esc(err.message)}</div>`;
  }
}

const itemName = (kind, i) => (kind === 'venue' && i.city ? `${i.name}, ${i.city}` : i.name);

async function loadDuplicates() {
  const el = $('storage-duplicates');
  el.onclick = onMergeClick;
  try {
    _groups = await apiCall('/api/catalogue/duplicates');
    el.innerHTML = _groups.length ? _groups.map((g, gi) => `<fieldset class="dup-group" data-group="${gi}">
      <legend>${g.kind === 'venue' ? 'Venue' : 'Artist'}</legend>
      ${g.items.map((it, ii) => `<label class="acc-row person-row">
        <input type="radio" name="dup-${gi}" value="${ii}"${it.id === g.keep ? ' checked' : ''}>
        <span class="cat-logo">${it.logo ? `<img src="${imgUrl(it.logo)}" alt="">` : icon(g.kind === 'venue' ? 'building-2' : 'mic')}</span>
        <span class="acc-row-main">${esc(itemName(g.kind, it))}<span class="acc-row-sub">${esc(count(it.event_count, 'Event', 'Events'))}</span></span>
      </label>`).join('')}
      <button type="button" class="btn-sm" data-merge>Zusammenführen</button>
    </fieldset>`).join('') : '<div class="acc-row-sub">Keine doppelten Einträge gefunden.</div>';
  } catch (err) {
    el.innerHTML = `<div class="acc-row-sub">${esc(err.message)}</div>`;
  }
}

function onMergeClick(e) {
  const box = e.target.closest('[data-merge]')?.closest('[data-group]');
  if (!box) return;
  const group = _groups[Number(box.dataset.group)];
  const keep = group.items[Number(box.querySelector('input:checked')?.value)];
  if (!keep) { showAlert('Bitte wähle den Namen aus, der bleiben soll.'); return; }
  const others = group.items.filter(i => i !== keep);
  const names = others.map(i => `„${itemName(group.kind, i)}“`).join(', ');
  showConfirm(`${names} durch „${itemName(group.kind, keep)}“ ersetzen? Das ändert die Events und Bewertungen aller Konten und lässt sich nicht rückgängig machen.`,
    async () => {
      const btn = box.querySelector('[data-merge]');
      btn.disabled = true;
      try {
        await withServerRatings(() => apiCall('/api/catalogue/merge', 'POST',
          { kind: group.kind, keep: keep.id, remove: others.map(i => i.id) }));
      } catch (err) { showAlert(err.message, 'Fehler'); }
      await Promise.allSettled([reloadEvents(), reloadCatalogue()]);
      window.dispatchEvent(new CustomEvent('datachange'));
      loadDuplicates();
    }, 'Zusammenführen');
}
