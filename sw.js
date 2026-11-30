// apps/perpsim-mobile/sw.js
// 永续模拟 PWA Service Worker：按注册 scope 隔离缓存、原子版本壳升级、绝对放行所有交易所与代理请求
const BUILD_REV = '20261130-9';
const CACHE_PREFIX = 'perpsim-shell:';
const SHELL_ASSETS = [
  './',
  './index.html',
  './css/app.css',
  './js/sim-core.js',
  './js/exchanges.js',
  './js/persist.js',
  './js/motion.js',
  './js/chart.js',
  './js/app.js',
  './vendor/lightweight-charts.standalone.production.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

function cacheNameForScope(scopePath = '/', rev = BUILD_REV) {
  return `${CACHE_PREFIX}${scopePath}:${rev}`;
}

function cachesToDeleteForScope(cacheKeys, scopePath = '/', activeRev = BUILD_REV) {
  const scopePrefix = `${CACHE_PREFIX}${scopePath}:`;
  const activeName = cacheNameForScope(scopePath, activeRev);
  return (Array.isArray(cacheKeys) ? cacheKeys : []).filter(
    k => k.startsWith(scopePrefix) && k !== activeName
  );
}

function shouldHandleRequest(reqUrl, method, selfOrigin, scopePath) {
  if (String(method || 'GET').toUpperCase() !== 'GET') return false;
  let u;
  try {
    u = new URL(reqUrl);
  } catch {
    return false;
  }
  if (u.origin !== selfOrigin) return false;
  // 永远不缓存任何代理或交易所 API 路径
  const p = u.pathname;
  if (p.includes('/api/') || p.includes('/fapi/') || p.endsWith('/info') || u.searchParams.has('url') || u.searchParams.has('target')) {
    return false;
  }
  if (scopePath && !p.startsWith(scopePath)) return false;
  return true;
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  const getScopePath = () => new URL(self.registration.scope).pathname;

  self.addEventListener('install', event => {
    event.waitUntil((async () => {
      const cache = await caches.open(cacheNameForScope(getScopePath()));
      // 原子预缓存整套同版本壳资源，避免新 HTML 混用旧 JS
      await Promise.all(SHELL_ASSETS.map(async path => {
        const url = new URL(path, self.registration.scope).href;
        const res = await fetch(url, { cache: 'reload' });
        if (!res.ok) throw new Error('shell ' + path);
        await cache.put(url, res);
      }));
      await self.skipWaiting();
    })());
  });

  self.addEventListener('activate', event => {
    event.waitUntil((async () => {
      const scopePath = getScopePath();
      const keys = await caches.keys();
      const doomed = cachesToDeleteForScope(keys, scopePath, BUILD_REV);
      await Promise.all(doomed.map(k => caches.delete(k)));
      await self.clients.claim();
    })());
  });

  self.addEventListener('fetch', event => {
    const req = event.request;
    const scopePath = getScopePath();
    if (!shouldHandleRequest(req.url, req.method, self.location.origin, scopePath)) return;

    const url = new URL(req.url);
    const isNav = req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');

    // 在线优先（2.5s 超时回退本地预缓存壳）：兼顾单次刷新即刻拿新版与断网离线可用
    event.respondWith((async () => {
      const cache = await caches.open(cacheNameForScope(scopePath));
      const fetchFresh = () => new Promise((resolve, reject) => {
        const tm = setTimeout(() => reject(new Error('net timeout')), 2500);
        // 传入 req.url 而非 navigate Request 对象，避免部分 Safari 版本对 navigate + RequestInit 抛异常
        fetch(req.url, { cache: 'no-cache' })
          .then(res => {
            clearTimeout(tm);
            if (res && res.ok) {
              cache.put(req.url, res.clone()).catch(() => {});
              resolve(res);
            } else {
              reject(new Error('bad status'));
            }
          })
          .catch(err => {
            clearTimeout(tm);
            reject(err);
          });
      });

      try {
        return await fetchFresh();
      } catch {
        const exactHit = await cache.match(req.url);
        if (exactHit) return exactHit;

        if (isNav) {
          const indexUrl = new URL('./index.html', self.registration.scope).href;
          const shellHit = await cache.match(indexUrl);
          if (shellHit) return shellHit;
        }

        return fetch(req);
      }
    })());
  });
}

if (typeof module !== 'undefined') {
  module.exports = {
    BUILD_REV,
    SHELL_ASSETS,
    cacheNameForScope,
    cachesToDeleteForScope,
    shouldHandleRequest,
  };
}
