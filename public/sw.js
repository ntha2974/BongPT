// ebongiu PWA Service Worker
// Strict Network-First for App Shell; NEVER intercepts or caches /api/* requests.
// Bounded self-cleaning cache guarantees zero browser storage bloat over long-term use.
const CACHE_PREFIX = 'ebongiu-pwa-';
const SW_BUILD = '__EBONGIU_SW_BUILD__';
const CACHE_NAME = CACHE_PREFIX + SW_BUILD;
const MAX_CACHE_ENTRIES = 16;
const PRECACHE_URLS = ['/manifest.webmanifest', '/kitty-shop.jpg'];
const SHELL_ASSET_PATHS = new Set([
  '/assets/ebongiu.bundle.js',
  '/assets/ebongiu.bundle.css',
  '/assets/ebongiu.track.js',
  '/manifest.webmanifest',
]);

function isIconPath(pathname) {
  return pathname === '/kitty-shop.jpg'
    || pathname === '/apple-touch-icon.png'
    || pathname === '/apple-touch-icon-precomposed.png'
    || pathname.startsWith('/icons/');
}

function offlineFallbackResponse() {
  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="theme-color" content="#b6386b" />
<title>ebongiu — Không có kết nối mạng</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#fff8fa;color:#4f3543;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  .card{width:100%;max-width:400px;background:#ffffff;border-radius:16px;padding:28px 24px;box-shadow:0 0 0 1px #edd4df,0 8px 24px rgba(148,51,99,.1);text-align:center;display:flex;flex-direction:column;gap:14px;align-items:center}
  .badge{display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;background:rgba(182,56,107,.12);color:#b6386b;font-size:12px;font-weight:700}
  h1{font-size:20px;font-weight:800;color:#44273a;letter-spacing:-.01em}
  p{font-size:13.5px;line-height:1.5;color:#795e6d}
  .btn{display:inline-flex;align-items:center;justify-content:center;width:100%;padding:11px 16px;border-radius:10px;background:linear-gradient(90deg,#b6386b 0%,#ce5482 100%);color:#fff;text-decoration:none;font-size:14px;font-weight:700;margin-top:4px}
</style>
</head>
<body>
  <div class="card">
    <span class="badge">ebongiu PWA</span>
    <h1>Không có kết nối mạng</h1>
    <p>ebongiu cần kết nối Internet để đồng bộ đơn hàng, trạng thái hệ thống và số dư ví theo thời gian thực.</p>
    <a class="btn" href="/">Thử kết nối lại</a>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function putBoundedCache(cacheKey, response) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(cacheKey, response);
    const keys = await cache.keys();
    if (keys.length > MAX_CACHE_ENTRIES) {
      await Promise.all(
        keys.slice(0, keys.length - MAX_CACHE_ENTRIES).map((req) => cache.delete(req).catch(() => false))
      );
    }
  } catch {}
}

async function clearAllEbongiuCaches() {
  const keys = await caches.keys().catch(() => []);
  await Promise.all(
    keys
      .filter((key) => key.startsWith(CACHE_PREFIX))
      .map((key) => caches.delete(key).catch(() => false))
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((u) => cache.add(u))))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .catch(() => {})
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  const replyPort = event.ports && event.ports[0];
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
    if (replyPort) replyPort.postMessage({ ok: true });
  } else if (type === 'CLEAR_SHELL_CACHE') {
    event.waitUntil(
      clearAllEbongiuCaches().then(() => {
        if (replyPort) replyPort.postMessage({ ok: true });
      }).catch(() => {
        if (replyPort) replyPort.postMessage({ ok: false });
      })
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Never intercept cross-origin requests, APIs, tracking pages, SW script itself, or proxied item artwork.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/track/')) return;
  if (url.pathname === '/sw.js') return;
  if (url.pathname.startsWith('/assets/playtogether/')) return;

  // 1. Page navigations: Strict Network-First with revalidation so app & web stay 1:1 in sync.
  if (req.mode === 'navigate' || url.pathname === '/') {
    event.respondWith((async () => {
      try {
        const netRes = await fetch(req, { cache: 'no-cache' });
        if (netRes && netRes.ok && netRes.type === 'basic') {
          event.waitUntil(putBoundedCache('/', netRes.clone()));
        }
        return netRes;
      } catch {
        const cached = await caches.match('/');
        return cached || offlineFallbackResponse();
      }
    })());
    return;
  }

  // 2. App shell bundles & manifest: Strict Network-First with ETag revalidation.
  if (SHELL_ASSET_PATHS.has(url.pathname)) {
    event.respondWith((async () => {
      try {
        const netRes = await fetch(req, { cache: 'no-cache' });
        if (netRes && netRes.ok && netRes.type === 'basic') {
          event.waitUntil(putBoundedCache(url.pathname, netRes.clone()));
        }
        return netRes;
      } catch {
        const cached = await caches.match(url.pathname);
        if (cached) return cached;
        return new Response('', { status: 503, statusText: 'Offline' });
      }
    })());
    return;
  }

  // 3. Brand icons: Stale-While-Revalidate (tiny static assets, strictly bounded set).
  if (isIconPath(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME).catch(() => null);
      const cached = cache ? await cache.match(url.pathname) : null;
      const networkPromise = fetch(req)
        .then((netRes) => {
          if (netRes && netRes.ok && netRes.type === 'basic') {
            putBoundedCache(url.pathname, netRes.clone());
          }
          return netRes;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }
      const netRes = await networkPromise;
      return netRes || new Response('', { status: 404 });
    })());
  }
});
