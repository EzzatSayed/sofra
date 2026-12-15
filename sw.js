/* Sofra service worker: web push for order notifications */
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'طلب جديد', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'طلب جديد';
  const opts = {
    body: d.body || '',
    tag: 'sofra-order-' + (d.no || ''),
    renotify: true,
    requireInteraction: true,
    data: { url: d.url || '/' },
    dir: 'rtl',
    lang: 'ar'
  };
  e.waitUntil((async () => {
    try {
      const c = await caches.open('push-log');
      await c.put('/__push_last', new Response(JSON.stringify({ at: Date.now(), payload: d }), { headers: { 'content-type': 'application/json' } }));
    } catch (err) {}
    await self.registration.showNotification(title, opts);
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) {
      if ('focus' in c) { try { c.navigate(url); } catch (err) {} return c.focus(); }
    }
    if (self.clients.openWindow) return self.clients.openWindow(url);
  }));
});
