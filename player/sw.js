// Offline support for the player.
// - Page, script and settings: network first (limit 3s), saved copy when offline. When the
//   device knows it is offline the saved copy is used at once, so a reload is not black.
// - Media files: served from the player's media cache ("rs-media-v1", filled by player.js)
//   when they are there. That lets the page show the last picture instantly on reload.
var CACHE = 'rs-shell-v2';
var MEDIA_CACHE = 'rs-media-v1';
var SHELL = ['./', './player.js', '../config.js'];
var NET_TIMEOUT_MS = 3000;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); })
    .then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return /^rs-shell-/.test(k) && k !== CACHE; })
      .map(function (k) { return caches['delete'](k); }));
  }).then(function () { return self.clients.claim(); }));
});

function shellKey(req) {
  var u = new URL(req.url);
  if (u.origin !== self.location.origin) return null;
  var base = new URL('./', self.location).pathname;          // .../player/
  var root = new URL('../', self.location).pathname;         // site root
  if (req.mode === 'navigate' || u.pathname === base || u.pathname === base + 'index.html') return new URL('./', self.location).href;
  if (u.pathname === base + 'player.js') return new URL('./player.js', self.location).href;
  if (u.pathname === root + 'config.js') return new URL('../config.js', self.location).href;
  return null;
}

function fromCache(key) {
  return caches.open(CACHE).then(function (c) { return c.match(key); });
}

function shellResponse(key) {
  if (self.navigator && self.navigator.onLine === false) {
    return fromCache(key).then(function (r) { return r || fetch(key); });
  }
  return new Promise(function (resolve) {
    var done = false;
    function finish(r) { if (!done && r) { done = true; resolve(r); } }
    var timer = setTimeout(function () { fromCache(key).then(finish); }, NET_TIMEOUT_MS);
    // no-cache: always ask the server whether the file changed (GitHub Pages otherwise lets
    // browsers keep files for 10 minutes)
    fetch(key, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(key, copy); });
        clearTimeout(timer); finish(res);
      } else {
        fromCache(key).then(function (r) { clearTimeout(timer); finish(r || res); });
      }
    })['catch'](function () {
      fromCache(key).then(function (r) {
        clearTimeout(timer);
        finish(r || new Response('offline', { status: 503 }));
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var key = shellKey(req);
  if (key) { e.respondWith(shellResponse(key)); return; }
  // pictures the page asks for by URL (the boot picture): answer from the media cache
  if (req.destination === 'image' || /\.(jpe?g|png|gif|webp)(\?|$)/i.test(req.url)) {
    e.respondWith(caches.open(MEDIA_CACHE).then(function (c) { return c.match(req.url); })
      .then(function (r) { return r || fetch(req); }));
  }
});
