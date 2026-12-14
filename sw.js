// Offline cache for the rotation test page.
var VERSION = 'v5';
var CACHE = 'rotation-' + VERSION;
var PAGE_URLS = ['./', './index.html'];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(PAGE_URLS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isPage(req) {
  if (req.mode === 'navigate') return true;
  var u = new URL(req.url);
  return u.origin === self.location.origin &&
    (/\/$/.test(u.pathname) || /\/index\.html$/.test(u.pathname));
}

function fromCache(req) {
  return caches.open(CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (r) {
      return r || c.match('./', { ignoreSearch: true });
    });
  });
}

// Cache first: the page comes from the player's own storage instantly (no network wait),
// and a fresh copy is fetched in the background for the next load.
function refresh(req) {
  return fetch(req).then(function (res) {
    if (res && res.ok) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) {
        var u = new URL(req.url); u.search = '';
        c.put(u.toString(), copy);
      });
    }
    return res;
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || !isPage(req)) return; // only the page itself is handled
  e.respondWith(fromCache(req).then(function (cached) {
    if (cached) {
      e.waitUntil(refresh(req)['catch'](function () {}));
      return cached;
    }
    return refresh(req)['catch'](function () {
      return new Response('<h1 style="color:#fff;background:#000">offline, no cached copy</h1>',
        { headers: { 'Content-Type': 'text/html' } });
    });
  }));
});
