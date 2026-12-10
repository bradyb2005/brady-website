// Service worker: shows push notifications from the notifier and opens the plan when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let msg;
  try {
    msg = e.data.json();
  } catch {
    msg = { title: 'Daily Agenda', body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(self.registration.showNotification(msg.title || 'Daily Agenda', {
    body: msg.body || '',
    tag: msg.tag,
    icon: '../../assets/agenda-icon-192.png',
    data: { url: msg.url || self.registration.scope },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || self.registration.scope;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) {
        await w.focus();
        if ('navigate' in w) await w.navigate(url);
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
