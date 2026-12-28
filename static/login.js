// Übernimmt das gespeicherte helle Theme (Schlüssel wie in js/theme.js).
// Läuft blockierend im <head>, damit die Seite nicht dunkel aufblitzt.
try {
  if (localStorage.getItem('kp-theme') === 'light') document.documentElement.classList.add('light');
} catch { /* Speicher gesperrt: dunkles Standard-Theme */ }

// Hier ist niemand angemeldet, z. B. weil dieses Gerät aus dem Konto entfernt
// wurde: gespeicherte Tickets (js/ticket-offline.js) dürfen nicht bleiben.
if ('caches' in window) caches.delete('konzertplaner-tickets').catch(() => { /* Speicher gesperrt */ });
