// Field Verification PWA - Service Worker
//
// RELEASE RULE: bump CACHE_NAME for every real release (for example field-verify-v4).
// On activation, every cache whose name differs from CACHE_NAME is deleted. Nothing else is.
// User data (IndexedDB: projects, rows, photos, originals) is never touched by this worker.
//
// Strategy:
//  - App shell (index.html, manifest.json, js/*.js, navigations): network-first, so a new
//    release reaches the user on the next online load. Falls back to the cached copy offline.
//  - Icons and the vendored ExcelJS library: cache-first (their names do not change between releases).
//  - Each precached file is stored separately, so one missing file cannot block installation.

const CACHE_NAME = 'field-verify-v3';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './js/store-core.js',
  './js/store-idb.js',
  './vendor/exceljs.min.js',
  './192.png',
  './512.png',
  './imaskable-512.png',
  './apple-touch-icon.png',
  './favicon.png'
];

const SHELL_PATHS = ['./', './index.html', './manifest.json', './js/store-core.js', './js/store-idb.js'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(CORE_ASSETS.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (res.ok) await cache.put(url, res.clone());
        else console.warn('[sw] precache skipped (HTTP ' + res.status + '):', url);
      } catch (err) {
        console.warn('[sw] precache skipped (network):', url);
      }
    }));
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isShellRequest(req, url) {
  if (req.mode === 'navigate') return true;
  return SHELL_PATHS.some((p) => url.pathname === new URL(p, self.registration.scope).pathname);
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const cached = (await cache.match(req)) || (await cache.match('./index.html'));
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // cross-origin requests are not intercepted
  if (isShellRequest(req, url)) event.respondWith(networkFirst(req));
  else event.respondWith(cacheFirst(req));
});
