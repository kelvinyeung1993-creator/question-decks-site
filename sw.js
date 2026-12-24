// Keeps a copy of the site so it opens offline. The newest version is used whenever there is a connection.
const CACHE = 'question-decks-1';
const FILES = ['./', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.png'];

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));

self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(e.request.url, { cache: 'no-cache' });
      if (fresh.ok) await cache.put(e.request.url, fresh.clone());
      return fresh;
    } catch (error) {
      return await cache.match(e.request.url, { ignoreSearch: true }) || Response.error();
    }
  })());
});
