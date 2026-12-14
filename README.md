# Screen rotation test

Test page for the VNNOX full-screen Web page widget: alternates an embedded video and image every 10s.

URL params: `debug=0` hides the overlay, `dur=12` sets slot seconds, `sync=0` uses a local timer, `video=URL` / `image=URL` test real creatives.

## Offline playback (v2)

- `sw.js` is a service worker: network first, cached copy when the network is down or slower than 4s. The page must load once while online to be saved.
- `offline.appcache` is a fallback for old browsers without service workers.
- The bottom-right tag shows `OFFLINE READY` (green) once the page is saved. The debug bar shows `net`, `page loads` (counter that survives reloads), `prev load`, `sw`, `cached`, `appcache`.

## v8

The video is a separate file, `video-a.mp4`, instead of base64 inside the page (page went from ~600 KB to ~90 KB). `sw.js` caches it and answers the browser's byte-range requests from the cache, so it also plays offline.
