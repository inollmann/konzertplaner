const CACHE_NAME = 'konzertplaner-v29';

// Install Event: nur Dateien, die auch ohne Anmeldung erreichbar sind.
// '/' darf hier nicht stehen: abgemeldet würde die Login-Seite gecacht.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(['/static/manifest.json', '/static/style.css']))
      .catch((err) => {
        console.error('Service Worker: Cache error:', err);
      })
  );
  self.skipWaiting();
});

// Activate Event: Alte Caches löschen
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
  self.clients.claim();
});

// Holt aus dem Netz und cacht nur echte 200er, nie Weiterleitungen (Login).
async function fetchAndCache(event, key) {
  const response = await fetch(event.request);
  if (response.status === 200 && !response.redirected) {
    const clone = response.clone();
    event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(key, clone)));
  }
  return response;
}

// Fetch Event: App-Shell '/' Network-First, statische Dateien Cache-First.
// Alles andere (/api, /login, übrige Seiten) läuft direkt über das Netz.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    if (url.pathname !== '/') return;
    event.respondWith(
      fetchAndCache(event, '/').catch(async () => (await caches.match('/')) || Response.error())
    );
    return;
  }

  if (url.pathname.startsWith('/static/js/') || url.pathname === '/static/style.css' ||
      url.pathname === '/static/manifest.json') {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetchAndCache(event, request))
    );
  }
});
