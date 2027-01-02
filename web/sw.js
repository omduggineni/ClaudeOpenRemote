// App-shell cache only. API traffic (/api/*) and sign-in (/auth/*: the callback page carries the new session) are never cached or intercepted.
const CACHE = 'pinwheel-v28';
const SHELL = ['/', '/boot.mjs', '/kernel.mjs', '/app.js', '/plugins/index.mjs', '/plugins/solid-ui.mjs', '/plugins/builtin-commands.mjs', '/plugins/extensions.mjs', '/plugins/ext-secrets.mjs', '/plugins/ext-push.mjs', '/plugins/slash-bar.mjs', '/plugins/extensions-menu.mjs', '/plugins/attachments.mjs', '/plugins/markdown.mjs', '/plugins/code-blocks.mjs', '/plugins/composer.mjs', '/plugins/options.mjs', '/plugins/voice.mjs', '/plugins/screen-setup.mjs', '/plugins/screen-home.mjs', '/plugins/screen-chat.mjs', '/plugins/chat-messages.mjs', '/plugins/settings.mjs', '/vendor/solid.js', '/vendor/solid-web.js', '/vendor/solid-store.js', '/vendor/solid-html.js', '/ext/index.mjs', '/ext/secrets.mjs', '/ext/push.mjs', '/rpc.mjs', '/style.css', '/manifest.webmanifest', '/icon-192.png', '/favicon-32.png', '/pinwheel.svg'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.pathname.startsWith('/api/') || u.pathname.startsWith('/auth/')) return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});

// Web Push (bridge/plugins/push.mjs sends, web/ext/push.mjs subscribes). Every push shows a notification: iOS revokes subscriptions that
// receive silent pushes. The computer already skips the chat the user has on screen.
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(String(d.title || 'Pinwheel'), { body: String(d.body || ''), tag: d.tag || undefined, renotify: !!d.tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { chat: d.chat || null } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const chat = e.notification.data?.chat || null;
  e.waitUntil((async () => {
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find((c) => new URL(c.url).origin === location.origin);
    if (w) { await w.focus().catch(() => {}); if (chat) w.postMessage({ type: 'open', chat }); return; }
    await clients.openWindow(chat ? '/#open=' + encodeURIComponent(JSON.stringify(chat)) : '/');
  })());
});
