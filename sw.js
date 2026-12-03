// Offline support.
//
// The app's own files, and the street map and place list once they've been
// downloaded: from the network when there's signal (checked with the server
// every time, so a new version arrives whole rather than mixed with cached
// old files), from the cache when there isn't, or when the network is too
// slow to answer.
// The base map: tiles, fonts and icons are kept as they're viewed, so the
// areas you've looked at (say, while previewing a route) still draw offline.

const APP = 'saferide-app-v1';
const MAP = 'saferide-map-v1';
const MAX_MAP_FILES = 1500;  // oldest are dropped past this (tiles are ~10–60 KB)
const NETWORK_WAIT = 4000;   // ms before a cached copy is used instead

const MAPLIBRE = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl';
const SHELL = [
  './', 'app.js', 'router.js', 'directions.js', 'streets.js', 'places.js', 'voice.js', 'styles.css',
  'icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'manifest.webmanifest',
  'data/network.json', 'data/display.json', 'data/ltn.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const app = await caches.open(APP);
    await app.addAll(SHELL.map((u) => new Request(u, { cache: 'no-cache' })));
    const map = await caches.open(MAP);
    await map.addAll([MAPLIBRE + '.js', MAPLIBRE + '.css']).catch(() => {}); // else cached on first use
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== APP && k !== MAP) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate') {
    // Any page load (with or without a shared route in the query) is index.html.
    e.respondWith(networkFirst(req.url, APP, new URL('./', self.registration.scope).href));
  } else if (url.origin === self.location.origin) {
    e.respondWith(networkFirst(req.url, APP, url.origin + url.pathname));
  } else if (url.href.startsWith(MAPLIBRE)) {
    e.respondWith(cacheFirst(req, MAP));
  } else if (url.hostname === 'tiles.openfreemap.org') {
    // Styles and tile indexes change; tiles, fonts and sprites have versioned or fixed URLs.
    const changes = /^\/(styles\/[^/]+|[a-z_]+)$/.test(url.pathname);
    e.respondWith(changes ? networkFirst(req.url, MAP, req.url) : cacheFirst(req, MAP));
  }
  // Everything else (routing, search, elevation) goes straight to the network.
});

async function networkFirst(url, cacheName, key) {
  const cache = await caches.open(cacheName);
  const network = fetch(url, { cache: 'no-cache' }).then((res) => {
    if (res.ok) cache.put(key, res.clone());
    return res;
  });
  network.catch(() => {}); // a late failure after the cache answered isn't an error
  try {
    const first = await Promise.race([network, new Promise((r) => setTimeout(r, NETWORK_WAIT, null))]);
    if (first) return first;
  } catch { /* no signal */ }
  return (await cache.match(key, { ignoreSearch: true })) ?? network;
}

let puts = 0;
async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    if (++puts % 50 === 0) trim(cache);
  }
  return res;
}

async function trim(cache) {
  const keys = await cache.keys(); // oldest first
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_MAP_FILES))) {
    if (!k.url.startsWith(MAPLIBRE)) await cache.delete(k);
  }
}
