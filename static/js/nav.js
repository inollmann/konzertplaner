// ══════════════════════════════════════════════════════════════════════
// nav.js — schwebende Navigation: Säule links, am Handy Leiste unten
//
// Aussehen und Lage macht das CSS (Vorgabe: plans/navigation.md). Hier geht
// es nur um das, was CSS nicht kann: Menü und Glocke stehen je nach Breite in
// der Säule oder in der Kopfzeile, und die Leiste weicht der Tastatur.
// ══════════════════════════════════════════════════════════════════════

/** Ab hier Säule statt Leiste; dieselbe Grenze steht in style.css. */
export const RAIL = '(min-width: 641px)';

/** Menü oben und Glocke unten in die Säule hängen bzw. zurück in die Kopfzeile. */
export function placeNavButtons(rail) {
  const burger = document.getElementById('burger');
  const bell = document.getElementById('notif-btn');
  if (rail) {
    document.getElementById('tabs').prepend(burger);
    document.getElementById('nav-me').before(bell);
  } else {
    document.getElementById('header-left').prepend(burger);
    document.getElementById('header-right').prepend(bell);
  }
}

const full = { width: 0, height: 0 };

/** Offene Bildschirmtastatur: Der sichtbare Bereich ist deutlich niedriger als sonst bei dieser Breite. */
function keyboardOpen() {
  const view = window.visualViewport;
  if (!view) return false;
  const height = view.height * view.scale;
  if (full.width !== window.innerWidth) { full.width = window.innerWidth; full.height = 0; }
  full.height = Math.max(full.height, height, window.innerHeight);
  return height < full.height - 150;
}

/** Leiste ausblenden, solange in einem Textfeld der Seite (nicht in Fenstern) getippt wird. */
function updateKeyboard() {
  const field = document.activeElement?.closest('input, textarea');
  const typing = !!field && !field.closest('.modal-backdrop, .detail-backdrop');
  document.getElementById('tabs').classList.toggle('is-typing', typing && keyboardOpen());
}

export function initNav() {
  const rail = window.matchMedia(RAIL);
  placeNavButtons(rail.matches);
  rail.addEventListener('change', e => placeNavButtons(e.matches));
  updateKeyboard();
  document.addEventListener('focusin', updateKeyboard);
  document.addEventListener('focusout', updateKeyboard);
  window.visualViewport?.addEventListener('resize', updateKeyboard);
}
