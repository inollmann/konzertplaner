// ══════════════════════════════════════════════════════════════════════
// access.js — Rechte des angemeldeten Kontos (nur für die Anzeige)
//
// Steuert, welche Bedienelemente erscheinen; durchgesetzt werden die Rechte
// auf dem Server. Fehlt `access`, gilt das Event als nicht änderbar.
// ══════════════════════════════════════════════════════════════════════

import { state } from './state.js';

/** @param {any} ev @returns {boolean} */
export function isOwner(ev) { return ev?.access === 'owner'; }

/** @param {any} ev @returns {boolean} */
export function canEdit(ev) { return ev?.access === 'owner' || ev?.access === 'edit'; }

/** @returns {boolean} */
export function isAdmin() { return state.user?.is_admin === true; }

/** Teilen gibt es nur mit aktiver Anmeldung, im Lokalmodus nicht. */
export function sharingEnabled() { return state.authEnabled && !!state.user; }

/**
 * „von <Name>“ für Events anderer Konten, sonst leer. Nicht HTML-escaped.
 * @param {any} ev
 * @returns {string}
 */
export function ownerLabel(ev) {
  return isOwner(ev) || !ev?.owner?.name ? '' : `von ${ev.owner.name}`;
}

/**
 * Freigabe-Zeile für die Detailansicht. Nicht HTML-escaped.
 * @param {any} ev
 * @returns {string}
 */
export function shareSummary(ev) {
  if (isOwner(ev)) {
    const shares = ev.shares || [];
    if (!shares.length) return '';
    return 'Geteilt mit ' + shares.map(s => `${s.name} (${s.can_edit ? 'bearbeiten' : 'ansehen'})`).join(', ');
  }
  if (!ev?.owner?.name) return '';
  return `Geteilt ${ownerLabel(ev)} · ${canEdit(ev) ? 'du darfst bearbeiten' : 'nur ansehen'}`;
}
