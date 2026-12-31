self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).catch(
        () =>
          new Response(
            `<!doctype html>
            <html lang="en">
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width">
            <title>Egri</title>
            <h2>Egri</h2>
            <p>Cannot reach the server. Try again when you are back online.</p>
            <a href="/">Reconnect</a>
            <script>
              try {
                const labels = JSON.parse(localStorage.getItem('egri.offline.v1'))
                if (labels && labels.lang && labels.message && labels.retry) {
                  document.documentElement.lang = labels.lang
                  document.querySelector('p').textContent = labels.message
                  document.querySelector('a').textContent = labels.retry
                }
              } catch {
                // Use the built-in labels when site storage is unavailable.
              }
            </script>
            </html>`,
            { headers: { 'Content-Type': 'text/html;charset=utf-8' } },
          ),
      ),
    )
  }
})
