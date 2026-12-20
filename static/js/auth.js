// ══════════════════════════════════════════════════════════════════════
// auth.js — Login-Anbindung (401-Weiterleitung, Abmelden)
//
// Umhüllt window.fetch bereits beim Laden des Moduls und muss deshalb in
// main.js zuerst importiert werden. Bewusst ohne eigene Imports, damit
// kein anderes Modul vorher ausgewertet wird.
// ══════════════════════════════════════════════════════════════════════

const origFetch = window.fetch.bind(window);
let redirecting = false;

/** @param {RequestInfo | URL} input */
function isSameOrigin(input) {
  const url = typeof input === 'object' && 'url' in input ? input.url : String(input);
  return new URL(url, location.href).origin === location.origin;
}

window.fetch = async (input, init) => {
  const res = await origFetch(input, init);
  // Nur der Marker-Header bedeutet "nicht angemeldet": der Eventim-Proxy
  // kann eigene 401er durchreichen.
  if (res.status !== 401 || res.headers.get('X-KP-Auth') !== 'required' || !isSameOrigin(input)) {
    return res;
  }
  if (!redirecting) {
    redirecting = true;
    const next = location.pathname + location.search + location.hash;
    location.assign('/login?next=' + encodeURIComponent(next));
  }
  // Nie auflösen, damit Aufrufer den Fehler-Body nicht als Daten behandeln.
  return new Promise(() => {});
};

/** Abmelden und zur Login-Seite wechseln. */
export async function logout() {
  try {
    const res = await fetch('/api/auth/logout', { method: 'POST' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch {
    window.showAlert?.('Abmelden fehlgeschlagen. Bitte erneut versuchen.');
    return;
  }
  location.assign('/login');
}

/** Blendet "Abmelden" im Menü ein, wenn der Passwortschutz aktiv ist. */
export async function initAuth() {
  try {
    const res = await fetch('/api/auth/status');
    if (!res.ok) return;
    const status = await res.json();
    const el = document.getElementById('auth-logout');
    if (el) el.hidden = !status.enabled;
  } catch { /* offline: Eintrag bleibt verborgen */ }
}
