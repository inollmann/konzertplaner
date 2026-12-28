// Der Server ersetzt 'dev' durch eine Prüfsumme der Dateien in static/. So
// ändert sich dieses Skript mit jeder neuen Version, und der Browser merkt es.
const CACHE_NAME = 'konzertplaner-dev';
// Bibliotheken bleiben über Versionen der App hinweg gleich. Die Zahl nur
// erhöhen, um alte Bibliotheken aus dem Browser zu räumen.
const VENDOR_CACHE = 'konzertplaner-vendor-1';
// Tickets für den Einlass ohne Netz; gefüllt und geleert von js/ticket-offline.js.
const TICKET_CACHE = 'konzertplaner-tickets';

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
          if (![CACHE_NAME, VENDOR_CACHE, TICKET_CACHE].includes(cacheName)) {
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

  // Cache-First: hinter einer ID ändert sich der Inhalt nie, und am Einlass ist
  // das Netz oft überlastet. PDFs öffnen sich als eigene Seite, daher zuerst.
  if (url.pathname.startsWith('/api/ticket-files/')) {
    event.respondWith(
      caches.match(url.pathname, { cacheName: TICKET_CACHE }).then((cached) => cached || fetch(request))
    );
    return;
  }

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

// ── App vollständig aufheben ─────────────────────────────────────────────

/** Fehlende Dateien der App nachladen, damit sie auch ohne Netz startet. */
async function keepApp(urls) {
  for (const url of urls) {
    const vendor = url.startsWith('/static/vendor/');
    if (url !== '/' && !url.startsWith('/static/')) continue;
    const cache = await caches.open(vendor ? VENDOR_CACHE : CACHE_NAME);
    if (await cache.match(url)) continue;
    const response = await fetch(url, { cache: vendor ? 'default' : 'no-cache' });
    if (response.status === 200 && !response.redirected) await cache.put(url, response);
  }
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'keep-app') {
    event.waitUntil(keepApp(event.data.urls).catch(() => { /* offline: beim nächsten Öffnen */ }));
  }
});

// ── Push-Nachrichten ─────────────────────────────────────────────────────
// Inhalt vom Server (push.py): {id, type, event, title, body}.

/** Offene Fenster der App selbst, nicht der Login-Seite. */
async function appWindows() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.filter((client) => new URL(client.url).pathname === '/');
}

async function showPush(data) {
  let message;
  try { message = data?.json(); } catch { /* unlesbar: allgemeiner Text */ }
  const windows = await appWindows();
  // Browser verlangen zu jeder Nachricht eine Anzeige. Ist die App gerade zu
  // sehen, bleibt sie stumm, und die Glocke holt sich den neuen Stand sofort.
  await self.registration.showNotification(message?.title || 'Konzertplaner', {
    body: message?.body || 'Es gibt Neuigkeiten.',
    icon: '/static/icon-192x192.png',
    badge: '/static/badge-96x96.png',
    lang: 'de',
    tag: message?.id || 'konzertplaner',
    data: { id: message?.id || '', type: message?.type || '', event: message?.event || null },
    silent: windows.some((client) => client.visibilityState === 'visible'),
  });
  for (const client of windows) client.postMessage({ type: 'push' });
}

self.addEventListener('push', (event) => event.waitUntil(showPush(event.data)));

/** Offenes Fenster nach vorn holen, sonst die App öffnen; das Ziel kennt die App. */
async function openTarget({ id, type }) {
  const target = type === 'test' ? '' : id;
  const windows = await appWindows();
  const client = windows.find((c) => c.focused) || windows.find((c) => c.visibilityState === 'visible') || windows[0];
  if (client) {
    try {
      await client.focus();
      if (target) client.postMessage({ type: 'open-notification', id: target });
      return;
    } catch { /* lässt sich nicht nach vorn holen: neues Fenster */ }
  }
  // Als Parameter, nicht als #Hash: nur der übersteht die Anmeldung.
  await self.clients.openWindow(target ? `/?notification=${encodeURIComponent(target)}` : '/');
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openTarget(event.notification.data || {}));
});

/** Der Browser hat das Abo ersetzt: neu anmelden, sofern Push hier noch an ist.
 *  Klappt es nicht, holt es die App beim nächsten Öffnen nach (js/push.js). */
async function renewSubscription() {
  const response = await fetch('/api/account/push');
  if (!response.ok) return;
  const { public_key: applicationServerKey, endpoint } = await response.json();
  if (!endpoint) return;
  const subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  await fetch('/api/account/push', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription),
  });
}

self.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(renewSubscription()));
