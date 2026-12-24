// Screen rotation player.
// Runs inside the NovaStar Vnnox "Webpage" widget (Chrome 73 WebView on LCB2K), so this
// file is plain ES5: no arrow functions, let/const, classes or template strings.
//
// How it works:
// - The schedule (group -> slots -> creatives) comes from the server every minute and is
//   kept in localStorage, so the screen keeps playing with no internet.
// - Every media file is downloaded once into the browser's Cache Storage. A creative only
//   goes on screen after its file is fully downloaded.
// - What to show is computed from the clock: slot number = time / slot length. All screens
//   in a group get the same schedule and the same server-corrected clock, so they show the
//   same creative at the same moment, even right after the page is reloaded.
// - Every minute a heartbeat reports what the screen is doing (no log of each play).
//
// URL: player/?s=<screen key>      demo without server: player/?demo=1
// Extra: &debug=1 shows an info overlay, &dur=12 sets the demo images' seconds (demo only).
(function () {
  'use strict';

  var VERSION = 'p1.15';
  var CFG = window.ROTATION_CONFIG || {};
  var MEDIA_CACHE = 'rs-media-v1';

  function param(n, d) {
    var m = new RegExp('[?&]' + n + '=([^&#]*)').exec(location.search);
    return m ? decodeURIComponent(m[1]) : d;
  }
  var KEY = param('s', '');
  var DEMO = param('demo', '') === '1';
  var DEBUG = param('debug', '0') === '1';
  var LS = 'rs_' + (DEMO ? 'demo' : KEY) + '_';

  var stage = document.getElementById('stage');
  var imgs = [document.getElementById('imgA'), document.getElementById('imgB')];
  var vid = document.getElementById('vid');
  var dbg = document.getElementById('dbg');
  var msgEl = document.getElementById('msg');
  var bootT = new Date().getTime();

  // ---------------------------------------------------------------- small helpers
  function lsGet(k) { try { return localStorage.getItem(LS + k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(LS + k, v); return true; } catch (e) { log('storage full: ' + k, true); return false; } }
  function lsJson(k) { try { return JSON.parse(lsGet(k)); } catch (e) { return null; } }
  function z(n) { return (n < 10 ? '0' : '') + n; }
  function hhmmss(ms) { var d = new Date(ms); return z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds()); }

  var logs = [], errCount = 0, recentErrors = [];
  function log(s, isErr) {
    var line = hhmmss(new Date().getTime()) + ' ' + s;
    logs.push((isErr ? '!' : ' ') + line);
    if (logs.length > 10) logs.shift();
    if (isErr) {
      errCount++;
      recentErrors.push(line);
      if (recentErrors.length > 5) recentErrors.shift();
    }
  }
  var anchor = document.createElement('a');
  function absUrl(u) { anchor.href = u; return anchor.href; }

  var loads = (parseInt(lsGet('loads'), 10) || 0) + 1;
  lsSet('loads', String(loads));

  // ---------------------------------------------------------------- clock
  // Player clocks drift; every server answer carries server_time and we keep the offset.
  var clockOffset = parseFloat(lsGet('offset')) || 0;
  function now() { return new Date().getTime() + clockOffset; }
  function learnClock(serverMs, sentAt, gotAt) {
    if (!serverMs || gotAt - sentAt > 5000) return; // slow answer, not precise enough
    var off = serverMs - (sentAt + gotAt) / 2;
    if (Math.abs(off - clockOffset) > 250) {
      log('clock corrected by ' + Math.round(off - clockOffset) + 'ms');
      clockOffset = off;
      lsSet('offset', String(Math.round(off)));
    }
  }

  // Israel date (YYYY-MM-DD) for start/end dates, whatever time zone the player is set to.
  var dayFmt = null;
  try { dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) {}
  var dayMemoMin = -1, dayMemo = '';
  function dayStr(ms) {
    var minute = Math.floor(ms / 60000);
    if (minute === dayMemoMin) return dayMemo;
    var y, m, d;
    if (dayFmt && dayFmt.formatToParts) {
      var parts = dayFmt.formatToParts(new Date(ms));
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].type === 'year') y = parts[i].value;
        else if (parts[i].type === 'month') m = parts[i].value;
        else if (parts[i].type === 'day') d = parts[i].value;
      }
    }
    if (!y) { var dt = new Date(ms); y = dt.getFullYear(); m = z(dt.getMonth() + 1); d = z(dt.getDate()); }
    dayMemoMin = minute; dayMemo = y + '-' + m + '-' + d;
    return dayMemo;
  }
  // Israel date and time to the minute ("2026-12-19 08:30"), for creatives' start and end times.
  var timeFmt = null;
  try { timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); } catch (e) {}
  var minMemoMin = -1, minMemo = '';
  function minStr(ms) {
    var minute = Math.floor(ms / 60000);
    if (minute === minMemoMin) return minMemo;
    var hh, mm;
    if (timeFmt && timeFmt.formatToParts) {
      var parts = timeFmt.formatToParts(new Date(ms));
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].type === 'hour') hh = parts[i].value;
        else if (parts[i].type === 'minute') mm = parts[i].value;
      }
    }
    if (!hh) { var dt = new Date(ms); hh = z(dt.getHours()); mm = z(dt.getMinutes()); }
    if (hh === '24') hh = '00';
    minMemoMin = minute; minMemo = dayStr(ms) + ' ' + hh + ':' + mm;
    return minMemo;
  }
  // Is a creative on at this Israel minute? From its start date and time (00:00 when not set) to
  // the end of its end date and time's minute (23:59 when not set).
  function isOn(c, at) {
    if (c.start && c.start + ' ' + (c.start_time || '00:00') > at) return false;
    if (c.end && c.end + ' ' + (c.end_time || '23:59') < at) return false;
    return true;
  }

  // ---------------------------------------------------------------- schedule
  var sched = null, schedJson = '', schedVer = 0, schedOkAt = parseInt(lsGet('sched_at'), 10) || 0, schedError = '';
  var schedVersion = lsGet('sched_version') || ''; // the server's hash of the schedule we have

  function demoSchedule() {
    var dur = Math.max(3, parseInt(param('dur', '10'), 10) || 10);
    return {
      screen: { id: 'demo', name: 'Demo screen' },
      group: { id: 'demo', name: 'Demo', slot_seconds: dur, fit: 'contain' },
      slots: [
        { id: 'slot-1', position: 1, label: 'Slot 1 (2 creatives)', rotation: 'equal', creatives: [
          { id: 'c-a', name: 'VIDEO A', kind: 'video', file: 'video-a.mp4', poster: 'video-a.jpg', duration: 10, seconds: 10, weight: 1 },
          { id: 'c-b', seconds: dur, name: 'IMAGE B', kind: 'image', file: 'img-b.jpg', weight: 1 }] },
        { id: 'slot-2', position: 2, label: 'Slot 2 (2 creatives)', rotation: 'equal', creatives: [
          { id: 'c-c', seconds: dur, name: 'IMAGE C', kind: 'image', file: 'img-c.jpg', weight: 1 },
          { id: 'c-d', seconds: Math.max(2, Math.round(dur / 2)), name: 'IMAGE D', kind: 'image', file: 'img-d.jpg', weight: 1 }] },
        { id: 'slot-3', position: 3, label: 'Slot 3', rotation: 'equal', creatives: [
          { id: 'c-e', seconds: dur, name: 'IMAGE E', kind: 'image', file: 'img-e.jpg', weight: 1 }] }
      ]
    };
  }

  function mediaUrl(path) {
    if (!path) return '';
    if (DEMO) return absUrl('demo/' + path);
    var parts = path.split('/');
    for (var i = 0; i < parts.length; i++) parts[i] = encodeURIComponent(parts[i]);
    return CFG.supabaseUrl.replace(/\/+$/, '') + '/storage/v1/object/public/media/' + parts.join('/');
  }

  function setSchedule(s, json) {
    sched = s; schedJson = json; schedVer++;
    minCycKey = ''; cycMemo = {}; cycMemoN = 0;
    // add absolute URLs once
    for (var i = 0; i < s.slots.length; i++) {
      var cs = s.slots[i].creatives || [];
      for (var j = 0; j < cs.length; j++) {
        cs[j].url = mediaUrl(cs[j].file);
        cs[j].posterUrl = cs[j].poster ? mediaUrl(cs[j].poster) : '';
      }
    }
    stage.className = 'fit-' + ((s.group && s.group.fit) || 'contain');
  }

  if (DEMO) {
    setSchedule(demoSchedule(), 'demo');
  } else {
    var saved = lsGet('schedule');
    if (saved) {
      try { setSchedule(JSON.parse(saved), saved); log('schedule from memory (' + (schedOkAt ? hhmmss(schedOkAt) : '?') + ')'); }
      catch (e) { log('saved schedule unreadable', true); }
    }
  }

  function rpc(fn, body, cb) {
    var x = new XMLHttpRequest(), sentAt = new Date().getTime(), done = false;
    function finish(err, data) { if (done) return; done = true; cb(err, data, sentAt, new Date().getTime()); }
    try {
      x.open('POST', CFG.supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, true);
      x.setRequestHeader('apikey', CFG.anonKey);
      x.setRequestHeader('Authorization', 'Bearer ' + CFG.anonKey);
      x.setRequestHeader('Content-Type', 'application/json');
      x.timeout = 20000;
    } catch (e) { finish('open failed'); return; }
    x.onload = function () {
      if (x.status === 200) {
        try { finish(null, JSON.parse(x.responseText)); } catch (e) { finish('bad json'); }
      } else finish('http ' + x.status);
    };
    x.onerror = function () { finish('network error'); };
    x.ontimeout = function () { finish('timeout'); };
    x.send(JSON.stringify(body));
  }

  function fetchSchedule() {
    if (DEMO) return;
    // Send the version we have only if we really have that schedule; then an unchanged schedule
    // comes back as a few bytes (the clock is still corrected from server_time).
    var body = { p_key: KEY };
    if (sched && schedVersion) body.p_version = schedVersion;
    rpc('player_schedule', body, function (err, data, sentAt, gotAt) {
      if (err) { schedError = err; return; }
      learnClock(data.server_time, sentAt, gotAt);
      if (data.error) { schedError = data.error; log('server: ' + data.error, true); return; }
      schedError = '';
      schedOkAt = new Date().getTime();
      lsSet('sched_at', String(schedOkAt));
      if (data.unchanged) { syncMedia(true); return; }
      var ver = data.version || '';
      delete data.server_time; delete data.version;
      var json = JSON.stringify(data), kept = true;
      if (json !== schedJson) {
        kept = lsSet('schedule', json);
        setSchedule(data, json);
        log('new schedule: ' + data.slots.length + ' slots');
      }
      // The saved version must always match the saved schedule: if the schedule could not be
      // saved, forget the version, so the next page load asks for the full schedule again.
      schedVersion = ver;
      lsSet('sched_version', kept ? ver : '');
      syncMedia(true);
    });
  }

  // ---------------------------------------------------------------- media cache
  var hasCache = !!(window.caches && window.fetch && (window.URL || window.webkitURL));
  var URLAPI = window.URL || window.webkitURL;
  var ready = {};      // absolute url -> true when the whole file is in the cache
  var badUntil = {};   // url -> time until which we don't try it (failed to play)
  var queue = [], queued = {}, downloading = false, failedAt = {};
  var blobUrls = {};   // url -> object URL in memory

  function wantedUrls() {
    var list = [], seen = {}, day = dayStr(now());
    if (!sched) return list;
    // first the creatives coming up next, so a fresh screen starts showing content soon
    var p = planAt(now());
    if (p && !p.empty) {
      var q = p;
      for (var k = 0; k < p.n * 6 && q && q.creative; k++) {
        add(q.creative.posterUrl); add(q.creative.url);
        q = planAt(q.end);
      }
    }
    for (var i = 0; i < sched.slots.length; i++) {
      var cs = sched.slots[i].creatives || [];
      for (var j = 0; j < cs.length; j++) {
        if (cs[j].end && cs[j].end < day) continue;
        add(cs[j].posterUrl); add(cs[j].url);
      }
    }
    function add(u) { if (u && !seen[u]) { seen[u] = true; list.push(u); } }
    return list;
  }

  function syncMedia(fromServer) {
    var urls = wantedUrls();
    if (!hasCache) { for (var i = 0; i < urls.length; i++) ready[urls[i]] = true; return; }
    caches.open(MEDIA_CACHE).then(function (c) {
      return c.keys().then(function (reqs) {
        var have = {}, wanted = {}, i;
        for (i = 0; i < reqs.length; i++) have[reqs[i].url] = true;
        for (i = 0; i < urls.length; i++) {
          wanted[urls[i]] = true;
          if (have[urls[i]]) ready[urls[i]] = true;
          else enqueue(urls[i]);
        }
        // remove files no schedule needs any more (only when the schedule is fresh from the server)
        if (fromServer || DEMO) {
          for (i = 0; i < reqs.length; i++) {
            if (!wanted[reqs[i].url]) { c['delete'](reqs[i]); delete ready[reqs[i].url]; releaseBlob(reqs[i].url); }
          }
        }
      });
    })['catch'](function (e) { log('cache error: ' + (e && e.message), true); });
  }

  function enqueue(u) {
    if (queued[u] || ready[u]) return;
    if (failedAt[u] && new Date().getTime() - failedAt[u] < 60000) return;
    queued[u] = true; queue.push(u);
    if (!downloading) nextDownload();
  }

  function nextDownload() {
    if (!queue.length) { downloading = false; return; }
    downloading = true;
    var u = queue.shift(), t0 = new Date().getTime();
    fetch(u, { mode: 'cors', credentials: 'omit', cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return caches.open(MEDIA_CACHE).then(function (c) { return c.put(u, res); });
    }).then(function () {
      ready[u] = true; delete queued[u];
      log('downloaded ' + u.split('/').pop().slice(-24) + ' in ' + (new Date().getTime() - t0) + 'ms');
      nextDownload();
    })['catch'](function (e) {
      delete queued[u]; failedAt[u] = new Date().getTime();
      log('download failed ' + u.split('/').pop().slice(-24) + ': ' + (e && e.message), true);
      nextDownload();
    });
  }

  // Read a cached file into memory once and give back an object URL. Playing video from
  // memory was the only way the slow LCB2K played smoothly offline (pilot v10/v11).
  var blobPending = {};
  function getBlobUrl(u, cb) {
    if (!u) { cb(null); return; }
    if (blobUrls[u]) { cb(blobUrls[u]); return; }
    if (!hasCache) { cb(u); return; }
    if (blobPending[u]) { blobPending[u].push(cb); return; }
    blobPending[u] = [cb];
    var t0 = new Date().getTime();
    function done(o) { var l = blobPending[u] || []; delete blobPending[u]; for (var i = 0; i < l.length; i++) l[i](o); }
    caches.open(MEDIA_CACHE).then(function (c) { return c.match(u); }).then(function (r) {
      if (!r) { ready[u] = false; enqueue(u); done(null); return; }
      // arrayBuffer + new Blob copies the bytes into memory. r.blob() alone can hand back a
      // blob that still reads from the cache on disk while playing, which starves the video.
      var type = r.headers.get('Content-Type') || '';
      return r.arrayBuffer().then(function (buf) {
        var b = new Blob([buf], type ? { type: type } : {});
        var o = URLAPI.createObjectURL(b);
        blobUrls[u] = o;
        var ms = new Date().getTime() - t0;
        if (ms > 800) log('read ' + Math.round(b.size / 1024) + 'KB from cache in ' + ms + 'ms');
        done(o);
      });
    })['catch'](function (e) { log('read failed: ' + (e && e.message), true); done(null); });
  }
  function releaseBlob(u) {
    if (blobUrls[u] && blobUrls[u] !== u) { try { URLAPI.revokeObjectURL(blobUrls[u]); } catch (e) {} }
    delete blobUrls[u];
  }

  function isReady(c) {
    if (!c || !c.url || !ready[c.url]) return false;
    if (badUntil[c.url] && badUntil[c.url] > new Date().getTime()) return false;
    return true;
  }

  // ---------------------------------------------------------------- rotation plan
  // Every appearance lasts as long as the creative chosen for it (image: 10s by default,
  // video: its own length, both editable in the admin). So loops have different lengths.
  // The pattern of choices repeats after P loops (P = least common multiple of the slots'
  // rotation lengths); one such cycle lasts D ms. Position at time t = t mod D, counted
  // from a fixed point in time, so every screen with the same schedule computes the same
  // thing, even right after a page reload.
  var MAX_CYCLE_LOOPS = 2000;
  var minCycKey = '', minCyc = null, cycMemo = {}, cycMemoN = 0;
  function gcd(a, b) { while (b) { var t = b; b = a % b; a = t; } return a; }
  function secsMs(c) { return Math.max(1000, Math.round((parseFloat(c.seconds) || 10) * 1000)); }
  function choiceIdx(a, loop) {
    if (a.list.length === 1) return 0;
    if (a.seq) return a.seq[loop % a.seq.length];
    return loop % a.list.length;
  }
  function loopMs(act, loop) {
    var sum = 0;
    for (var i = 0; i < act.length; i++) sum += secsMs(act[i].list[choiceIdx(act[i], loop)]);
    return sum;
  }
  // The cycle of the creatives that are on at this minute. It changes when one starts or ends
  // (a date, or a time of day); every screen of the playlist changes at the same minute.
  function cycleFor(ms) {
    var at = minStr(ms), mkey = schedVer + '|' + at;
    if (mkey === minCycKey) return minCyc;
    var act = [], ids = [], only = exclusiveOn(at), i, j;
    for (i = 0; i < sched.slots.length; i++) {
      var s = sched.slots[i], list = [], cs = s.creatives || [];
      for (j = 0; j < cs.length; j++) if (isOn(cs[j], at) && (cs[j].exclusive || !only)) list.push(cs[j]);
      if (!list.length) continue;
      act.push({ slot: s, list: list, seq: s.rotation === 'weighted' ? weightedSeq(list) : null });
      for (j = 0; j < list.length; j++) ids.push(list[j].id);
      ids.push('|');
    }
    var key = schedVer + '|' + ids.join(',');
    var cyc = cycMemo[key];
    if (!cyc) {
      if (++cycMemoN > 8) { cycMemo = {}; cycMemoN = 1; } // keep a few: planAt also looks ahead
      cyc = cycMemo[key] = buildCycle(act);
    }
    minCycKey = mkey; minCyc = cyc;
    return cyc;
  }
  function buildCycle(act) {
    var i, j, cyc = { act: act, P: 1, D: 0, starts: [0] };
    if (act.length) {
      for (i = 0; i < act.length; i++) {
        var L = act[i].seq ? act[i].seq.length : act[i].list.length;
        cyc.P = Math.min(MAX_CYCLE_LOOPS, cyc.P / gcd(cyc.P, L) * L);
      }
      for (j = 0; j < cyc.P; j++) { cyc.D += loopMs(act, j); cyc.starts.push(cyc.D); }
    }
    return cyc;
  }

  // While creatives marked "exclusive" (בלעדי) are on, in any slot, only they play on the screen.
  // When their dates are over everything goes back to the usual rotation.
  function exclusiveOn(at) {
    for (var i = 0; i < sched.slots.length; i++) {
      var cs = sched.slots[i].creatives || [];
      for (var j = 0; j < cs.length; j++) if (cs[j].exclusive && isOn(cs[j], at)) return true;
    }
    return false;
  }

  // Smooth weighted round robin: weights 2:1 give A,B,A,A,B,A... spread out, not in blocks.
  function weightedSeq(list) {
    var w = [], cur = [], total = 0, seq = [], i, k;
    for (i = 0; i < list.length; i++) { w[i] = Math.max(1, Math.min(100, list[i].weight || 1)); cur[i] = 0; total += w[i]; }
    for (k = 0; k < total; k++) {
      var best = 0;
      for (i = 0; i < list.length; i++) { cur[i] += w[i]; if (cur[i] > cur[best]) best = i; }
      cur[best] -= total;
      seq.push(best);
    }
    return seq;
  }

  // What should be on screen at time ms (server clock).
  function planAt(ms) {
    if (!sched || !sched.group) return null;
    var cyc = cycleFor(ms);
    if (!cyc.act.length) return { empty: true };
    var g = Math.floor(ms / cyc.D), r = ms - g * cyc.D;
    // which loop of the cycle (binary search in the loop start times)
    var lo = 0, hi = cyc.P - 1;
    while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (cyc.starts[mid] <= r) lo = mid; else hi = mid - 1; }
    var k = lo, t = g * cyc.D + cyc.starts[k], act = cyc.act;
    for (var pos = 0; pos < act.length; pos++) {
      var idx = choiceIdx(act[pos], k), c = act[pos].list[idx], d = secsMs(c);
      if (ms < t + d || pos === act.length - 1) {
        return { key: t, start: t, end: t + d, n: act.length, pos: pos, loop: g * cyc.P + k,
          loopMs: cyc.starts[k + 1] - cyc.starts[k], slot: act[pos].slot, list: act[pos].list, idx: idx, creative: c };
      }
      t += d;
    }
    return null;
  }

  // The planned creative, or the next one in the same slot that is downloaded.
  function readyChoice(p) {
    if (!p || p.empty) return null;
    for (var k = 0; k < p.list.length; k++) {
      var c = p.list[(p.idx + k) % p.list.length];
      if (isReady(c)) return c;
    }
    return null;
  }

  // ---------------------------------------------------------------- display
  var curKey = null, curItem = null, waitingChoice = false;
  var frontImg = imgs[0].className.indexOf('on') >= 0 ? 0 : -1; // index of the visible <img> (index.html may already show the last picture)
  var vidShown = false, pendingVid = false, pendingSince = 0, playToken = 0;
  var firstPicMs = window.__bootPic ? window.__bootPicMs : 0;
  var stuckTotal = 0, consecStuck = 0, kicked = false, lastVT = -1, frozenTicks = 0;

  // Crossfade: the new layer fades in on top (FADE_MS, CSS in index.html) while the old one stays
  // fully on under it, and only then is the old one turned off. So there is never black between
  // two items, just the new one coming in.
  var FADE_MS = 500, fadeTimer = null, shownEl = null;
  function setVisible(imgIdx, showVid) {
    window.__playerTookOver = true;
    var inc = imgIdx >= 0 ? imgs[imgIdx] : (showVid ? vid : null);
    var els = [imgs[0], imgs[1], vid];
    for (var i = 0; i < els.length; i++) {
      if (els[i] === inc) { els[i].style.zIndex = '2'; els[i].className = 'layer on'; }
      else els[i].style.zIndex = '1';
    }
    shownEl = inc;
    if (fadeTimer) clearTimeout(fadeTimer);
    fadeTimer = setTimeout(function () {
      fadeTimer = null;
      var all = [imgs[0], imgs[1], vid];
      for (var j = 0; j < all.length; j++) if (all[j] !== shownEl) all[j].className = 'layer';
    }, inc ? FADE_MS + 50 : 0);
    frontImg = imgIdx; vidShown = showVid;
  }

  // Put an image (creative or video poster) in the hidden <img>, then show it when decoded.
  function showImage(objUrl, token, onShown, onFail) {
    if (frontImg < 0 && imgs[0].className.indexOf('on') >= 0) frontImg = 0; // boot picture is up
    var back = imgs[frontImg === 0 ? 1 : 0], backIdx = frontImg === 0 ? 1 : 0, fired = false;
    function go() {
      if (fired || token !== playToken) return;
      fired = true;
      setVisible(backIdx, false);
      if (onShown) onShown();
    }
    back.onload = go;
    back.onerror = function () {
      if (fired || token !== playToken) return;
      fired = true; log('image failed to show', true);
      if (onFail) onFail();
    };
    if (back.getAttribute('src') === objUrl && back.complete && back.naturalWidth) go();
    else back.src = objUrl;
  }

  function stopVideo() {
    closeVStat();
    pendingVid = false;
    try { vid.pause(); } catch (e) {}
    if (vid.getAttribute('src')) {
      vid.removeAttribute('src');
      try { vid.load(); } catch (e) {}
    }
  }

  function startSlot(p) {
    var c = readyChoice(p);
    if (!c) {
      waitingChoice = true;
      return;
    }
    waitingChoice = false;
    var token = ++playToken;
    var item = { key: p.key, slot: p.slot.id, slotLabel: p.slot.label, creative: c.id, name: c.name, kind: c.kind, url: c.url, start: p.start, end: p.end };
    closeVStat();
    wantSrc = null; // events of the video that is ending must not reveal the next one
    var prev = curItem;
    curItem = item;
    kicked = false; lastVT = -1; frozenTicks = 0;

    if (c.kind === 'image') {
      getBlobUrl(c.url, function (o) {
        if (token !== playToken) return;
        if (!o) { log('image not in cache: ' + c.name, true); waitingChoice = true; return; }
        showImage(o, token, function () {
          lsSet('lastpic', c.url);
          if (prev && prev.kind === 'video') setTimeout(function () { if (curItem === item) stopVideo(); }, FADE_MS + 50);
        });
      });
    } else {
      // keep the previous picture (or the video's first frame) until the video really plays
      // The first frame goes up first; only then the video element gets the new file, because
      // changing its file blanks it (no black flash between two videos in a row).
      pendingVid = true; pendingSince = new Date().getTime();
      var loadIt = function () {
        getBlobUrl(c.url, function (o) {
          if (token !== playToken) return;
          if (!o) { log('video not in cache: ' + c.name, true); pendingVid = false; waitingChoice = true; return; }
          loadVideo(o, item);
        });
      };
      if (c.posterUrl && ready[c.posterUrl]) {
        getBlobUrl(c.posterUrl, function (po) {
          if (token !== playToken) return;
          if (po) showImage(po, token, function () { lsSet('lastpic', c.posterUrl); loadIt(); }, loadIt);
          else loadIt();
        });
      } else loadIt();
    }
  }

  function loadVideo(objUrl, item) {
    var offset = (now() - item.start) / 1000; // join the slot where the clock says it is
    var token = playToken;
    function seekAndPlay() {
      if (token !== playToken) return;
      vid.removeEventListener('loadedmetadata', seekAndPlay, false);
      var off = (now() - item.start) / 1000;
      if (off > 0.4 && vid.duration && off < vid.duration - 0.5) { try { vid.currentTime = off; } catch (e) {} }
      var pr = vid.play();
      if (pr && pr['catch']) pr['catch'](function (e) { if (token === playToken) log('play() rejected: ' + (e && e.name), true); });
    }
    vid.muted = true;
    wantSrc = objUrl;
    if (vid.getAttribute('src') === objUrl && vid.readyState >= 1) {
      try { vid.currentTime = offset > 0.4 ? offset : 0; } catch (e) {}
      seekAndPlay();
    } else if (vid.getAttribute('src')) {
      // Another file is in the element (usually the video that just ended). Release its decoder
      // first and give the device a moment before the new file asks for one; meanwhile the new
      // video's first frame (poster) stays on screen.
      setTimeout(function () {
        if (token !== playToken) return;
        releaseVideo();
        setTimeout(function () {
          if (token !== playToken) return;
          start();
        }, SWITCH_GAP_MS);
      }, FADE_MS + 50);
    } else start();
    function start() {
      pendingSince = new Date().getTime(); // the stuck-video watchdog counts from the real load
      vid.addEventListener('loadedmetadata', seekAndPlay, false);
      vid.src = objUrl;
      try { vid.load(); } catch (e) {}
    }
  }

  // The video waiting to go on screen. THE "second video frozen" bug (p1.3-p1.8): while the next
  // video's poster was loading, the previous video was still playing and its timeupdate/playing
  // events passed the checks below, so the NEW video was marked as on screen; then the poster
  // went up on top and the real new video played hidden under it until the slot ended (frames
  // decoded, picture = poster = "frozen first frame"). Only events of the expected file count.
  var wantSrc = null;
  function revealVideo() {
    if (!pendingVid || !curItem || curItem.kind !== 'video') return;
    if (!wantSrc || vid.getAttribute('src') !== wantSrc) return;
    if (vid.currentTime > 0.05 && !vid.paused && !vid.seeking && vid.readyState >= 2) {
      pendingVid = false; consecStuck = 0;
      setVisible(-1, true);
      openVStat();
      var ms = new Date().getTime() - pendingSince;
      if (ms > 1500) log('video on screen after ' + ms + 'ms');
    }
  }
  function onVideoError() {
    if (!vid.getAttribute('src') || !curItem || curItem.kind !== 'video') return;
    var code = vid.error ? vid.error.code : '?';
    log('VIDEO ERROR ' + code + ' in ' + curItem.name + ' (3=decode 4=unsupported)', true);
    if (code === 3 || code === 4) {
      // skip this file for 10 minutes and show something else from the slot
      badUntil[curItem.url] = new Date().getTime() + 600000;
      releaseBlob(curItem.url);
      curKey = null;
    }
  }
  // p1.10: the p1.6 opacity 0.999 is gone. The frozen second video was the reveal bug (p1.9, see
  // wantSrc), and keeping the video off Android's hardware overlay cut decoding from ~23 to ~18
  // frames per second on the LCB2K (1080p).
  function bindVideo(v) {
    v.addEventListener('timeupdate', revealVideo, false);
    v.addEventListener('playing', revealVideo, false);
    v.addEventListener('error', onVideoError, false);
  }
  bindVideo(vid);

  // Two videos in a row on the LCB2K (Android WebView): the second one - whichever file - decodes
  // (~23 frames per second) but the picture stays on its first frame. What fails: changing the file
  // at once (p1.3), a new <video> element (p1.4), a new element after 0.6s (p1.5), opacity under 1
  // (p1.6). What always works: a video after images, i.e. the SAME element, released, idle for
  // seconds. So p1.8 copies that: same element, release, wait SWITCH_GAP_MS, load the new file.
  // p1.9: the real cause was elsewhere (see wantSrc); the wait is kept short, only to let go of
  // the old decoder.
  var SWITCH_GAP_MS = 300;
  // Per-video frame counts (decoded / dropped while on screen), last 6, sent in the status as
  // "videos": tells from the data whether a video played or sat on one frame.
  var vstats = [], vcur = null;
  function openVStat() {
    var fc = frameCounts();
    vcur = fc ? { n: curItem ? curItem.name : '?', t: new Date().getTime(), d: fc[0], x: fc[1] } : null;
  }
  function closeVStat() {
    if (!vcur) return;
    var fc = frameCounts();
    if (fc) {
      vstats.push({ n: vcur.n, s: Math.round((new Date().getTime() - vcur.t) / 100) / 10, dec: fc[0] - vcur.d, drop: fc[1] - vcur.x, at: new Date().toISOString() });
      if (vstats.length > 6) vstats.shift();
    }
    vcur = null;
  }
  function releaseVideo() {
    closeVStat();
    try { vid.pause(); } catch (e) {}
    vid.removeAttribute('src');
    try { vid.load(); } catch (e) {}
    vid.className = 'layer'; vid.style.zIndex = '1'; vidShown = false;
  }

  // Video can't start (decoder busy, stuck load): reload it; if it happens on two video
  // slots in a row, reload the page (at most once per 5 minutes). Pilot v6 recipe.
  function watchdog() {
    if (!curItem || curItem.kind !== 'video') return;
    if (pendingVid) {
      var waited = new Date().getTime() - pendingSince;
      if (waited < 4000 || kicked) return;
      kicked = true; stuckTotal++; consecStuck++;
      log('video stuck ' + waited + 'ms ready=' + vid.readyState + ', retry', true);
      var last = parseInt(lsGet('selfreload'), 10) || 0;
      if (consecStuck >= 2 && new Date().getTime() - last > 300000) {
        lsSet('selfreload', String(new Date().getTime()));
        log('reloading page to recover', true);
        setTimeout(function () { location.reload(); }, 200);
        return;
      }
      var src = vid.getAttribute('src');
      if (src) { try { vid.src = src; vid.load(); } catch (e) {} loadVideo(src, curItem); }
      return;
    }
    // frozen while on screen (not at the natural end of the clip)
    if (vidShown && !vid.paused && !vid.ended) {
      if (lastVT >= 0 && vid.currentTime === lastVT) {
        frozenTicks++;
        if (frozenTicks === 15) { log('video frozen at ' + vid.currentTime.toFixed(1) + 's', true); var pr = vid.play(); if (pr && pr['catch']) pr['catch'](function () {}); }
      } else frozenTicks = 0;
      lastVT = vid.currentTime;
    }
  }

  // Read the next creative into memory before its slot starts, so the switch is instant.
  var preparedKey = null;
  function prepareNext(p) {
    if (preparedKey === p.end) return;
    if (now() - p.start < 500) return; // let the current one start first
    preparedKey = p.end;
    var np = planAt(p.end), c = readyChoice(np);
    var keep = {};
    if (curItem) keep[curItem.url] = true;
    if (c) {
      keep[c.url] = true;
      if (c.posterUrl) getBlobUrl(c.posterUrl, function () {});
      getBlobUrl(c.url, function () {});
    }
    // free memory: drop videos that are neither on screen nor next
    for (var u in blobUrls) {
      if (blobUrls.hasOwnProperty(u) && !keep[u] && /\.(mp4|webm|mov)(\?|$)/i.test(u)) releaseBlob(u);
    }
  }

  function showMessage(t) {
    if (msgEl.innerHTML !== t) msgEl.innerHTML = t;
    msgEl.style.display = t ? 'block' : 'none';
  }

  function tick() {
    var p = planAt(now());
    if (!p) {
      if (!DEMO && (!KEY || !CFG.supabaseUrl)) showMessage('Player not configured (missing ?s= key or server address)');
      else showMessage(schedError ? 'Waiting for schedule: ' + schedError : 'Waiting for schedule...');
    } else if (p.empty) {
      showMessage(DEBUG ? 'No active content' : '');
      if (curItem) { stopVideo(); setVisible(-1, false); curItem = null; curKey = null; }
    } else {
      showMessage('');
      if (p.key !== curKey) { curKey = p.key; startSlot(p); }
      else if (waitingChoice) startSlot(p);
      prepareNext(p);
    }
    revealVideo();
    watchdog();
    measureFps();
    if (!firstPicMs && window.__bootPic) firstPicMs = window.__bootPicMs;
    if (!firstPicMs && (frontImg >= 0 || vidShown)) firstPicMs = new Date().getTime() - (window.__navStart || bootT);
    if (DEBUG) render(p);
  }

  // ---------------------------------------------------------------- heartbeat
  // Before p1.12 the player kept a log of every play (proof of play); clear what is left of it.
  try { localStorage.removeItem(LS + 'plays'); localStorage.removeItem(LS + 'plays_lost'); } catch (e) {}

  var mcMemo = null, mcAt = 0;
  function mediaCounts() {
    var t = new Date().getTime();
    if (mcMemo && t - mcAt < 5000) return mcMemo;
    var urls = wantedUrls(), r = 0;
    for (var i = 0; i < urls.length; i++) if (ready[urls[i]]) r++;
    mcAt = t; mcMemo = { ready: r, total: urls.length };
    return mcMemo;
  }

  // Smoothness meter: frames decoded / dropped per second while a video is on screen.
  var fps = { now: null, worst: null, dropped: 0, lastDec: -1, lastDrop: 0, lastT: 0, w: 0, h: 0 };
  function frameCounts() {
    if (vid.getVideoPlaybackQuality) { var q = vid.getVideoPlaybackQuality(); return [q.totalVideoFrames, q.droppedVideoFrames]; }
    if (typeof vid.webkitDecodedFrameCount === 'number') return [vid.webkitDecodedFrameCount, vid.webkitDroppedFrameCount || 0];
    return null;
  }
  function measureFps() {
    var t = new Date().getTime(), fc = frameCounts();
    if (!fc || !vidShown || vid.paused || vid.ended) { fps.lastDec = -1; return; }
    if (fps.lastDec >= 0 && fc[0] >= fps.lastDec && t - fps.lastT >= 1900) {
      var f = (fc[0] - fps.lastDec) / ((t - fps.lastT) / 1000), d = Math.max(0, fc[1] - fps.lastDrop);
      if (f < 200) {
        fps.now = Math.round(f); fps.dropped += d;
        if (fps.worst === null || f < fps.worst) fps.worst = Math.round(f);
        fps.w = vid.videoWidth; fps.h = vid.videoHeight;
      }
    }
    if (fps.lastDec < 0 || t - fps.lastT >= 1900) { fps.lastDec = fc[0]; fps.lastDrop = fc[1]; fps.lastT = t; }
  }

  // What the device says about itself, read once at boot: is there a real GPU (or a software
  // one like SwiftShader), and does Chrome decode H.264 in hardware ("p" = powerEfficient)?
  // On the LCB2K 1080p decodes at a fixed ~20 frames per second whatever the file, which looks
  // like software decoding; this tells which.
  var devInfo = null;
  function readDevice() {
    var d = { platform: navigator.platform, cores: navigator.hardwareConcurrency || null, mem: navigator.deviceMemory || null,
      screen: screen.width + 'x' + screen.height, dpr: window.devicePixelRatio || 1, gpu: null, dec: {} };
    try {
      var cv = document.createElement('canvas'), gl = cv.getContext('webgl') || cv.getContext('experimental-webgl');
      if (gl) {
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        d.gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        var lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
      } else d.gpu = 'no webgl';
    } catch (e) { d.gpu = 'error'; }
    devInfo = d;
    var mc = navigator.mediaCapabilities;
    if (!mc || !mc.decodingInfo) { d.dec = 'no mediaCapabilities'; return; }
    var tests = [
      ['h264_1080_base', 'video/mp4; codecs="avc1.42E028"', 1920, 1080, 3000000],
      ['h264_1080_main', 'video/mp4; codecs="avc1.4D4028"', 1920, 1080, 3000000],
      ['h264_1080_high', 'video/mp4; codecs="avc1.640028"', 1920, 1080, 3000000],
      ['h264_720_base', 'video/mp4; codecs="avc1.42E01F"', 1280, 720, 2000000],
      ['vp9_1080', 'video/webm; codecs="vp9"', 1920, 1080, 3000000]
    ];
    function one(t) {
      try {
        mc.decodingInfo({ type: 'file', video: { contentType: t[1], width: t[2], height: t[3], bitrate: t[4], framerate: 25 } })
          .then(function (r) { d.dec[t[0]] = (r.supported ? 's' : '-') + (r.smooth ? 'm' : '-') + (r.powerEfficient ? 'p' : '-'); },
                function (e) { d.dec[t[0]] = 'err'; });
      } catch (e) { d.dec[t[0]] = 'err'; }
    }
    for (var i = 0; i < tests.length; i++) one(tests[i]);
  }
  try { readDevice(); } catch (e) {}

  function statusObj() {
    var mc = mediaCounts();
    return {
      v: VERSION,
      device: devInfo,
      showing: curItem ? { slot: curItem.slotLabel, creative: curItem.name, kind: curItem.kind } : null,
      media: mc,
      schedule_at: schedOkAt ? new Date(schedOkAt).toISOString() : null,
      clock_offset_ms: Math.round(clockOffset),
      uptime_s: Math.round((new Date().getTime() - bootT) / 1000),
      page_loads: loads,
      errors: errCount,
      recent_errors: recentErrors,
      stuck_videos: stuckTotal,
      video_fps: fps.now, video_fps_worst: fps.worst, video_dropped: fps.dropped,
      video_size: fps.w ? fps.w + 'x' + fps.h : null,
      videos: vstats,
      boot_ms: firstPicMs,
      window: window.innerWidth + 'x' + window.innerHeight,
      ua: navigator.userAgent
    };
  }

  var hbBusy = false;
  function heartbeat() {
    if (DEMO || hbBusy || !KEY || !CFG.supabaseUrl) return;
    hbBusy = true;
    rpc('player_heartbeat', { p_key: KEY, p_status: statusObj() }, function (err, data, sentAt, gotAt) {
      hbBusy = false;
      if (err || !data || data.error) return;
      learnClock(data.server_time, sentAt, gotAt);
    });
  }

  // ---------------------------------------------------------------- debug overlay
  var renderN = 0;
  function render(p) {
    if (++renderN % 4) return;
    dbg.style.display = 'block';
    var mc = mediaCounts(), up = Math.round((new Date().getTime() - bootT) / 1000);
    var html = 'PLAYER ' + VERSION + (DEMO ? ' DEMO' : '') + '  ' + (sched && sched.screen ? sched.screen.name : '-') +
      ' / ' + (sched && sched.group ? sched.group.name : '-') + '\n' +
      'clock ' + hhmmss(now()) + ' (offset ' + Math.round(clockOffset) + 'ms)  net ' + (navigator.onLine ? 'online' : 'OFFLINE') +
      '  schedule ' + (schedOkAt ? hhmmss(schedOkAt) : '-') + (schedError ? ' ERR ' + schedError : '') + '\n';
    if (p && !p.empty) {
      html += 'slot ' + (p.pos + 1) + '/' + p.n + ' "' + (p.slot.label || '') + '"  loop #' + p.loop +
        '  ' + Math.ceil((p.end - now()) / 1000) + 's left\n' +
        'planned: ' + p.creative.name + '  showing: ' + (curItem ? curItem.name : '-') + (pendingVid ? ' (video loading)' : '') +
        (waitingChoice ? ' (waiting for download)' : '') + '\n';
    } else html += (p && p.empty ? 'no active content\n' : 'no schedule\n');
    html += 'media ' + mc.ready + '/' + mc.total + ' downloaded' + (downloading ? ' (downloading, ' + queue.length + ' queued)' : '') + '\n' +
      'video ' + (fps.w ? fps.w + 'x' + fps.h + ' ' : '') + 'fps ' + (fps.now === null ? '-' : fps.now) + ' (worst ' + (fps.worst === null ? '-' : fps.worst) + ', dropped ' + fps.dropped + ')' +
      '  first picture ' + (firstPicMs ? firstPicMs + 'ms' : '-') + (window.__bootPic ? ' (boot pic)' : '') + '\n' +
      'video t=' + vid.currentTime.toFixed(1) + ' ready=' + vid.readyState + ' paused=' + vid.paused + ' stuck=' + stuckTotal +
      '  uptime ' + up + 's  loads ' + loads + '  errors ' + errCount + '\n' +
      'sw ' + swState + '  window ' + window.innerWidth + 'x' + window.innerHeight + '\n';
    for (var i = 0; i < logs.length; i++) {
      var l = logs[i].replace(/</g, '&lt;');
      html += (l.charAt(0) === '!' ? '<span class="e">' + l + '</span>' : l) + '\n';
    }
    dbg.innerHTML = html;
  }

  // ---------------------------------------------------------------- offline shell (service worker)
  var swState = 'none';
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    swState = navigator.serviceWorker.controller ? 'active' : 'registering';
    navigator.serviceWorker.register('sw.js').then(function () {
      if (swState !== 'active') swState = 'installed';
    })['catch'](function (e) { swState = 'error'; log('SW failed: ' + (e && e.message), true); });
    navigator.serviceWorker.addEventListener('controllerchange', function () { swState = 'active'; });
  } else swState = 'unsupported';
  window.addEventListener('online', function () { log('network online'); fetchSchedule(); }, false);
  window.addEventListener('offline', function () { log('network offline', true); }, false);

  // ---------------------------------------------------------------- start
  log('start ' + VERSION + ', page load #' + loads);
  if (sched) syncMedia(DEMO);
  fetchSchedule();
  tick();
  setInterval(tick, 250);
  setInterval(fetchSchedule, 60000);
  setInterval(function () { syncMedia(false); }, 30000); // retries failed downloads
  setTimeout(heartbeat, 10000);
  setInterval(heartbeat, 60000);

  // test hook (used by automated tests only)
  window.__player = { planAt: planAt, now: now, status: function () { return statusObj(); }, state: function () { return { cur: curItem, pendingVid: pendingVid, vidShown: vidShown, frontImg: frontImg, ready: ready }; } };
})();
