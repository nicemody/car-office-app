/* مكتب تأجير السيارات — service worker للإشعارات */
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'مكتب تأجير السيارات';
  const opts = {
    body: d.body || '',
    dir: 'rtl',
    lang: 'ar',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: d.tag || 'car-office',
    renotify: !!d.tag,
    requireInteraction: false,
    data: { url: d.url || './' }
  };
  if (Array.isArray(d.vibrate)) opts.vibrate = d.vibrate;
  e.waitUntil(self.registration.showNotification(title, opts));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.indexOf('car-office-app') !== -1 && 'focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
