// ══════════════════════════════════════════════════════════════════════
// main.js — boot + orchestration
//
// This is the single entry point referenced by index.html
// (`<script type="module" src="/static/js/main.js">`). It:
//   1. Applies persisted theme/colors/custom CSS.
//   2. Imports globals.js so inline onclick handlers resolve.
//   3. Fetches the initial data and renders the default tab.
//   4. Wires cross-module re-render events (filterchange, tabchange,
//      ratingchange, showsfilterchange) so feature modules don't need
//      to import each other's render functions (no cycles).
//   5. Registers global keydown/click handlers.
// ══════════════════════════════════════════════════════════════════════

// Muss zuerst stehen: umhüllt window.fetch, bevor andere Module laden.
import { fetchAuthStatus, redirectToLogin } from './auth.js';
import { state } from './state.js';
import { loadTheme, applyCustomCss } from './theme.js';
import { fetchAll } from './api.js';
import { adoptAccount } from './session.js';
import { updateAccountMenu, askForProfile } from './accounts.js';
import { showAlert } from './ui.js';
import { initNav } from './nav.js';
import { renderList } from './list.js';
import { renderCalendar } from './calendar.js';
import { openRoad, renderRoad } from './road.js';
import { initMap, resetMap } from './map.js';
import { renderShows, growHistograms } from './shows.js';
import { renderFavourites } from './favourites.js';
import { renderFriends } from './friends.js';
import { sharingEnabled } from './access.js';
import { updateNotifBadge, refreshNotifs, openNotification } from './notifications.js';
import { loadNotifications, pollNotifications, startNotifPolling } from './notif-sync.js';
import { syncPush, takePushTarget } from './push.js';
import { updateAllFilterVisuals } from './filters.js';
import { showNews } from './news.js';
import { openOfflineTickets } from './tickets.js';
import { syncOfflineTickets } from './ticket-offline.js';
import './globals.js';

// ── Boot: theme + initial load ──────────────────────────────────────────
loadTheme();
applyCustomCss();
initNav();

async function boot() {
  try {
    const status = await fetchAuthStatus();
    if (status.enabled && !status.user) { redirectToLogin(); return; }
    // Vor fetchAll: erst danach dürfen Browserwerte synchronisiert werden.
    adoptAccount(status.user);
    state.authEnabled = status.enabled;
    state.features = status.features || {};
    updateAccountMenu();
    askForProfile();
    // Freunde gibt es nur mit Anmeldung.
    document.getElementById('tab-btn-friends').hidden = !sharingEnabled();
    await fetchAll();
  } catch (err) {
    console.error('Start fehlgeschlagen:', err);
    if (await openOfflineTickets()) return; // am Einlass ohne Netz
    showAlert('Deine Daten konnten nicht geladen werden. Prüfe die Verbindung und lade die Seite neu.', 'Fehler');
    return;
  }
  updateNotifBadge();
  renderList();
  renderCalendar();
  renderRoad();
  syncOfflineTickets();
  loadNotifications();
  startNotifPolling();
  syncPush();
  const target = takePushTarget();
  if (target) await openNotification(target);
  showNews();
}

boot();

updateNotifBadge();

// ── Cross-module re-render orchestration ───────────────────────────────
// Feature modules dispatch these events instead of calling render
// functions directly, to avoid circular imports.

let shownTab = state.currentTab;

window.addEventListener('tabchange', (/** @type {CustomEvent} */ e) => {
  const tab = e.detail;
  const opened = tab !== shownTab;
  shownTab = tab;
  if (tab === 'list' || tab === 'calendar') {
    state.dateFilter = 'both';
    state.eventTypeFilter = 'both';
    state.activeFilters.clear();
    updateAllFilterVisuals();
  } else if (tab === 'map') {
    state.dateFilter = 'past';
    state.eventTypeFilter = 'both';
    state.activeFilters.clear();
    state.activeFilters.add('tickets');
    updateAllFilterVisuals();
  }
  switch (tab) {
    case 'list':      renderList(); break;
    case 'calendar': renderCalendar(); openRoad(); break;
    case 'map':       setTimeout(() => { initMap(); }, 100); break;
    case 'shows':     renderShows(); if (opened) growHistograms(); break;
    case 'favourites': renderFavourites(); break;
    case 'friends':   renderFriends(); break;
  }
});

window.addEventListener('filterchange', () => {
  renderList();
  renderCalendar();
  renderRoad();
  if (state.currentTab === 'map') resetMap();
});

window.addEventListener('listviewchange', () => {
  renderList();
});

window.addEventListener('datachange', () => {
  syncOfflineTickets();
  renderList();
  renderCalendar();
  renderRoad();
  if (state.currentTab === 'shows') renderShows();
  if (state.currentTab === 'favourites') renderFavourites();
  if (state.currentTab === 'friends') renderFriends(); // „In deiner Liste“
  const bd = document.getElementById('detail-bd');
  if (bd && bd.classList.contains('open') && state.openDetailId) {
    const ev = state.allEvents.find(x => x.id === state.openDetailId);
    if (ev) window.refreshDetail(ev);
    else window.closeDetail?.();
  }
});

// Vom Service Worker: Push-Nachricht angekommen oder angetippt.
navigator.serviceWorker?.addEventListener('message', (/** @type {MessageEvent} */ e) => {
  if (!state.user) return;
  if (e.data?.type === 'push') pollNotifications();
  else if (e.data?.type === 'open-notification') openNotification(e.data.id);
});

window.addEventListener('notifchange', () => {
  refreshNotifs();
  // Angenommene oder neue Freundschaftsanfragen ändern Personen und Feed.
  if (state.currentTab === 'friends') renderFriends();
});

// Beim Start hat die Pflichtabfrage des Namens das Popup verhindert.
window.addEventListener('profilechange', () => { showNews(); });

window.addEventListener('showsfilterchange', () => {
  renderShows();
});

window.addEventListener('ratingchange', (/** @type {CustomEvent} */ e) => {
  const { eventId } = e.detail || {};
  const bd = document.getElementById('detail-bd');
  // Ohne eventId wurden alle Bewertungen neu geladen.
  const id = eventId || state.openDetailId;
  if (bd && bd.classList.contains('open') && id) {
    const ev = state.allEvents.find(x => x.id === id);
    if (ev) window.refreshDetail(ev);
  }
  renderList();
  if (state.currentTab === 'shows') renderShows();
});

// Ohne diesen Listener zeigt Safari auf dem iPhone kein `:active` beim Drücken.
document.addEventListener('touchstart', () => {}, { passive: true });

// ── Global keydown: Escape closes everything ──────────────────────────
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  // Liegt über einem Formular, das dabei offen bleiben soll.
  if (document.getElementById('image-choice-modal').classList.contains('open')) {
    window.closeModal?.('image-choice-modal');
    return;
  }
  // Der Entwurf des Spielplans fragt selbst nach, bevor er etwas verwirft.
  if (document.getElementById('schedule-editor-modal').classList.contains('open')) {
    const dialog = ['confirm-dialog', 'alert-dialog'].find(id => document.getElementById(id)?.classList.contains('open'));
    if (dialog) window.closeModal?.(dialog);
    else window.closeScheduleEditor?.();
    return;
  }
  window.closeLightbox?.();
  window.closeDetail?.();
  window.hidePopover?.();
  window.hideHistogramTooltip?.();
  ['event-modal', 'artist-modal', 'artist-detail-modal', 'venue-modal',
   'design-modal', 'export-modal', 'eventim-concerts-modal', 'add-fav-modal',
   'notif-event-modal', 'stats-modal', 'backup-modal', 'location-modal',
   // 'profile-modal' fehlt absichtlich: der Name ist Pflicht.
   'account-modal', 'users-modal', 'storage-modal', 'share-modal', 'ticket-modal', 'note-modal',
   'my-ticket-modal', 'my-tickets-modal',
   'merge-modal', 'friend-event-modal', 'alert-dialog', 'confirm-dialog',
  ].forEach(id => window.closeModal?.(id));
  window.closeSearchPanel?.();
  const np = document.getElementById('notif-panel');
  if (np) np.classList.remove('open');
  window.closeAvatarModal?.();
  window.closeSongModal?.();
  window.closeBandCard?.();
  window.closeSetlistPlayer?.();
  window.closeSchedule?.();
  window.closeNews?.();
  window.closeDrawer?.();
});

// ── Global click: close panels on outside click ───────────────────────
document.addEventListener('click', e => {
  const panel = document.getElementById('eventim-tours-panel');
  const input = document.getElementById('eventim-search');
  if (panel && panel.classList.contains('open') &&
      !panel.contains(e.target) && e.target !== input) {
    window.closeSearchPanel?.();
  }
  const notifPanel = document.getElementById('notif-panel');
  const notifBtn = document.getElementById('notif-btn');
  if (notifPanel && notifPanel.classList.contains('open') &&
      // Nach einer Aktion ist die Liste neu gezeichnet und das Ziel nicht mehr im Dokument.
      /** @type {any} */ (e.target).isConnected && !notifPanel.contains(e.target) && !e.target.closest('.modal-backdrop') && notifBtn && !notifBtn.contains(e.target)) {
    notifPanel.classList.remove('open');
  }
  // Dismiss popover on outside click (focus-driven popovers hide on blur,
  // but mouse-hover popovers need a click dismiss path).
  const popover = document.getElementById('popover');
  if (popover && popover.classList.contains('vis') && !popover.contains(e.target)) {
    window.hidePopover?.();
  }
  // Dismiss histogram tooltip on outside click (click-to-show tooltips).
  const histTooltip = document.getElementById('histogram-tooltip');
  if (histTooltip && histTooltip.style.display === 'block' &&
      !e.target.closest('[data-hist-key]')) {
    window.hideHistogramTooltip?.();
  }
});
