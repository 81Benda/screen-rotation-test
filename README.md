# Screen rotation system

Videri-style rotation (several creatives taking turns in one paid slot) for mall ad screens
that are managed in NovaStar Vnnox. Each screen shows our web player full screen in a Vnnox
"Webpage" widget.

- `player/`: the web player (plain ES5 for the Chrome 73 WebView in LCB2K players). Clock-synced rotation, offline cache, proof of play and heartbeat. Demo without a server: `player/?demo=1&debug=1`.
- `admin/`: the management pages (Hebrew, right to left): groups, screens, slots, creatives, screen status. The bank keeps each original; for every playlist size a fitted file is made in the browser (images with a canvas, videos with ffmpeg.wasm: the playlist's full size, up to 30 fps and about 10 Mbps, no sound) (`admin/compress.js`, `admin/vendor/` = @ffmpeg/ffmpeg 0.12.15 + @ffmpeg/util 0.12.2, MIT; core loaded from jsdelivr).
- `db/schema.sql`: the Supabase database, access rules and player functions.
- `config.js`: Supabase URL and anon key, shared by the player and the admin pages.
- `SETUP.md`: setup steps (Hebrew).
- `docs/system-history.md`: the system's history, modules and technologies (Hebrew).
- `tools/`: repository checks, not part of the site. `npm run --prefix tools check:es5` checks that the player (`player/`, `config.js`) is still plain ES5. In cloud sessions `.claude/hooks/session-start.sh` installs it; elsewhere run `npm install --prefix tools` once.
- `index.html`, `sw.js`, `video-a.mp4`: the original pilot test page (v11), kept as is.
