self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).catch(
        () =>
          new Response(
            '<meta charset=utf-8><meta name="viewport" content="width=device-width"><title>Egri</title><h2>Egri</h2><p>无法连接服务器。恢复网络后请<a href="/">重新连接</a>。</p>',
            { headers: { 'Content-Type': 'text/html;charset=utf-8' } },
          ),
      ),
    )
  }
})
