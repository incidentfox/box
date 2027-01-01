// Minimal service worker: makes the app installable + caches the shell so it
// opens instantly. Network-first for everything; falls back to cache offline.
const CACHE = 'cc-mobile-v169';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || request.url.includes('/api/') || request.url.includes('/ws')) return;
  e.respondWith(
    fetch(request).then((res) => {
      if (res.ok && new URL(request.url).origin === location.origin) {
        const copy = res.clone(); caches.open(CACHE).then((c) => c.put(request, copy));
      }
      return res;
    }).catch(() => caches.match(request).then((r) => r || caches.match('/index.html')))
  );
});

// Only render known labels and counts. Never display an arbitrary payload or open a supplied URL.
const agents = new Map(Object.entries({
  codex: 'Codex', claude: 'Claude', gemini: 'Gemini', agy: 'Antigravity',
  mac: 'Computer Use', experiential: 'Experiential', deepseek: 'DeepSeek', box: 'Box',
}));
function chatId(id) {
  return typeof id === 'string' && /^[\w-]{6,96}$/.test(id) ? id : null;
}
function duration(seconds) {
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm' + (seconds % 60 ? ' ' + seconds % 60 + 's' : '');
  return Math.floor(minutes / 60) + 'h' + (minutes % 60 ? ' ' + minutes % 60 + 'm' : '');
}
function replyNotification(event) {
  let info;
  try { info = event.data?.json(); } catch {}
  const id = chatId(info?.id);
  const agent = agents.get(info?.agent);
  const icon = '/icons/icon-192.png';
  const written = typeof info?.title === 'string' && info.title.trim() && typeof info.body === 'string' && info.body.trim();
  if (info?.note === true && written) {
    // Its own tag, so a later reply in the same chat does not replace an unread question.
    return [info.title, { body: info.body, icon, tag: id ? 'box-note-' + id : undefined, data: { id } }];
  }
  if (!id || !agent || !Number.isSafeInteger(info.seconds) || info.seconds < 1) {
    return ['Box', { body: 'A reply is ready. Open Box to read it.', icon, tag: 'box-reply' }];
  }
  if (written) {
    return [info.title, { body: info.body, icon, tag: 'box-reply-' + id, data: { id } }];
  }
  const cues = [];
  if (info.question === true) cues.push('Question for you');
  if (info.report === true) cues.push('Report ready');
  if (info.pull === true) cues.push('Pull request linked');
  if (Number.isSafeInteger(info.files) && info.files > 0) cues.push(info.files === 1 ? '1 file' : info.files + ' files');
  if (!cues.length && Number.isSafeInteger(info.words) && info.words >= 200) {
    cues.push(Math.ceil(info.words / 220) + ' min read');
  }
  cues.push('Tap to open chat');
  return [agent + ' replied in ' + duration(info.seconds), {
    body: cues.join(' · '), icon, tag: 'box-reply-' + id, data: { id },
  }];
}
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification(...replyNotification(event)));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = chatId(event.notification.data?.id);
    const windows = await self.clients.matchAll({ type: 'window' });
    const box = windows.find(client => client.frameType === 'top-level' && new URL(client.url).origin === self.location.origin);
    if (box) {
      if (id) box.postMessage({ type: 'box-open-reply', id });
      return box.focus();
    }
    return self.clients.openWindow(id ? '/sessions/' + id : '/');
  })());
});
