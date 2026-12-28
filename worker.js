/* The build injects the complete static shell and a content-derived cache version. */
const cacheName = 'paper-current-' + self.registration.scope + ':__CACHE__';
const shell = __SHELL__;
const root = self.registration.scope;
const index = new URL('index.html', root).href;
const assets = new Set(shell.map(path => new URL(path, root).href));

self.addEventListener('install', event => {
  // Take over as soon as the new version is cached, instead of waiting for every tab to
  // close; the page reloads itself when this happens (see main.ts).
  self.skipWaiting();
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all([...assets].map(async url => {
      const response = await fetch(new Request(url, {cache:'reload'}));
      if (!response.ok) throw new TypeError('Failed to cache ' + url);
      // Cloudflare Pages redirects /index.html to /. Browsers reject a redirected response for a
      // page load, so store a plain copy; otherwise every reload after install fails.
      await cache.put(url, response.redirected
        ? new Response(await response.blob(), {status:response.status, statusText:response.statusText, headers:response.headers})
        : response);
    }));
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith('paper-current-' + root + ':') && name !== cacheName)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(root)) return;
  const url = new URL(request.url);
  url.search = '';
  if (request.mode === 'navigate' && (url.href === root || url.href === index)) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(index)).then(response => response || fetch(request)));
  } else if (assets.has(url.href)) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(url.href)).then(response => response || fetch(request)));
  }
});
