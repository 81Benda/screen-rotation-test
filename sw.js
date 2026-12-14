// Offline cache for the rotation test page.
// Network first (so updates arrive while online), cached copy when the network is down or slow.
var VERSION = 'v4';
var CACHE = 'rotation-' + VERSION;
var PAGE_URLS = ['./', './index.html'];
var NET_TIMEOUT_MS = 4000;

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

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || !isPage(req)) return; // only the page itself is handled
  e.respondWith(new Promise(function (resolve) {
    var done = false;
    function finish(r) { if (!done && r) { done = true; resolve(r); } }
    var timer = setTimeout(function () { fromCache(req).then(finish); }, NET_TIMEOUT_MS);
    fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) {
          var u = new URL(req.url); u.search = '';
          c.put(u.toString(), copy);
        });
        clearTimeout(timer); finish(res);
      } else {
        fromCache(req).then(function (r) { clearTimeout(timer); finish(r || res); });
      }
    }).catch(function () {
      fromCache(req).then(function (r) {
        clearTimeout(timer);
        finish(r || new Response('<h1 style="color:#fff;background:#000">offline, no cached copy</h1>',
          { headers: { 'Content-Type': 'text/html' } }));
      });
    });
  }));
});
