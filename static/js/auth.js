// ══════════════════════════════════════════════════════════════════════
// auth.js — Login-Anbindung (401-Weiterleitung, Anmeldestatus)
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

/** Einmalig zur Login-Seite wechseln; danach geht es hierher zurück. */
export function redirectToLogin() {
  if (redirecting) return;
  redirecting = true;
  const next = location.pathname + location.search + location.hash;
  location.assign('/login?next=' + encodeURIComponent(next));
}

let _writes = 0;
/** Ob schreibende Anfragen unterwegs sind. */
export const writesRunning = () => _writes > 0;

window.fetch = async (input, init) => {
  const write = !!init?.method && init.method.toUpperCase() !== 'GET';
  if (write) _writes++;
  let res;
  try { res = await origFetch(input, init); } finally { if (write) _writes--; }
  // Nur der Marker-Header bedeutet "nicht angemeldet": der Eventim-Proxy
  // kann eigene 401er durchreichen.
  if (res.status !== 401 || res.headers.get('X-KP-Auth') !== 'required' || !isSameOrigin(input)) {
    return res;
  }
  redirectToLogin();
  // Nie auflösen, damit Aufrufer den Fehler-Body nicht als Daten behandeln.
  return new Promise(() => {});
};

/**
 * @returns {Promise<{enabled:boolean, authenticated:boolean, user: import('./state.js').User|null, features?: Record<string, boolean>}>}
 */
export async function fetchAuthStatus() {
  const res = await fetch('/api/auth/status', { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
