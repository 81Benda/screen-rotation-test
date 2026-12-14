// Offline cache for the rotation test page and its video.
// Page: network first (4s timeout), cached copy when offline.
// Video: cache first, with Range support (the browser asks for byte ranges of media files).
var VERSION = 'v11';
var CACHE = 'rotation-' + VERSION;
var PAGE_URLS = ['./', './index.html'];
var MEDIA_URLS = ['./video-a.mp4'];
var NET_TIMEOUT_MS = 4000;

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(PAGE_URLS.concat(MEDIA_URLS)); })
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

function sameOrigin(req) { return new URL(req.url).origin === self.location.origin; }

function isPage(req) {
  if (req.mode === 'navigate') return true;
  var p = new URL(req.url).pathname;
  return sameOrigin(req) && (/\/$/.test(p) || /\/index\.html$/.test(p));
}

function isMedia(req) {
  return sameOrigin(req) && /\.(mp4|webm|jpg|jpeg|png)$/i.test(new URL(req.url).pathname);
}

function fromCache(req) {
  return caches.open(CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (r) {
      return r || (isPage(req) ? c.match('./', { ignoreSearch: true }) : undefined);
    });
  });
}

function pageResponse(req) {
  return new Promise(function (resolve) {
    var done = false;
    function finish(r) { if (!done && r) { done = true; resolve(r); } }
    var timer = setTimeout(function () { fromCache(req).then(finish); }, NET_TIMEOUT_MS);
    // no-cache: always ask GitHub if the page changed (GitHub Pages lets browsers keep it
    // 10 minutes otherwise, which delayed updates on the player)
    fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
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
    })['catch'](function () {
      fromCache(req).then(function (r) {
        clearTimeout(timer);
        finish(r || new Response('<h1 style="color:#fff;background:#000">offline, no cached copy</h1>',
          { headers: { 'Content-Type': 'text/html' } }));
      });
    });
  });
}

// Turn a full cached response into a 206 partial response for a Range request.
function rangeResponse(full, rangeHeader) {
  var type = full.headers.get('Content-Type') || 'video/mp4';
  return full.arrayBuffer().then(function (buf) {
    var total = buf.byteLength;
    var m = /bytes=(\d*)-(\d*)/.exec(rangeHeader || '');
    if (!m) return new Response(buf, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(total), 'Accept-Ranges': 'bytes' } });
    var start, end;
    if (m[1] === '') { start = Math.max(0, total - parseInt(m[2], 10)); end = total - 1; }
    else { start = parseInt(m[1], 10); end = m[2] === '' ? total - 1 : Math.min(parseInt(m[2], 10), total - 1); }
    if (start >= total || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
    }
    return new Response(buf.slice(start, end + 1), {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes'
      }
    });
  });
}

function mediaResponse(req) {
  var range = req.headers.get('range');
  return caches.open(CACHE).then(function (c) {
    return c.match(req.url, { ignoreSearch: true }).then(function (cached) {
      if (cached) return range ? rangeResponse(cached, range) : cached;
      // not cached yet: fetch the whole file once, keep it, answer from it
      var u = new URL(req.url); u.search = '';
      return fetch(u.toString()).then(function (res) {
        if (!res || res.status !== 200) return res;
        return c.put(u.toString(), res.clone()).then(function () {
          return range ? rangeResponse(res, range) : res;
        });
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  if (isPage(req)) e.respondWith(pageResponse(req));
  else if (isMedia(req)) e.respondWith(mediaResponse(req));
});
