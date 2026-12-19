const CACHE = 'ofm-mobile-shell-v3'
// Replaced by the standalone UI build with a content-derived token.
const BUILD = 'dev'
const SHELL = [
  '/mobile',
  '/mobile.webmanifest',
  '/mobile-icon.svg',
  '/mobile-icon-192.png',
  '/mobile-icon-512.png',
]

self.addEventListener('install', event => {
  event.waitUntil(caches.open(`${CACHE}-${BUILD}`).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('ofm-mobile-') && key !== `${CACHE}-${BUILD}`).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/') || url.pathname.startsWith('/health')) return

  if (request.mode === 'navigate' && (url.pathname === '/mobile' || url.pathname === '/mobile/')) {
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone()
          event.waitUntil(caches.open(`${CACHE}-${BUILD}`).then(cache => cache.put('/mobile', copy)))
          return response
        })
        .catch(() => caches.match('/mobile')),
    )
    return
  }

  if (url.pathname.startsWith('/assets/')) {
    // Some mobile chunks have stable filenames across builds; use network-first
    // for the whole mobile bundle so an installed PWA never runs stale code.
    if (/\/assets\/mobile(?:[-\w]*)?\.(?:js|css)$/.test(url.pathname)) {
      event.respondWith(
        fetch(request)
          .then(response => {
            if (response.ok) {
              const copy = response.clone()
              event.waitUntil(caches.open(`${CACHE}-${BUILD}`).then(cache => cache.put(request, copy)))
            }
            return response
          })
          .catch(() => caches.match(request)),
      )
      return
    }
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request).then(response => {
        if (response.ok) {
          const copy = response.clone()
          event.waitUntil(caches.open(`${CACHE}-${BUILD}`).then(cache => cache.put(request, copy)))
        }
        return response
      })),
    )
    return
  }

  if (SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request).then(response => {
        if (response.ok) {
          const copy = response.clone()
          event.waitUntil(caches.open(`${CACHE}-${BUILD}`).then(cache => cache.put(request, copy)))
        }
        return response
      })),
    )
  }
})
