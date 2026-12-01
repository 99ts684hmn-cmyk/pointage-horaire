'use strict';

// Service worker de l'appli Bœuf & Cow : reçoit les notifications (Web Push)
// et ouvre la bonne page quand on touche la notification.
// Aucun cache : l'appli fonctionne exactement comme dans le navigateur.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Bœuf & Cow', {
    body: d.body || '',
    icon: '/logo-192.png',
    badge: '/logo-192.png',
    tag: d.tag || undefined,
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if ('navigate' in c) {
        try { await c.focus(); await c.navigate(url); return; } catch (e) { /* on ouvre une fenêtre */ }
      }
    }
    await self.clients.openWindow(url);
  })());
});
