// ══════════════════════════════════════════════════════════════════════
// update.js — Service Worker anmelden und neue Versionen übernehmen
//
// Klassisches Skript ohne Importe, im <head> vor allem anderen: Es muss auch
// dann laufen, wenn der alte Service Worker noch veraltete Module ausliefert.
//
// Übernimmt ein neuer Service Worker, wird die Seite neu geladen, aber nur im
// Hintergrund oder solange sie seit dem Öffnen unberührt ist, und nie bei
// offenen Dialogen, Eingaben oder laufendem Speichern.
// ══════════════════════════════════════════════════════════════════════

(() => {
  const sw = navigator.serviceWorker;
  if (!sw) return;

  const CHECK_EVERY = 60_000;
  let updated = false;
  let touched = false;
  let lastCheck = Date.now();
  /** Beim allerersten Besuch gibt es nichts Altes, das zu ersetzen wäre. */
  let hadController = !!sw.controller;
  /** @type {ServiceWorkerRegistration | undefined} */
  let registration;

  // Eine bloße Meldung hält nicht auf: Sie kann gerade vom Mischstand kommen.
  function busy() {
    const el = /** @type {HTMLElement | null} */ (document.activeElement);
    return !!el?.matches('input, textarea, select, [contenteditable]')
      || !!document.querySelector('.open:not(#alert-dialog), .leaflet-popup')
      || !!(/** @type {any} */ (window)).savesRunning?.();
  }

  function tryReload() {
    if (!updated || busy() || (touched && !document.hidden)) return;
    updated = false;
    location.reload();
  }

  function check() {
    if (document.hidden || Date.now() - lastCheck < CHECK_EVERY) return;
    lastCheck = Date.now();
    registration?.update().catch(() => { /* offline: beim nächsten Mal */ });
  }

  sw.addEventListener('controllerchange', () => {
    if (hadController) updated = true;
    hadController = true;
    tryReload();
  });
  for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => { touched = true; }, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) touched = false;
    tryReload();
    check();
  });
  setInterval(() => { tryReload(); check(); }, 5000);

  window.addEventListener('load', () => {
    sw.register('/service-worker.js', { updateViaCache: 'none' })
      .then(r => { registration = r; })
      .catch(err => console.log('SW Registrierung fehlgeschlagen:', err));
  });
})();
