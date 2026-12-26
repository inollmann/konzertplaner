// Der Server ersetzt 'dev' durch eine Prüfsumme der Dateien in static/. So
// ändert sich dieses Skript mit jeder neuen Version, und der Browser merkt es.
const CACHE_NAME = 'konzertplaner-dev';
// Bibliotheken bleiben über Versionen der App hinweg gleich. Die Zahl nur
// erhöhen, um alte Bibliotheken aus dem Browser zu räumen.
const VENDOR_CACHE = 'konzertplaner-vendor-1';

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
          if (cacheName !== CACHE_NAME && cacheName !== VENDOR_CACHE) {
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
  self.clients.claim();
});

// Holt aus dem Netz und cacht nur echte 200er, nie Weiterleitungen (Login).
async function fetchAndCache(event, key, options, cacheName = CACHE_NAME) {
  const response = await fetch(event.request, options);
  if (response.status === 200 && !response.redirected) {
    const clone = response.clone();
    event.waitUntil(caches.open(cacheName).then((cache) => cache.put(key, clone)));
  }
  return response;
}

// Fetch Event: App-Shell '/' und statische Dateien Network-First, damit nie
// alte und neue Dateien gemischt werden. Der Cache hilft nur ohne Verbindung.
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

  // Cache-First: die Version steht im Pfad, der Inhalt ändert sich also nie.
  if (url.pathname.startsWith('/static/vendor/')) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetchAndCache(event, request, {}, VENDOR_CACHE))
    );
    return;
  }

  if (url.pathname.startsWith('/static/js/') || url.pathname === '/static/style.css' ||
      url.pathname === '/static/manifest.json') {
    event.respondWith(
      fetchAndCache(event, request, { cache: 'no-cache' })
        .catch(async () => (await caches.match(request)) || Response.error())
    );
  }
});
