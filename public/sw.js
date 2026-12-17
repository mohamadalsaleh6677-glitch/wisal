/* SOCIA service worker — instant repeat visits (stale-while-revalidate shell) + offline fallback + push.
   API, media and the admin panel always go straight to the network and are never cached. */
const V = '__ASSET_V__';
const C = 'socia-' + V;
const ASSETS = ['/', '/styles.css?v=' + V, '/chat-icon.css?v=' + V, '/chat-v2.css?v=' + V, '/i18n.js?v=' + V, '/app.js?v=' + V, '/chat-icon.js?v=' + V, '/chat-v2.js?v=' + V, '/logo.svg', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/manifest.webmanifest'];
self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then(c => Promise.all(ASSETS.map(u => c.add(u).catch(() => null)))).catch(() => {}));
});
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
function isLive(u) {
  return u.pathname.startsWith('/api/') || u.pathname.startsWith('/media/') || u.pathname.startsWith('/admin');
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || isLive(url)) return; // live network, untouched
  // Navigations: network-first so the HTML shell stays fresh, cached shell as offline fallback.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => {
      if (r && r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put('/', cp)).catch(() => {}); }
      return r;
    }).catch(() => caches.match(req).then(hit => hit || caches.match('/'))));
    return;
  }
  // Static assets: stale-while-revalidate (instant from cache, refresh in background).
  e.respondWith(caches.match(req).then(hit => {
    const fresh = fetch(req).then(r => {
      if (r && r.ok && r.type === 'basic') { const cp = r.clone(); caches.open(C).then(c => c.put(req, cp)).catch(() => {}); }
      return r;
    }).catch(() => hit);
    if (hit) { e.waitUntil(fresh.catch(() => {})); return hit; }
    return fresh;
  }));
});
// Web Push (iOS 16.4+ for installed Home Screen web apps; requires VAPID keys on the server to send).
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (_) { data = { title: 'SOCIA', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(data.title || 'SOCIA', { body: data.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: { url: data.url || '/' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if ('focus' in c) { c.navigate && c.navigate(target); return c.focus(); } }
    return self.clients.openWindow && self.clients.openWindow(target);
  }));
});
