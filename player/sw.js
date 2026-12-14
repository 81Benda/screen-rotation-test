// Keeps the player's own files (page, script, settings) for offline use.
// Network first with a 4 second limit, then the saved copy. Media files are not handled
// here: player.js downloads them into its own cache ("rs-media-v1").
var CACHE = 'rs-shell-v1';
var SHELL = ['./', './player.js', '../config.js'];
var NET_TIMEOUT_MS = 4000;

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
  var root = new URL('../', self.location).pathname;         // repo root
  if (req.mode === 'navigate' || u.pathname === base || u.pathname === base + 'index.html') return new URL('./', self.location).href;
  if (u.pathname === base + 'player.js') return new URL('./player.js', self.location).href;
  if (u.pathname === root + 'config.js') return new URL('../config.js', self.location).href;
  return null;
}

function fromCache(key) {
  return caches.open(CACHE).then(function (c) { return c.match(key); });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var key = shellKey(req);
  if (!key) return;
  e.respondWith(new Promise(function (resolve) {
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
  }));
});
