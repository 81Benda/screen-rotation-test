// Admin pages for the screen rotation system (Hebrew, right to left).
// Runs in a modern browser (PC or phone) and talks to Supabase directly.
// Words: a "group" in the database is a "רשימת ניגון" (playlist) on screen. Every playlist
// has one screen size, and all previews of it are drawn at that size.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { needsCompression, compressVideo, bitrate } from './compress.js';

const CFG = window.ROTATION_CONFIG || {};
const app = document.getElementById('app');
const nav = document.getElementById('nav');
let db = null;
let me = null; // {id, role: 'admin'|'sales', name, blocked}
// A user name without "@" signs in as <name>@users.screens.local (same rule in the admin-users function).
const LOGIN_DOMAIN = 'users.screens.local';
const loginEmail = (l) => { l = l.trim().toLowerCase(); return l.includes('@') ? l : l + '@' + LOGIN_DOMAIN; };

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? vals[i] : ''), '');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
// Small line icons for buttons (stroke styled in admin.css).
const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON_MARK = '<svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="11" y="12" width="18" height="13" rx="2.5" fill="currentColor"/></svg>';
const ICON = {
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>'),
  up: svg('<path d="m6 15 6-6 6 6"/>'),
  down: svg('<path d="m6 9 6 6 6-6"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  upload: svg('<path d="M12 15V4M7 9l5-5 5 5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>'),
};

function toast(msg, ms = 2600) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
function fail(error, what) {
  if (!error) return false;
  console.error(what, error);
  toast('שגיאה ' + (what ? '(' + what + ') ' : '') + (error.message || error));
  return true;
}
const TZ = 'Asia/Jerusalem';
const ilDate = (d) => (d ? d.split('-').reverse().join('.') : '');
const todayIL = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const dayIL = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(iso));
const fmtTime = (ms) => new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(ms));
const fmtDateTime = (iso) => (iso ? new Intl.DateTimeFormat('he-IL', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '');
const mediaUrl = (path) => (path ? db.storage.from('media').getPublicUrl(path).data.publicUrl : '');
const thumbOf = (m) => mediaUrl(m.kind === 'video' ? m.poster_path || '' : m.file_path);
const playerUrl = (key) => new URL('../player/?s=' + key, location.href).href;
const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + 'MB' : Math.round((b || 0) / 1024) + 'KB');
const dimsText = (w, hh) => '⁦' + (w || '?') + '×' + (hh || '?') + '⁩';
const dims = (w, hh) => `<bdi dir="ltr">${w || '?'}×${hh || '?'}</bdi>`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(16) + Math.random().toString(16).slice(2));
const baseName = (n) => n.replace(/\.[^.]+$/, '');
function fmtAgo(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return m + ' דק\'';
  const hrs = Math.round(m / 60);
  if (hrs < 48) return hrs + ' שעות';
  return Math.round(hrs / 24) + ' ימים';
}
const fmtSecs = (s) => (s < 90 ? Math.round(s) + ' שנ\'' : fmtAgo(s * 1000));

// ---- playlist size
const FITS = [['fill', 'מתיחה למידות המסך (ברירת מחדל)'], ['contain', 'שוליים, בלי עיוות'], ['cover', 'מילוי עם חיתוך']];
const FIT_SHORT = { fill: 'מתיחה', contain: 'שוליים', cover: 'מילוי עם חיתוך' };
const sizeOf = (g) => (g && g.width && g.height ? { width: g.width, height: g.height } : null);
const sizeChip = (g) => (sizeOf(g) ? h`<span class="chip size">${dims(g.width, g.height)}</span>` : '<span class="chip warn">בלי גודל מסך</span>');
const fitCss = (g) => (g && FIT_SHORT[g.fit] ? g.fit : 'fill');
const sameSize = (m, g) => !!sizeOf(g) && m.width === g.width && m.height === g.height;
// "הותאם מ-1920×1080 ל-2560×640" when a graphic is not the playlist's size.
const fitNote = (m, g) => (sizeOf(g) && m.width && m.height && !sameSize(m, g) ? 'הותאם מ-' + dimsText(m.width, m.height) + ' ל-' + dimsText(g.width, g.height) : '');
// How much stretching to the playlist's size distorts a graphic: 0.25 = one side 25% wider than it should be.
// Only a playlist that stretches (fit "fill", the default) distorts; margins and crop keep the shape.
const MAX_DISTORTION = 0.1;
function distortion(m, g) {
  if (!sizeOf(g) || !m.width || !m.height || fitCss(g) !== 'fill') return 0;
  const a = m.width / m.height, b = g.width / g.height;
  return Math.max(a, b) / Math.min(a, b) - 1;
}
const distorted = (m, g) => distortion(m, g) > MAX_DISTORTION;
const pct = (x) => Math.round(x * 100) + '%';
// "עיוות 125%: מומלץ להעלות גרפיקה בגודל 2560×640" when stretching distorts more than 10%.
const distortNote = (m, g) => (distorted(m, g) ? 'עיוות ' + pct(distortion(m, g)) + ': מומלץ להעלות גרפיקה בגודל ' + dimsText(g.width, g.height) : '');
// A box with the playlist's shape that fits in maxW x maxH (a wide strip, a tall column...).
function frameStyle(g, maxW, maxH) {
  const s = sizeOf(g) || { width: 16, height: 9 };
  const ar = s.width / s.height;
  let w = maxW, hh = maxW / ar;
  if (hh > maxH) { hh = maxH; w = maxH * ar; }
  return `width:${Math.max(8, Math.round(w))}px;height:${Math.max(8, Math.round(hh))}px`;
}
// A graphic drawn the way the screens of this playlist will show it.
const frame = (g, src, maxW, maxH, extra = '') => h`<span class="frame" style="${frameStyle(g, maxW, maxH)}">${src ? h`<img loading="lazy" src="${esc(src)}" alt="" style="object-fit:${fitCss(g)}">` : ''}${extra}</span>`;
const maxSize = (groups) => {
  const s = groups.map(sizeOf).filter(Boolean);
  return s.length ? { width: Math.max(...s.map((x) => x.width)), height: Math.max(...s.map((x) => x.height)) } : null;
};

function screenState(s) {
  if (!s.last_seen) return { cls: '', text: 'לא התחבר עדיין', off: null };
  const ago = Date.now() - new Date(s.last_seen).getTime();
  if (ago < 180000) return { cls: 'ok', text: 'מחובר', off: null };
  if (ago < 900000) return { cls: 'warn', text: 'לא דיווח ' + Math.round(ago / 60000) + ' דקות', off: ago };
  return { cls: 'bad', text: 'ללא תקשורת', off: ago };
}

async function confirmBox(text) { return window.confirm(text); }

// Screens that will not hear about a removal until they are back online: a screen with no
// connection keeps playing its local copy of the schedule.
const offlineScreens = (screens) => screens.filter((s) => s.last_seen && screenState(s).cls === 'bad');
const offlineText = (s) => s.name + ' (ללא תקשורת מאז ' + fmtDateTime(s.last_seen) + ')';
const OFFLINE_WARN = 'במסכים האלה הגרפיקה תמשיך לרוץ עד שיחזרו לרשת';

// A small form dialog. fields: [{name,label,type,value,options,min,max,required}]
function formDialog(title, fields, okText = 'שמירה', intro = '') {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = h`<form method="dialog"><h2 style="margin:0">${esc(title)}</h2>${intro ? h`<div class="small muted">${intro}</div>` : ''}
      ${fields.map((f) => f.type === 'select'
        ? h`<label class="f">${esc(f.label)}<select name="${f.name}">${f.options.map(([v, l]) => h`<option value="${esc(v)}" ${String(v) === String(f.value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
        : h`<label class="f">${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.min != null ? 'min="' + f.min + '"' : ''} ${f.max != null ? 'max="' + f.max + '"' : ''} ${f.required ? 'required' : ''} ${f.placeholder ? 'placeholder="' + esc(f.placeholder) + '"' : ''}></label>`).join('')}
      <div class="row"><button class="primary" value="ok">${esc(okText)}</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
    document.body.appendChild(d);
    d.addEventListener('close', () => {
      const out = d.returnValue === 'ok' ? Object.fromEntries(new FormData(d.querySelector('form'))) : null;
      d.remove(); resolve(out);
    });
    d.showModal();
  });
}

// A dialog with its own content. mount(dialog, done) wires it; done(value) closes it.
function openDialog(inner, mount, cls = '') {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    if (cls) d.className = cls;
    d.innerHTML = inner;
    document.body.appendChild(d);
    let result = null;
    const done = (v) => { result = v; d.close(); };
    d.addEventListener('close', () => { d.remove(); resolve(result); });
    mount(d, done);
    d.showModal();
  });
}

// ------------------------------------------------------------------ rotation preview
// Same rules as player/player.js (planAt), without the download checks.
function weightedSeq(list) {
  const w = list.map((c) => Math.max(1, Math.min(100, c.weight || 1)));
  const total = w.reduce((a, b) => a + b, 0), cur = w.map(() => 0), seq = [];
  for (let k = 0; k < total; k++) {
    let best = 0;
    for (let i = 0; i < w.length; i++) { cur[i] += w[i]; if (cur[i] > cur[best]) best = i; }
    cur[best] -= total; seq.push(best);
  }
  return seq;
}
// How long a creative stays on screen (same rule as player_schedule in db/schema.sql).
const playSecs = (c, group) => Math.max(1, Number(c.play_seconds) || (c.kind === 'video' && c.duration > 0 ? Number(c.duration) : group.slot_seconds || 10));

function planner(group, slots, creatives) {
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  const ms = (c) => Math.max(1000, Math.round(playSecs(c, group) * 1000));
  const choice = (a, loop) => (a.list.length === 1 ? 0 : a.seq ? a.seq[loop % a.seq.length] : loop % a.list.length);
  const byDay = {};
  function cycle(day) {
    if (byDay[day]) return byDay[day];
    const act = [];
    for (const s of slots) {
      if (!s.enabled) continue;
      const list = creatives.filter((c) => c.slot_id === s.id && c.enabled && !(c.start_date && c.start_date > day) && !(c.end_date && c.end_date < day))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1));
      if (list.length) act.push({ slot: s, list, seq: s.rotation === 'weighted' ? weightedSeq(list) : null });
    }
    let P = 1, D = 0;
    const starts = [0];
    for (const a of act) { const L = a.seq ? a.seq.length : a.list.length; P = Math.min(2000, (P / gcd(P, L)) * L); }
    if (act.length) for (let k = 0; k < P; k++) { for (const a of act) D += ms(a.list[choice(a, k)]); starts.push(D); }
    return (byDay[day] = { act, P, D, starts });
  }
  return (t) => {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(t));
    const cyc = cycle(day);
    if (!cyc.act.length) return null;
    const g = Math.floor(t / cyc.D), r = t - g * cyc.D;
    let lo = 0, hi = cyc.P - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cyc.starts[mid] <= r) lo = mid; else hi = mid - 1; }
    let st = g * cyc.D + cyc.starts[lo];
    for (let pos = 0; pos < cyc.act.length; pos++) {
      const a = cyc.act[pos], c = a.list[choice(a, lo)], d = ms(c);
      if (t < st + d || pos === cyc.act.length - 1) return { start: st, end: st + d, n: cyc.act.length, pos, loop: lo, loopMs: cyc.starts[lo + 1] - cyc.starts[lo], slot: a.slot, creative: c,
        // every active slot of this loop, with the creative it shows in it
        loopSlots: cyc.act.map((x) => ({ slot: x.slot, list: x.list, creative: x.list[choice(x, lo)] })) };
      st += d;
    }
    return null;
  };
}

// ------------------------------------------------------------------ media: probe and upload to the bank
function probeImage(file) {
  return new Promise((resolve, reject) => {
    const u = URL.createObjectURL(file), im = new Image();
    im.onload = () => { resolve({ width: im.naturalWidth, height: im.naturalHeight }); URL.revokeObjectURL(u); };
    im.onerror = () => reject(new Error('קובץ תמונה לא תקין'));
    im.src = u;
  });
}
// Reads size and length of a video and grabs its first frame as a JPEG (shown on the
// screen while the video loads, so there is never a black flash).
function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const u = URL.createObjectURL(file), v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    let done = false;
    const finish = (err, val) => { if (done) return; done = true; URL.revokeObjectURL(u); err ? reject(err) : resolve(val); };
    v.onerror = () => finish(new Error('הדפדפן לא מצליח לקרוא את הסרטון. מומלץ MP4 (H.264)'));
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.05, (v.duration || 1) / 2); };
    v.onseeked = () => {
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob((blob) => finish(null, { width: v.videoWidth, height: v.videoHeight, duration: Math.round(v.duration * 100) / 100, poster: blob }), 'image/jpeg', 0.85);
    };
    setTimeout(() => finish(new Error('קריאת הסרטון לקחה יותר מדי זמן')), 30000);
    v.src = u;
  });
}

async function probeFile(file) {
  const isVideo = /^video\//.test(file.type) || /\.(mp4|m4v|mov|webm)$/i.test(file.name);
  const isImage = /^image\//.test(file.type) || /\.(jpe?g|png|gif|webp)$/i.test(file.name);
  if (!isVideo && !isImage) throw new Error('סוג קובץ לא נתמך: ' + file.name);
  const info = isVideo ? await probeVideo(file) : await probeImage(file);
  return { ...info, isVideo };
}

// Puts one file in the bank (storage + media row) and returns the media row.
// Heavy videos are re-encoded first, to a smaller file at the same resolution.
async function storeMedia(file, info, target, onStep) {
  const isVideo = info.isVideo;
  const name = baseName(file.name);
  if (isVideo && needsCompression({ ...info, size: file.size }, target)) {
    const poster = info.poster;
    try {
      file = await compressVideo(file, info, target, onStep);
      info = { ...(await probeVideo(file)), poster, isVideo };
    } catch (e) {
      throw new Error('הכיווץ נכשל, הסרטון לא נשמר: ' + ((e && e.message) || e));
    }
  }
  const id = uuid();
  const ext = (file.name.split('.').pop() || (isVideo ? 'mp4' : 'jpg')).toLowerCase();
  const path = `bank/${id}.${ext}`;
  onStep('מעלה ' + file.name + ' (' + fmtSize(file.size) + ')');
  let { error } = await db.storage.from('media').upload(path, file, { contentType: file.type || undefined, upsert: false, cacheControl: '31536000' });
  if (error) { await dropFiles([path]); throw error; } // in case the server kept part of it
  let posterPath = null;
  if (isVideo && info.poster) {
    posterPath = `bank/${id}-poster.jpg`;
    ({ error } = await db.storage.from('media').upload(posterPath, info.poster, { contentType: 'image/jpeg', upsert: false, cacheControl: '31536000' }));
    if (error) posterPath = null;
  }
  const row = {
    name, kind: isVideo ? 'video' : 'image', file_path: path, poster_path: posterPath,
    width: info.width, height: info.height, duration: isVideo ? info.duration : null, size_bytes: file.size,
  };
  const res = await db.from('media').insert(row).select().single();
  if (res.error) { await dropFiles([path, posterPath].filter(Boolean)); throw res.error; }
  return res.data;
}

// Deletes uploaded files that did not make it into the bank. If that fails too (no internet),
// they are remembered and deleted on the next visit, so no partial file stays in storage.
const ORPHANS = 'admin_orphan_files';
async function dropFiles(paths) {
  const all = [...new Set([...(JSON.parse(localStorage.getItem(ORPHANS) || '[]')), ...paths])];
  if (!all.length) return;
  let ok = false;
  try { ok = !(await db.storage.from('media').remove(all)).error; } catch (e) { ok = false; }
  if (ok) localStorage.removeItem(ORPHANS); else localStorage.setItem(ORPHANS, JSON.stringify(all));
}

// Creatives that point at bank files. The database copies the file fields from the bank.
function creativeRows(items, slotId, settings = {}) {
  return items.map((m) => ({ slot_id: slotId, media_id: m.id, name: m.name, kind: m.kind, file_path: m.file_path, ...settings }));
}

// ------------------------------------------------------------------ assign to playlists (upload and bank)
// Choose playlists, a slot in each (or a new one), and the settings that apply to all of them.
// items: [{name,width,height}]. Returns {targets:[{group,slot}], settings} or null.
// preset: {groupId, slotId} starts with that playlist and slot ticked (upload from a slot).
async function assignDialog(items, title, { allowEmpty = false, okText = 'שיבוץ', preset = null } = {}) {
  const [gq, sq] = await Promise.all([db.from('groups').select('*').order('name'), db.from('slots').select('id,group_id,position,label').order('position')]);
  if (fail(gq.error || sq.error, 'טעינה')) return null;
  const groups = gq.data, slots = sq.data;
  const known = items.filter((m) => m.width && m.height);
  // Stretching more than 10% is allowed, but loud: the worst graphic, drawn the way this playlist will show it.
  const fitTag = (g, known, off) => {
    const bad = known.filter((m) => distorted(m, g)).sort((a, b) => distortion(b, g) - distortion(a, g));
    const base = (off === known.length ? 'גודל שונה' : off + ' בגודל שונה') + ': יותאם ל-' + dims(g.width, g.height) + ' (' + FIT_SHORT[fitCss(g)] + ')';
    if (!bad.length) return h`<span class="tag">${base}</span>`;
    return h`<span class="tag bad">לא מתאים${bad.length > 1 ? ' (' + bad.length + ')' : ''}: ${esc(distortNote(bad[0], g))}</span>
      ${bad[0].src ? h`<span class="distort-preview">${frame(g, bad[0].src, 120, 60)}<span class="meta">כך זה ייראה</span></span>` : ''}`;
  };
  const inner = h`<form method="dialog"><h2 style="margin:0">${esc(title)}</h2>
    <div class="small muted">${items.length === 1 ? esc(items[0].name) : items.length + ' גרפיקות: ' + esc(items.slice(0, 3).map((m) => m.name).join(', ')) + (items.length > 3 ? '...' : '')}${known.length === 1 && items.length === 1 ? ' · ' + dims(known[0].width, known[0].height) : ''}</div>
    <div class="label">לאילו רשימות ניגון${allowEmpty ? ' (אפשר גם לא לבחור, ואז הקבצים רק נשמרים בבנק)' : ''}</div>
    <div class="pl-list">${groups.map((g) => {
      const off = known.filter((m) => !sameSize(m, g)).length;
      const gs = slots.filter((s) => s.group_id === g.id);
      return h`<div class="pl-row" data-g="${g.id}">
        <label class="row nowrap"><input type="checkbox" data-pick><b class="name">${esc(g.name)}</b>${sizeChip(g)}</label>
        ${off && sizeOf(g) ? fitTag(g, known, off) : ''}
        <select data-slot disabled>${gs.map((s, i) => h`<option value="${s.id}">סלוט ${i + 1}${s.label ? ': ' + esc(s.label) : ''}</option>`).join('')}<option value="new" ${gs.length ? '' : 'selected'}>+ סלוט חדש</option></select>
      </div>`;
    }).join('') || '<div class="muted">אין עדיין רשימות ניגון.</div>'}</div>
    <div class="label">הגדרות (חלות על כל הרשימות שנבחרו)</div>
    <div class="fields two">
      <label>מתאריך<input type="date" name="start_date"></label>
      <label>עד תאריך<input type="date" name="end_date"></label>
      <label>זמן ניגון (שניות)<input type="number" name="play_seconds" min="1" max="600" step="0.5" placeholder="תמונה: ברירת מחדל, סרטון: אורכו"></label>
      <label>משקל (בסלוט לפי משקלים)<input type="number" name="weight" min="1" max="100" value="1"></label>
    </div>
    <div class="small bad" data-err></div>
    <div class="row"><button class="primary" value="ok">${esc(okText)}</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
  return openDialog(inner, (d, done) => {
    $$('.pl-row', d).forEach((row) => {
      const cb = $('[data-pick]', row), sel = $('[data-slot]', row);
      cb.onchange = () => { sel.disabled = !cb.checked; row.classList.toggle('on', cb.checked); };
      if (preset && row.dataset.g === preset.groupId) {
        cb.checked = true; cb.onchange();
        if (preset.slotId) sel.value = preset.slotId;
        row.parentNode.prepend(row); // the playlist you are in comes first
      }
    });
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      const targets = $$('.pl-row', d).filter((r) => $('[data-pick]', r).checked)
        .map((r) => ({ group: groups.find((g) => g.id === r.dataset.g), slot: $('[data-slot]', r).value }));
      const err = (t) => { $('[data-err]', d).textContent = t; };
      if (!targets.length && !allowEmpty) return err('בחר לפחות רשימת ניגון אחת');
      if (f.start_date && f.end_date && f.end_date < f.start_date) return err('תאריך הסיום לפני תאריך ההתחלה');
      const ps = f.play_seconds === '' ? null : Math.max(1, Math.min(600, Math.round(parseFloat(f.play_seconds) * 10) / 10 || 10));
      done({ targets, settings: { start_date: f.start_date || null, end_date: f.end_date || null, play_seconds: ps, weight: Math.max(1, Math.min(100, parseInt(f.weight, 10) || 1)) } });
    };
  }, 'wide');
}

// Creates the creatives (and new slots) chosen in assignDialog. Returns how many were made.
async function applyAssign(items, res) {
  let n = 0;
  for (const t of res.targets) {
    let slotId = t.slot;
    if (slotId === 'new') {
      const mx = await db.from('slots').select('position').eq('group_id', t.group.id).order('position', { ascending: false }).limit(1);
      if (mx.error) throw mx.error;
      const pos = mx.data.length ? mx.data[0].position + 1 : 1;
      const ins = await db.from('slots').insert({ group_id: t.group.id, position: pos, label: items.length === 1 ? items[0].name : '' }).select('id').single();
      if (ins.error) throw ins.error;
      slotId = ins.data.id;
      t.slot = slotId; // a retry of a failed file goes to this same new slot
    }
    const { error } = await db.from('creatives').insert(creativeRows(items, slotId, res.settings));
    if (error) throw error;
    n += items.length;
  }
  if (n) broadcast(res.targets.map((t) => t.group.id));
  return n;
}

// Upload files to the bank and, optionally, to several playlists at once.
async function uploadToPlaylists(files, onStep, preset = null) {
  const probed = [];
  for (const file of Array.from(files || [])) {
    try { onStep('בודק ' + file.name); probed.push({ file, info: await probeFile(file) }); } catch (e) { fail(e, file.name); }
  }
  onStep('');
  if (!probed.length) return 0;
  const previews = probed.map((p) => { const b = p.file.type.startsWith('image/') ? p.file : p.info.poster; return b ? URL.createObjectURL(b) : ''; });
  const res = await assignDialog(probed.map((p, i) => ({ name: baseName(p.file.name), width: p.info.width, height: p.info.height, src: previews[i] })), 'העלאה ושיבוץ', { allowEmpty: !preset, okText: 'העלאה', preset });
  previews.forEach((u) => u && URL.revokeObjectURL(u));
  if (!res) return 0;
  const target = maxSize(res.targets.map((t) => t.group));
  const stored = [], failed = [];
  for (const p of probed) {
    try { stored.push(await storeMedia(p.file, p.info, target, onStep)); } catch (e) { failed.push({ ...p, error: e }); }
  }
  let n = 0;
  if (stored.length && res.targets.length) {
    try { n = await applyAssign(stored, res); } catch (e) { fail(e, 'שיבוץ'); }
  }
  onStep('');
  if (failed.length) n += await failedUploads(failed, res, target, onStep, stored.length);
  const notes = [...new Set(stored.flatMap((m) => res.targets.map((t) => distortNote(m, t.group) || fitNote(m, t.group)).filter(Boolean)))];
  const loud = stored.some((m) => res.targets.some((t) => distorted(m, t.group)));
  toast(`נשמרו ${stored.length} קבצים בבנק${res.targets.length ? ` ושובצו ב-${res.targets.length} רשימות ניגון` : ''}${notes.length ? '. ' + notes.join(' · ') : ''}`, loud ? 10000 : notes.length ? 7000 : 4000);
  return stored.length + n;
}

// Files that did not upload (or whose video could not be compressed): each with its error and
// "נסה שוב", which uploads just that file to the same playlists, slots and settings.
// The files that did upload are already saved. Resolves to how many were saved on retry.
function failedUploads(failed, res, target, onStep, okCount) {
  const msg = (e) => (e && e.message) || String(e);
  const inner = h`<form method="dialog"><h2 style="margin:0">${failed.length === 1 ? 'קובץ אחד לא הועלה' : failed.length + ' קבצים לא הועלו'}</h2>
    <div class="small muted">${okCount ? okCount + ' קבצים אחרים נשמרו. ' : ''}הקבצים האלה לא נכנסו לבנק ולא שובצו.</div>
    <div class="dlist">${failed.map((f, i) => h`<div class="drow" data-i="${i}"><span style="flex:1"><b>${esc(f.file.name)}</b>
      <span class="small bad" data-msg style="display:block">${esc(msg(f.error))}</span></span>
      <button type="button" data-retry>נסה שוב</button></div>`).join('')}</div>
    <div class="small" data-step></div>
    <div class="row"><button value="close" formnovalidate>סגירה</button></div></form>`;
  let saved = 0;
  return openDialog(inner, (d, done) => {
    const step = (s) => { $('[data-step]', d).textContent = s; onStep(s); };
    $$('[data-retry]', d).forEach((b) => {
      b.onclick = async () => {
        const row = b.closest('[data-i]'), f = failed[+row.dataset.i];
        $$('[data-retry]', d).forEach((x) => { x.disabled = true; });
        try {
          const m = await storeMedia(f.file, f.info, target, step);
          saved++;
          if (res.targets.length) await applyAssign([m], res);
          row.innerHTML = h`<span style="flex:1"><b>${esc(f.file.name)}</b> <span class="tag ok">הועלה</span></span>`;
        } catch (e) {
          $('[data-msg]', row).textContent = msg(e);
        }
        step('');
        $$('[data-retry]', d).forEach((x) => { x.disabled = false; });
        if (!$$('[data-retry]', d).length) { toast('כל הקבצים הועלו'); done(saved); }
      };
    });
    $('form', d).onsubmit = (e) => { e.preventDefault(); done(saved); };
  }, 'wide').then((v) => v || saved);
}

// Pick graphics from the bank, shown in the playlist's shape.
async function bankPicker(group) {
  const mq = await db.from('media').select('*').order('created_at', { ascending: false });
  if (fail(mq.error, 'טעינת הבנק')) return null;
  const all = mq.data;
  const inner = h`<form method="dialog"><h2 style="margin:0">בחירה מהבנק</h2>
    <div class="small muted">כך זה ייראה ב"${esc(group.name)}" (${dims(group.width, group.height)}, ${FIT_SHORT[fitCss(group)]})</div>
    <input type="search" data-q placeholder="חיפוש לפי שם">
    <div class="picker" data-list></div>
    <div class="row"><button class="primary" value="ok">הוספה לסלוט</button><button value="cancel" formnovalidate>ביטול</button><span class="small muted" data-n></span></div></form>`;
  return openDialog(inner, (d, done) => {
    const chosen = new Set();
    const draw = () => {
      const q = $('[data-q]', d).value.trim().toLowerCase();
      $('[data-list]', d).innerHTML = all.filter((m) => !q || m.name.toLowerCase().includes(q)).map((m) => h`<label class="pick ${chosen.has(m.id) ? 'on' : ''}" data-m="${m.id}">
        <input type="checkbox" ${chosen.has(m.id) ? 'checked' : ''}>${frame(group, thumbOf(m), 150, 110)}
        <span class="name small">${esc(m.name)}</span><span class="meta">${dims(m.width, m.height)}${sameSize(m, group) ? '' : distorted(m, group) ? ' · <span class="bad">עיוות ' + pct(distortion(m, group)) + '</span>' : ' · יותאם'}</span></label>`).join('') || '<div class="muted">אין גרפיקות.</div>';
      $$('[data-m]', d).forEach((el) => {
        $('input', el).onchange = (e) => { e.target.checked ? chosen.add(el.dataset.m) : chosen.delete(el.dataset.m); el.classList.toggle('on', e.target.checked); $('[data-n]', d).textContent = chosen.size ? 'נבחרו ' + chosen.size : ''; };
      });
    };
    $('[data-q]', d).oninput = draw;
    draw();
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      if (!chosen.size) return;
      done(all.filter((m) => chosen.has(m.id)));
    };
  }, 'wide');
}

// ------------------------------------------------------------------ pages
async function loginPage() {
  nav.hidden = true;
  app.innerHTML = h`<div class="card login"><div class="logo">${ICON_MARK}</div><h1>כניסה לניהול המסכים</h1>
    <form id="lf"><label class="f">מייל או שם משתמש<input name="email" required autocomplete="username" dir="ltr"></label>
    <label class="f">סיסמה<input name="password" type="password" required autocomplete="current-password"></label>
    <button class="primary">כניסה</button><div id="lerr" class="bad small"></div></form></div>`;
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const { error } = await db.auth.signInWithPassword({ email: loginEmail(f.email), password: f.password });
    if (error) $('#lerr').textContent = 'הכניסה נכשלה: ' + error.message;
    else route();
  };
}

function setupPage() {
  app.innerHTML = h`<div class="card"><h1>המערכת עוד לא מחוברת לשרת</h1>
    <p>צריך למלא את כתובת השרת והמפתח בקובץ <b>config.js</b> שבתיקייה הראשית. ההוראות נמצאות בקובץ SETUP.md.</p></div>`;
}

// Fields of the playlist form (new and settings).
const playlistFields = (g = {}) => [
  { name: 'name', label: 'שם (למשל מלחה טוטמים)', value: g.name || '', required: true },
  { name: 'width', label: 'רוחב המסך בפיקסלים (למשל 1920, 2560, 480)', type: 'number', value: g.width || '', min: 1, max: 20000, required: true },
  { name: 'height', label: 'גובה המסך בפיקסלים (למשל 1080, 640, 2048)', type: 'number', value: g.height || '', min: 1, max: 20000, required: true },
  { name: 'slot_seconds', label: 'זמן ברירת מחדל לתמונה (שניות)', type: 'number', value: g.slot_seconds || 10, min: 2, max: 300 },
  { name: 'fit', label: 'גרפיקה בגודל אחר מהמסך', type: 'select', value: g.fit || 'fill', options: FITS },
];
const playlistRow = (f) => ({ name: f.name, width: +f.width, height: +f.height, slot_seconds: +f.slot_seconds || 10, fit: f.fit });

async function groupsPage() {
  const [g, s, sl, c] = await Promise.all([
    db.from('groups').select('*').order('name'),
    db.from('screens').select('id,group_id,last_seen'),
    db.from('slots').select('id,group_id,enabled'),
    db.from('creatives').select('id,slot_id,enabled,end_date'),
  ]);
  if (fail(g.error || s.error || sl.error || c.error, 'טעינה')) return;
  const today = todayIL();
  app.innerHTML = h`<div class="hero"><div><h1>רשימות ניגון</h1>
      <div class="muted small">רשימת ניגון היא כמה מסכים באותו גודל שמציגים את אותו סבב באותו רגע, למשל כל הטוטמים במתחם אחד.</div></div>
      <span class="spacer"></span><a class="btn" href="#/bank">העלאה לכמה רשימות</a><button class="primary" id="addg">${ICON.plus}רשימת ניגון חדשה</button></div>
    <div class="grid">${g.data.map((grp) => {
      const scr = s.data.filter((x) => x.group_id === grp.id);
      const online = scr.filter((x) => screenState(x).cls === 'ok').length;
      const slots = sl.data.filter((x) => x.group_id === grp.id && x.enabled);
      const slotIds = new Set(slots.map((x) => x.id));
      const live = c.data.filter((x) => slotIds.has(x.slot_id) && x.enabled && !(x.end_date && x.end_date < today)).length;
      return h`<div class="card groupcard" data-href="#/group/${grp.id}">
        <div class="row nowrap"><a class="gname" href="#/group/${grp.id}">${esc(grp.name)}</a><span class="spacer"></span>${sizeChip(grp)}</div>
        <div class="shape">${frame(grp, '', 220, 70)}</div>
        <div class="chips"><a class="chip link" href="#/status?g=${grp.id}" title="מצב המסכים ברשימה"><span class="dot ${scr.length ? (online === scr.length ? 'ok' : 'warn') : ''}"></span>${online}/${scr.length} מחוברים</a>
          <span class="chip">${slots.length} סלוטים</span><span class="chip">${live} קריאייטיבים</span></div></div>`;
    }).join('') || '<div class="empty"><b>עוד אין רשימות ניגון</b><br>התחל ב"רשימת ניגון חדשה".</div>'}</div>`;
  $$('[data-href]').forEach((el) => { el.onclick = (e) => { if (!e.target.closest('a')) location.hash = el.dataset.href; }; });
  $('#addg').onclick = async () => {
    const f = await formDialog('רשימת ניגון חדשה', playlistFields(), 'יצירה', 'כל המסכים ברשימה באותו גודל. הגודל קובע איך נראות כל התצוגות של הרשימה.');
    if (!f) return;
    const { data, error } = await db.from('groups').insert(playlistRow(f)).select().single();
    if (!fail(error, 'יצירת רשימת ניגון')) location.hash = '#/group/' + data.id;
  };
}

let groupTimer = null;
async function groupPage(id) {
  const [gq, sq, slq] = await Promise.all([
    db.from('groups').select('*').eq('id', id).single(),
    db.from('screens').select('*').eq('group_id', id).order('name'),
    db.from('slots').select('*').eq('group_id', id).order('position'),
  ]);
  if (fail(gq.error || sq.error || slq.error, 'טעינה')) return;
  const group = gq.data, screens = sq.data, slots = slq.data;
  let creatives = [];
  if (slots.length) {
    const cq = await db.from('creatives').select('*').in('slot_id', slots.map((x) => x.id)).order('created_at');
    if (fail(cq.error, 'טעינת קריאייטיבים')) return;
    creatives = cq.data;
  }
  const today = todayIL();
  const target = sizeOf(group) || maxSize(screens);
  const heavyVideo = (c) => c.kind === 'video' && needsCompression({ width: c.width, height: c.height, duration: c.duration, size: c.size_bytes }, target);

  function creativeWarnings(c) {
    const w = [];
    const note = fitNote(c, group);
    if (distorted(c, group)) w.push(['warn', note + ' · ' + distortNote(c, group)]);
    else if (note) w.push(['', note]);
    if (c.kind === 'video' && c.play_seconds && c.duration && Number(c.play_seconds) < c.duration - 0.2) w.push(['warn', 'הסרטון ייחתך אחרי ' + c.play_seconds + ' שנ\'']);
    if (heavyVideo(c)) w.push(['bad', 'כבד מדי לנגן (' + dimsText(c.width, c.height) + ', ' + (bitrate(c.size_bytes, c.duration) / 1e6).toFixed(1) + ' Mbps) – ייתקע על המסך. לחץ "כיווץ"']);
    if (c.end_date && c.end_date < today) w.push(['', 'הסתיים']);
    else if (c.start_date && c.start_date > today) w.push(['', 'מתחיל ב-' + ilDate(c.start_date)]);
    return w;
  }

  const slotHtml = (s, i) => {
    const list = creatives.filter((c) => c.slot_id === s.id);
    const liveN = list.filter((c) => c.enabled && !(c.end_date && c.end_date < today)).length;
    return h`<section class="slot ${s.enabled ? '' : 'off'}" data-slot="${s.id}">
      <div class="slot-head">
        <span class="pos" title="מיקום בסבב">${i + 1}</span>
        <input class="slot-name" data-f="label" value="${esc(s.label || '')}" placeholder="שם המפרסם בסלוט">
        <span class="chip">${liveN} פעילים</span>
        <span class="spacer"></span>
        <select data-f="rotation" title="איך הקריאייטיבים מתחלפים"><option value="equal" ${s.rotation === 'equal' ? 'selected' : ''}>מתחלפים לסירוגין</option><option value="weighted" ${s.rotation === 'weighted' ? 'selected' : ''}>לפי משקלים</option></select>
        <label class="switch" title="סלוט פעיל"><input type="checkbox" data-f="enabled" ${s.enabled ? 'checked' : ''}><span></span></label>
        <span class="iconbar">
          <button class="icon" data-a="up" title="הזז למעלה" ${i === 0 ? 'disabled' : ''}>${ICON.up}</button>
          <button class="icon" data-a="down" title="הזז למטה" ${i === slots.length - 1 ? 'disabled' : ''}>${ICON.down}</button>
          <button class="icon danger" data-a="delslot" title="מחיקת הסלוט">${ICON.trash}</button>
        </span>
      </div>
      <div class="tiles">
      ${list.map((c) => {
        const w = creativeWarnings(c);
        return h`<article class="tile ${c.enabled ? '' : 'off'}" data-cr="${c.id}">
          <a class="pic" href="${esc(mediaUrl(c.file_path))}" target="_blank" rel="noopener" title="צפייה בקובץ">
            ${frame(group, thumbOf(c), 160, 130, h`<span class="badge">${c.kind === 'video' ? '▶ ' : ''}${playSecs(c, group)} שנ'</span>`)}
          </a>
          <div class="tile-body">
            <div class="row nowrap"><div class="name" title="${esc(c.name)}">${esc(c.name)}</div><span class="spacer"></span>
              <label class="switch sm" title="פעיל"><input type="checkbox" data-f="enabled" ${c.enabled ? 'checked' : ''}><span></span></label></div>
            <div class="meta">${c.kind === 'video' ? 'סרטון' : 'תמונה'} · ${dims(c.width, c.height)} · ${fmtSize(c.size_bytes)}</div>
            ${w.length ? h`<div class="tags">${w.map(([cls, t]) => h`<span class="tag ${cls}">${esc(t)}</span>`).join('')}</div>` : ''}
            ${heavyVideo(c) ? '<button data-a="shrink" class="primary wide">כיווץ הסרטון</button>' : ''}
            <details><summary>זמנים ותאריכים</summary>
              <div class="fields">
                <label>זמן ניגון (שניות)<input type="number" step="0.5" min="1" max="600" data-f="play_seconds" value="${c.play_seconds ?? ''}" placeholder="${playSecs({ ...c, play_seconds: null }, group)} (ברירת מחדל)"></label>
                <label>מתאריך<input type="date" data-f="start_date" value="${c.start_date || ''}"></label>
                <label>עד תאריך<input type="date" data-f="end_date" value="${c.end_date || ''}"></label>
                ${s.rotation === 'weighted' ? h`<label>משקל<input type="number" min="1" max="100" data-f="weight" value="${c.weight}"></label>` : ''}
                <button data-a="delcr" class="danger wide">הסרה מהסלוט</button>
              </div>
            </details>
          </div>
        </article>`;
      }).join('')}
        <div class="tile add">
          <label class="drop"><span class="plus">${ICON.upload}</span><span>העלאת תמונה או סרטון</span><span class="meta">נדרש: ${sizeOf(group) ? dims(group.width, group.height) : '?'} · אפשר לגרור לכאן</span>
            <input type="file" accept="image/*,video/mp4,video/*" multiple hidden data-a="upload"></label>
          <button data-a="frombank" class="wide">מהבנק</button>
        </div>
      </div>
      <div class="progress small" data-progress></div>
    </section>`;
  };

  const onlineN = screens.filter((x) => screenState(x).cls === 'ok').length;
  const tab = sessionStorage.getItem('tab') === 'screens' ? 'screens' : 'content';
  app.innerHTML = h`
    <div class="crumbs"><a href="#/groups">כל רשימות הניגון</a> ‹ ${esc(group.name)}</div>
    <div class="hero">
      <div><h1>${esc(group.name)}</h1>
        <div class="chips">
          ${sizeChip(group)}
          <a class="chip link" href="#/status?g=${group.id}"><span class="dot ${screens.length ? (onlineN === screens.length ? 'ok' : 'warn') : ''}"></span>${onlineN}/${screens.length} מסכים מחוברים</a>
          <span class="chip">${slots.length} סלוטים</span>
          <span class="chip">תמונה ${group.slot_seconds} שנ' · סרטון לפי אורכו</span>
          <span class="chip">גודל שונה: ${FIT_SHORT[fitCss(group)]}</span>
        </div></div>
      <span class="spacer"></span>
      <button id="editg">${ICON.gear}הגדרות</button>
    </div>
    ${sizeOf(group) ? '' : '<div class="card notice">לרשימה הזו עוד אין גודל מסך. קבע אותו ב"הגדרות", כדי שהתצוגות וההתאמה של הגרפיקות יהיו לפי המסך.</div>'}
    <div class="tabs"><button data-tab="content" class="${tab === 'content' ? 'on' : ''}">תוכן וסבב</button><button data-tab="screens" class="${tab === 'screens' ? 'on' : ''}">מסכים (${screens.length})</button></div>

    <div data-pane="content" ${tab === 'content' ? '' : 'hidden'}>
      <div class="card">
        <div class="row"><h2>מה מוצג עכשיו ובהמשך</h2><span class="spacer"></span><span class="small muted" id="pvinfo"></span></div>
        <div class="preview" id="preview"></div>
      </div>
      <div id="slots">${slots.map(slotHtml).join('') || '<div class="empty"><b>עוד אין סלוטים</b><br>סלוט = מקום בסבב שנמכר למפרסם. הוסף סלוט ואז העלה אליו תמונות או סרטונים.</div>'}</div>
      <button class="big" id="addslot">${ICON.plus}הוספת סלוט</button>
    </div>

    <div data-pane="screens" ${tab === 'screens' ? '' : 'hidden'}>
      <div class="grid">
      ${screens.map((s) => {
        const st = screenState(s), ls = s.last_status || {};
        const wrong = sizeOf(group) && s.width && s.height && !sameSize(s, group);
        return h`<div class="card screen" data-screen="${s.id}">
          <div class="row nowrap"><span class="dot ${st.cls}"></span><b>${esc(s.name)}</b><span class="spacer"></span><span class="meta">${dims(s.width, s.height)}</span></div>
          ${wrong ? h`<div class="tag warn">גודל שונה מהרשימה (${dims(group.width, group.height)})</div>` : ''}
          <div class="meta">${esc(st.text)}${st.off ? ' · ' + fmtAgo(st.off) : ''}${s.vnnox_name ? ' · ' + esc(s.vnnox_name) : ''}</div>
          ${ls.showing ? h`<div class="small">מציג: ${esc(ls.showing.creative)}</div>` : ''}
          ${ls.media ? h`<div class="meta">קבצים ${ls.media.ready}/${ls.media.total}${ls.video_fps != null ? ' · סרטון ' + ls.video_fps + ' פריימים לשנייה' : ''}${ls.errors ? ' · שגיאות ' + ls.errors : ''}</div>` : ''}
          <div class="row" style="margin-top:8px"><button class="primary" data-a="copy">${ICON.copy}העתק כתובת נגן</button><button data-a="editscreen">עריכה</button><button class="icon danger" data-a="delscreen" title="מחיקה">${ICON.trash}</button></div>
        </div>`;
      }).join('')}
        <button class="card addcard" id="addscreen"><span class="plus">${ICON.plus}</span>הוספת מסך</button>
      </div>
      <p class="small muted">כל מסך מקבל כתובת נגן. ב-Vnnox מדביקים אותה בווידג'ט Webpage על כל המסך, בעמוד אחד באורך 3600 שניות.</p>
    </div>`;

  $$('.tabs [data-tab]').forEach((b) => {
    b.onclick = () => {
      sessionStorage.setItem('tab', b.dataset.tab);
      $$('.tabs [data-tab]').forEach((x) => x.classList.toggle('on', x === b));
      $$('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    };
  });

  // live preview of the coming slots, same rules as the player, in the screen's shape
  const plan = planner(group, slots, creatives);
  const drawPreview = () => {
    const el = $('#preview');
    if (!el) { clearInterval(groupTimer); return; }
    const p0 = plan(Date.now());
    if (!p0) { el.innerHTML = '<p class="muted">אין תוכן פעיל היום, ולכן המסכים יציגו מסך שחור.</p>'; $('#pvinfo').textContent = ''; return; }
    const items = [];
    let prevEnd = 0;
    for (let k = 0; k < Math.max(8, p0.n * 2); k++) {
      const p = k === 0 ? p0 : plan(prevEnd);
      if (!p) break;
      prevEnd = p.end;
      const c = p.creative;
      items.push(h`<div class="pv ${k === 0 ? 'now' : ''}">${frame(group, thumbOf(c), 200, 120)}
        <div class="pvname">${esc(p.slot.label || 'סלוט ' + (p.pos + 1))}</div><div class="t">${k === 0 ? 'עכשיו' : fmtTime(p.start)} · ${Math.round((p.end - p.start) / 100) / 10} שנ'</div></div>`);
    }
    el.innerHTML = items.join('');
    $('#pvinfo').textContent = `הסבב הנוכחי: ${p0.n} סלוטים, ${Math.round(p0.loopMs / 1000)} שניות`;
  };
  drawPreview(); clearInterval(groupTimer); groupTimer = setInterval(drawPreview, 1000);

  // ---- events
  $('#editg').onclick = async () => {
    const f = await formDialog('הגדרות רשימת ניגון', [...playlistFields(group),
      { name: 'delete', label: 'למחיקת הרשימה והסלוטים שלה הקלד: מחק (המסכים נשארים בלי רשימה, הגרפיקות נשארות בבנק)', placeholder: '' }]);
    if (!f) return;
    if (f.delete === 'מחק') {
      const { error } = await db.from('groups').delete().eq('id', group.id);
      if (!fail(error, 'מחיקה')) location.hash = '#/groups';
      return;
    }
    const { error } = await db.from('groups').update(playlistRow(f)).eq('id', group.id);
    if (!fail(error, 'שמירה')) { toast('נשמר. המסכים יתעדכנו תוך כ-2 דקות'); broadcast([group.id]); route(); }
  };

  $('#addslot').onclick = async () => {
    const pos = slots.length ? Math.max(...slots.map((s) => s.position)) + 1 : 1;
    const { error } = await db.from('slots').insert({ group_id: group.id, position: pos, label: '' });
    if (!fail(error, 'הוספת סלוט')) { broadcast([group.id]); route(); }
  };

  const screenForm = async (title, s) => {
    const f = await formDialog(title, [
      { name: 'name', label: 'שם המסך', value: s.name || '', required: true },
      { name: 'vnnox_name', label: 'שם הנגן ב-Vnnox (לא חובה)', value: s.vnnox_name || '' },
      { name: 'width', label: 'רוחב (פיקסלים)', type: 'number', value: s.width || group.width || '', min: 1, max: 20000 },
      { name: 'height', label: 'גובה (פיקסלים)', type: 'number', value: s.height || group.height || '', min: 1, max: 20000 },
      ...(s.id ? [{ name: 'newkey', label: 'כתובת נגן חדשה (אם הכתובת דלפה)', type: 'select', value: 'no', options: [['no', 'להשאיר'], ['yes', 'ליצור כתובת חדשה (צריך לעדכן ב-Vnnox)']] }] : []),
    ]);
    if (!f) return null;
    const row = { name: f.name, vnnox_name: f.vnnox_name || null, width: +f.width || null, height: +f.height || null };
    if (sizeOf(group) && row.width && row.height && !sameSize(row, group)
      && !(await confirmBox(`שים לב: המסך בגודל ${dimsText(row.width, row.height)}, והרשימה בגודל ${dimsText(group.width, group.height)}. כל המסכים ברשימה צריכים להיות באותו גודל. לשמור בכל זאת?`))) return null;
    if (f.newkey === 'yes') row.player_key = uuid().replace(/-/g, '');
    return row;
  };
  $('#addscreen').onclick = async () => {
    const row = await screenForm('מסך חדש', {});
    if (!row) return;
    const { error } = await db.from('screens').insert({ group_id: group.id, ...row });
    if (!fail(error, 'הוספת מסך')) route();
  };

  $$('[data-slot]').forEach((el) => {
    const s = slots.find((x) => x.id === el.dataset.slot);
    const idx = slots.indexOf(s);
    // slot fields
    $$('.slot-head [data-f]', el).forEach((inp) => {
      inp.onchange = async () => {
        const v = inp.type === 'checkbox' ? inp.checked : inp.value;
        const { error } = await db.from('slots').update({ [inp.dataset.f]: v }).eq('id', s.id);
        if (!fail(error, 'שמירה')) { toast('נשמר'); broadcast([group.id]); if (inp.dataset.f !== 'label') route(); }
      };
    });
    const swap = async (dir) => {
      const order = slots.slice();
      const j = idx + dir;
      if (j < 0 || j >= order.length) return;
      [order[idx], order[j]] = [order[j], order[idx]];
      const ups = order.map((x, k) => (x.position !== k + 1 ? db.from('slots').update({ position: k + 1 }).eq('id', x.id) : null)).filter(Boolean);
      const res = await Promise.all(ups);
      if (!fail(res.find((r) => r.error)?.error, 'הזזה')) { broadcast([group.id]); route(); }
    };
    $('[data-a=up]', el).onclick = () => swap(-1);
    $('[data-a=down]', el).onclick = () => swap(1);
    $('[data-a=delslot]', el).onclick = async () => {
      const list = creatives.filter((c) => c.slot_id === s.id);
      if (!(await confirmBox(`למחוק את הסלוט${list.length ? ' ואת ' + list.length + ' הקריאייטיבים שבו' : ''}? הגרפיקות עצמן נשארות בבנק.`))) return;
      const { error } = await db.from('slots').delete().eq('id', s.id);
      if (!fail(error, 'מחיקה')) { broadcast([group.id]); route(); }
    };
    // creatives
    $$('[data-cr]', el).forEach((row) => {
      const c = creatives.find((x) => x.id === row.dataset.cr);
      $$('[data-f]', row).forEach((inp) => {
        inp.onchange = async () => {
          let v = inp.type === 'checkbox' ? inp.checked : inp.value;
          if (inp.type === 'date') v = v || null;
          if (inp.dataset.f === 'weight') v = Math.max(1, Math.min(100, parseInt(v, 10) || 1));
          if (inp.dataset.f === 'play_seconds') v = v === '' ? null : Math.max(1, Math.min(600, Math.round(parseFloat(v) * 10) / 10 || 10));
          const upd = { [inp.dataset.f]: v };
          const sd = inp.dataset.f === 'start_date' ? v : c.start_date, ed = inp.dataset.f === 'end_date' ? v : c.end_date;
          if (sd && ed && ed < sd) { toast('תאריך הסיום לפני תאריך ההתחלה'); inp.value = c[inp.dataset.f] || ''; return; }
          const { error } = await db.from('creatives').update(upd).eq('id', c.id);
          if (!fail(error, 'שמירה')) { toast('נשמר. המסכים יתעדכנו תוך כ-2 דקות'); broadcast([group.id]); route(); }
        };
      });
      const shrink = $('[data-a=shrink]', row);
      if (shrink) shrink.onclick = async () => {
        const prog = $('[data-progress]', el);
        shrink.disabled = true;
        try {
          prog.textContent = 'מוריד את הסרטון...';
          const res = await fetch(mediaUrl(c.file_path));
          if (!res.ok) throw new Error('הורדה נכשלה ' + res.status);
          const orig = new File([await res.blob()], c.name + '.mp4', { type: 'video/mp4' });
          const out = await compressVideo(orig, { width: c.width, height: c.height, duration: c.duration }, target, (t) => { prog.textContent = t; });
          const info = await probeVideo(out);
          const path = `bank/${uuid()}.mp4`;
          prog.textContent = 'מעלה (' + fmtSize(out.size) + ')';
          let { error } = await db.storage.from('media').upload(path, out, { contentType: 'video/mp4', upsert: false, cacheControl: '31536000' });
          if (error) throw error;
          const upd = { file_path: path, width: info.width, height: info.height, duration: info.duration, size_bytes: out.size };
          // The bank file changes, so every slot that uses it gets the smaller video.
          ({ error } = c.media_id ? await db.from('media').update(upd).eq('id', c.media_id) : await db.from('creatives').update(upd).eq('id', c.id));
          if (error) throw error;
          await db.storage.from('media').remove([c.file_path]);
          toast(`הסרטון כווץ מ-${fmtSize(c.size_bytes)} ל-${fmtSize(out.size)}. המסכים יתעדכנו תוך כ-2 דקות`, 5000);
          broadcast([group.id]);
          route();
        } catch (e) { fail(e, 'כיווץ'); shrink.disabled = false; prog.textContent = ''; }
      };
      $('[data-a=delcr]', row).onclick = () => removeEverywhere(c);
    });
    // upload (button or drag and drop), or pick from the bank
    const input = $('[data-a=upload]', el), drop = $('.drop', el), prog = $('[data-progress]', el);
    // Upload: the dialog starts with this playlist and slot, and you can tick more playlists.
    // Dates and play time are set once and go to every playlist chosen.
    const doUpload = async (files) => {
      files = Array.from(files || []);
      if (!files.length) return;
      const n = await uploadToPlaylists(files, (t) => { prog.textContent = t; }, { groupId: group.id, slotId: s.id });
      input.value = '';
      if (n) route();
    };
    input.onchange = () => doUpload(input.files);
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('hover'); };
    drop.ondragleave = () => drop.classList.remove('hover');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('hover'); doUpload(e.dataTransfer.files); };
    $('[data-a=frombank]', el).onclick = async () => {
      const picked = await bankPicker(group);
      if (picked) await assignFromBank(picked, { groupId: group.id, slotId: s.id });
    };
  });

  $$('[data-screen]').forEach((tr) => {
    const s = screens.find((x) => x.id === tr.dataset.screen);
    $('[data-a=copy]', tr).onclick = async () => {
      const url = playerUrl(s.player_key);
      try { await navigator.clipboard.writeText(url); toast('הכתובת הועתקה. הדבק אותה בווידג\'ט Webpage ב-Vnnox'); }
      catch (e) { window.prompt('העתק את הכתובת:', url); }
    };
    $('[data-a=editscreen]', tr).onclick = async () => {
      const row = await screenForm('עריכת מסך', s);
      if (!row) return;
      const { error } = await db.from('screens').update(row).eq('id', s.id);
      if (!fail(error, 'שמירה')) route();
    };
    $('[data-a=delscreen]', tr).onclick = async () => {
      if (!(await confirmBox(`למחוק את המסך "${s.name}"? הנגן יפסיק לקבל תוכן.`))) return;
      const { error } = await db.from('screens').delete().eq('id', s.id);
      if (!fail(error, 'מחיקה')) route();
    };
  });
}

// Remove a graphic from a slot: shows every playlist, slot and screen where the same graphic
// plays, and removes it from all of them (default) or only from this slot. The file stays in
// the bank; deleting it for good is done in the bank.
async function removeEverywhere(c) {
  let placements = [{ id: c.id, slot_id: c.slot_id }];
  if (c.media_id) {
    const cq = await db.from('creatives').select('id,slot_id,name').eq('media_id', c.media_id);
    if (fail(cq.error, 'טעינה')) return;
    placements = cq.data;
  }
  const slotIds = [...new Set(placements.map((p) => p.slot_id).filter(Boolean))];
  const sq = await db.from('slots').select('id,group_id,position,label').in('id', slotIds.length ? slotIds : [c.slot_id]);
  if (fail(sq.error, 'טעינה')) return;
  const groupIds = [...new Set(sq.data.map((x) => x.group_id))];
  const [gq, scq, allSlots] = await Promise.all([
    db.from('groups').select('id,name').in('id', groupIds),
    db.from('screens').select('id,group_id,name,last_seen').in('group_id', groupIds).order('name'),
    db.from('slots').select('id,group_id,position').in('group_id', groupIds).order('position'),
  ]);
  if (fail(gq.error || scq.error || allSlots.error, 'טעינה')) return;
  const slotNo = (sl) => allSlots.data.filter((x) => x.group_id === sl.group_id).findIndex((x) => x.id === sl.id) + 1;
  const rows = placements.map((p) => {
    const sl = sq.data.find((x) => x.id === p.slot_id) || {};
    const g = gq.data.find((x) => x.id === sl.group_id) || {};
    return { id: p.id, here: p.id === c.id, group: g.name || '', slot: 'סלוט ' + slotNo(sl) + (sl.label ? ': ' + sl.label : ''),
      screens: scq.data.filter((x) => x.group_id === sl.group_id).map((x) => x.name),
      offline: offlineScreens(scq.data.filter((x) => x.group_id === sl.group_id)) };
  }).sort((a, b) => b.here - a.here || a.group.localeCompare(b.group));
  const many = rows.length > 1;
  const inner = h`<form method="dialog"><h2 style="margin:0">הסרת "${esc(c.name)}"</h2>
    <div class="small muted">${many ? `הגרפיקה הזו מתנגנת ב-${rows.length} מקומות. היא תרד מהמסכים האלה תוך כ-2 דקות. הקובץ נשאר בבנק.` : 'הגרפיקה תרד מהמסכים של הרשימה הזו תוך כ-2 דקות. הקובץ נשאר בבנק.'}</div>
    <div class="dlist">${rows.map((r) => h`<label class="drow"><input type="checkbox" data-id="${r.id}" checked>
      <span><b>${esc(r.group)}</b> › ${esc(r.slot)}${r.here ? ' <span class="tag">כאן</span>' : ''}
      <span class="meta" style="display:block">${r.screens.length ? 'מסכים: ' + esc(r.screens.join(', ')) : 'אין מסכים ברשימה'}</span>
      ${r.offline.length ? h`<span class="tag warn offline">${esc(r.offline.map(offlineText).join(', '))}</span>` : ''}</span></label>`).join('')}</div>
    ${rows.some((r) => r.offline.length) ? h`<div class="small warn-text"><b>שים לב:</b> ${OFFLINE_WARN}.</div>` : ''}
    <div class="row"><button class="primary danger-bg" value="ok" data-go>הסרה</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
  const ids = await openDialog(inner, (d, done) => {
    const count = () => { const n = $$('[data-id]:checked', d).length; $('[data-go]', d).textContent = n === rows.length && many ? 'הסרה מכל ' + n + ' המקומות' : 'הסרה (' + n + ')'; $('[data-go]', d).disabled = !n; };
    $$('[data-id]', d).forEach((cb) => { cb.onchange = count; });
    count();
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      done($$('[data-id]:checked', d).map((cb) => cb.dataset.id));
    };
  }, 'wide');
  if (!ids || !ids.length) return;
  const { error } = await db.from('creatives').delete().in('id', ids);
  const left = rows.filter((r) => ids.includes(r.id)).reduce((n, r) => n + r.offline.length, 0);
  if (!fail(error, 'הסרה')) { toast(`הוסר מ-${ids.length} מקומות. המסכים המחוברים יתעדכנו תוך כ-2 דקות${left ? `. ${left} מסכים ללא תקשורת יתעדכנו כשיחזרו לרשת` : ''}`, left ? 7000 : 4000); route(); }
}

// ------------------------------------------------------------------ graphics bank
let bankFilter = { q: '', kind: '', size: '', from: '', to: '', use: '' };

async function bankPage() {
  const [mq, cq, sq, gq] = await Promise.all([
    db.from('media').select('*').order('created_at', { ascending: false }),
    db.from('creatives').select('id,media_id,slot_id'),
    db.from('slots').select('id,group_id,position,label'),
    db.from('groups').select('id,name,width,height,fit').order('name'),
  ]);
  if (fail(mq.error || cq.error || sq.error || gq.error, 'טעינת הבנק')) return;
  const media = mq.data;
  const groups = Object.fromEntries(gq.data.map((g) => [g.id, g]));
  // where each graphic plays: "רשימה › סלוט 2: ברוסטר"
  const slotName = {};
  for (const g of gq.data) {
    sq.data.filter((s) => s.group_id === g.id).sort((a, b) => a.position - b.position)
      .forEach((s, i) => { slotName[s.id] = g.name + ' › סלוט ' + (i + 1) + (s.label ? ': ' + s.label : ''); });
  }
  const uses = {};
  for (const c of cq.data) if (c.media_id) (uses[c.media_id] = uses[c.media_id] || []).push(slotName[c.slot_id] || 'סלוט');
  const sizes = [...new Set(media.filter((m) => m.width).map((m) => m.width + 'x' + m.height))].sort();
  const selected = new Set();
  const F = bankFilter;

  app.innerHTML = h`<div class="hero"><div><h1>בנק גרפיקות</h1>
      <div class="muted small">כל קובץ שעלה למערכת נמצא כאן פעם אחת, גם אם הוא משובץ בכמה סלוטים. משבצים מכאן בלי להעלות שוב.</div></div>
      <span class="spacer"></span>
      <label class="btn primary">${ICON.upload}העלאה ושיבוץ לכמה רשימות<input type="file" accept="image/*,video/mp4,video/*" multiple hidden id="bup"></label></div>
    <div class="progress small" id="bprog"></div>
    <div class="card toolbar">
      <input type="search" id="fq" placeholder="חיפוש לפי שם, למשל ברוסטר" value="${esc(F.q)}">
      <select id="fkind"><option value="">כל הסוגים</option><option value="image" ${F.kind === 'image' ? 'selected' : ''}>תמונות</option><option value="video" ${F.kind === 'video' ? 'selected' : ''}>סרטונים</option></select>
      <select id="fsize"><option value="">כל הגדלים</option>${sizes.map((s) => h`<option value="${s}" ${F.size === s ? 'selected' : ''}>${dimsText(...s.split('x'))}</option>`).join('')}</select>
      <select id="fuse"><option value="">בשימוש ולא בשימוש</option><option value="used" ${F.use === 'used' ? 'selected' : ''}>רק בשימוש</option><option value="unused" ${F.use === 'unused' ? 'selected' : ''}>רק לא בשימוש</option></select>
      <label class="small muted">הועלה מ-<input type="date" id="ffrom" value="${F.from}"></label>
      <label class="small muted">עד<input type="date" id="fto" value="${F.to}"></label>
      <button id="fclear" class="link">ניקוי</button>
    </div>
    <div class="selbar row" id="selbar"></div>
    <div class="bank" id="bank"></div>`;

  const matches = () => media.filter((m) => {
    if (F.q && !m.name.toLowerCase().includes(F.q.toLowerCase())) return false;
    if (F.kind && m.kind !== F.kind) return false;
    if (F.size && m.width + 'x' + m.height !== F.size) return false;
    const n = (uses[m.id] || []).length;
    if (F.use === 'used' && !n) return false;
    if (F.use === 'unused' && n) return false;
    const day = dayIL(m.created_at);
    if (F.from && day < F.from) return false;
    if (F.to && day > F.to) return false;
    return true;
  });

  const drawBar = (list) => {
    $('#selbar').innerHTML = h`<span class="small muted">${list.length} מתוך ${media.length} גרפיקות</span>
      ${list.length ? h`<button id="selall" class="link">בחירת כל ${list.length} התוצאות</button>` : ''}
      ${selected.size ? h`<b class="small">נבחרו ${selected.size}</b><button id="selnone" class="link">ביטול בחירה</button>
        <span class="spacer"></span><button class="primary" id="assign">שבץ למסכים</button><button class="danger" id="delsel">מחיקה...</button>` : ''}`;
    if ($('#selall')) $('#selall').onclick = () => { list.forEach((m) => selected.add(m.id)); draw(); };
    if ($('#selnone')) $('#selnone').onclick = () => { selected.clear(); draw(); };
    if ($('#assign')) $('#assign').onclick = () => assignFromBank(media.filter((m) => selected.has(m.id)));
    if ($('#delsel')) $('#delsel').onclick = () => deleteMedia(media.filter((m) => selected.has(m.id)), uses);
  };

  function draw() {
    const list = matches();
    $('#bank').innerHTML = list.map((m) => {
      const u = uses[m.id] || [];
      return h`<article class="bcard ${selected.has(m.id) ? 'sel' : ''}" data-m="${m.id}">
        <label class="bpic"><input type="checkbox" data-sel ${selected.has(m.id) ? 'checked' : ''}><img loading="lazy" src="${esc(thumbOf(m))}" alt="">${m.kind === 'video' ? h`<span class="badge">▶ ${Math.round(m.duration || 0)} שנ'</span>` : ''}</label>
        <div class="tile-body">
          <div class="name" title="${esc(m.name)}">${esc(m.name)}</div>
          <div class="meta">${m.kind === 'video' ? 'סרטון' : 'תמונה'} · ${dims(m.width, m.height)} · ${fmtSize(m.size_bytes)}</div>
          <div class="meta">הועלה ${ilDate(dayIL(m.created_at))}</div>
          <span class="tag ${u.length ? 'ok' : ''}" title="${esc(u.join('\n'))}">${u.length ? 'בשימוש ב-' + u.length + ' סלוטים' : 'לא בשימוש'}</span>
          <div class="row actions"><button data-a="assign">שבץ</button><button data-a="rename">שם</button><a class="btn" href="${esc(mediaUrl(m.file_path))}" target="_blank" rel="noopener">צפייה</a><span class="spacer"></span><button class="icon danger" data-a="del" title="מחיקה">${ICON.trash}</button></div>
        </div></article>`;
    }).join('') || (media.length
      ? '<div class="empty"><b>לא נמצאו גרפיקות</b><br><button type="button" data-clear>ניקוי הסינון</button></div>'
      : '<div class="empty"><b>עוד לא הועלו גרפיקות</b><br><label class="btn primary">העלאה<input type="file" accept="image/*,video/mp4,video/*" multiple hidden data-up></label></div>');
    drawBar(list);
    if ($('[data-clear]')) $('[data-clear]').onclick = () => $('#fclear').click();
    if ($('[data-up]')) $('[data-up]').onchange = (e) => $('#bup').onchange(e);
    $$('[data-m]').forEach((el) => {
      const m = media.find((x) => x.id === el.dataset.m);
      $('[data-sel]', el).onchange = (e) => { e.target.checked ? selected.add(m.id) : selected.delete(m.id); el.classList.toggle('sel', e.target.checked); drawBar(list); };
      $('[data-a=assign]', el).onclick = () => assignFromBank([m]);
      $('[data-a=del]', el).onclick = () => deleteMedia([m], uses);
      $('[data-a=rename]', el).onclick = async () => {
        const f = await formDialog('שינוי שם בבנק', [{ name: 'name', label: 'שם', value: m.name, required: true }], 'שמירה', 'השם בסלוטים שכבר משובצים לא משתנה.');
        if (!f) return;
        const { error } = await db.from('media').update({ name: f.name }).eq('id', m.id);
        if (!fail(error, 'שינוי שם')) { m.name = f.name; draw(); }
      };
    });
  }

  const bind = (id, key, ev = 'onchange') => { $(id)[ev] = (e) => { F[key] = e.target.value; draw(); }; };
  bind('#fq', 'q', 'oninput'); bind('#fkind', 'kind'); bind('#fsize', 'size'); bind('#fuse', 'use'); bind('#ffrom', 'from'); bind('#fto', 'to');
  $('#fclear').onclick = () => { bankFilter = { q: '', kind: '', size: '', from: '', to: '', use: '' }; route(); };
  $('#bup').onchange = async (e) => {
    const n = await uploadToPlaylists(e.target.files, (t) => { $('#bprog').textContent = t; });
    e.target.value = '';
    if (n) route();
  };
  draw();
}

async function assignFromBank(items, preset = null) {
  if (!items.length) return;
  const res = await assignDialog(items, 'שיבוץ למסכים', { preset });
  if (!res) return;
  try {
    const n = await applyAssign(items, res);
    toast(`נוספו ${n} קריאייטיבים ב-${res.targets.length} רשימות ניגון. המסכים יתעדכנו תוך כ-2 דקות`, 4000);
    route();
  } catch (e) { fail(e, 'שיבוץ'); }
}

// Delete from the bank, for good: first a list to confirm (graphics in use start unticked when
// deleting many), then one more confirmation if any of them is playing now.
// The offline screens of every playlist where these bank graphics play now. null = load failed.
async function offlineScreensOfMedia(mediaIds) {
  const cq = await db.from('creatives').select('slot_id').in('media_id', mediaIds);
  if (fail(cq.error, 'טעינה')) return null;
  const slotIds = [...new Set(cq.data.map((c) => c.slot_id))];
  if (!slotIds.length) return [];
  const sq = await db.from('slots').select('group_id').in('id', slotIds);
  if (fail(sq.error, 'טעינה')) return null;
  const scq = await db.from('screens').select('id,name,last_seen').in('group_id', [...new Set(sq.data.map((s) => s.group_id))]).order('name');
  if (fail(scq.error, 'טעינה')) return null;
  return offlineScreens(scq.data);
}

async function deleteMedia(items, uses) {
  if (!items.length) return;
  const many = items.length > 1;
  const inner = h`<form method="dialog"><h2 style="margin:0">מחיקה סופית מהבנק</h2>
    <div class="small muted">הקבצים יימחקו מהאחסון. אין סל מחזור.${many ? ' גרפיקות שמשובצות עכשיו לא מסומנות, סמן אותן אם צריך.' : ''}</div>
    <div class="dlist">${items.map((m) => {
      const u = uses[m.id] || [];
      return h`<label class="drow"><input type="checkbox" data-id="${m.id}" ${!many || !u.length ? 'checked' : ''}>
        <img src="${esc(thumbOf(m))}" alt=""><span><b>${esc(m.name)}</b><span class="meta"> · הועלה ${ilDate(dayIL(m.created_at))}</span>
        ${u.length ? h`<span class="tag warn">משובצת ב: ${esc(u.join(' · '))}</span>` : ''}</span></label>`;
    }).join('')}</div>
    <div class="row"><button class="primary danger-bg" value="ok" data-go>מחיקה</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
  const ids = await openDialog(inner, (d, done) => {
    const count = () => { const n = $$('[data-id]:checked', d).length; $('[data-go]', d).textContent = 'מחיקה (' + n + ')'; $('[data-go]', d).disabled = !n; };
    $$('[data-id]', d).forEach((cb) => { cb.onchange = count; });
    count();
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      done($$('[data-id]:checked', d).map((cb) => cb.dataset.id));
    };
  }, 'wide');
  if (!ids || !ids.length) return;
  const chosen = items.filter((m) => ids.includes(m.id));
  const inUse = chosen.filter((m) => (uses[m.id] || []).length);
  if (inUse.length) {
    const where = inUse.flatMap((m) => (uses[m.id] || []).map((u) => '• ' + m.name + ': ' + u)).slice(0, 15).join('\n');
    const off = await offlineScreensOfMedia(inUse.map((m) => m.id));
    if (off === null) return;
    const offText = off.length ? `\n\nשים לב: ${OFFLINE_WARN}:\n${off.slice(0, 15).map((s) => '• ' + offlineText(s)).join('\n')}${off.length > 15 ? '\n...' : ''}` : '';
    if (!(await confirmBox(`${inUse.length} מהגרפיקות משובצות עכשיו:\n${where}\n\nהן יירדו מכל הסלוטים ומהמסכים המחוברים (תוך כ-2 דקות), והקבצים יימחקו סופית.${offText}\n\nלהמשיך?`))) return;
  }
  try {
    for (let i = 0; i < chosen.length; i += 100) {
      const part = chosen.slice(i, i + 100);
      const { error } = await db.from('media').delete().in('id', part.map((m) => m.id));
      if (error) throw error;
      const paths = part.flatMap((m) => [m.file_path, m.poster_path].filter(Boolean));
      const rm = await db.storage.from('media').remove(paths);
      if (rm.error) console.warn('storage remove', rm.error);
    }
    toast(`נמחקו ${chosen.length} גרפיקות`);
  } catch (e) { fail(e, 'מחיקה'); }
  route();
}

// ------------------------------------------------------------------ screen status
async function statusPage(params) {
  const [g, s, gq] = await Promise.all([db.from('groups').select('id,name,width,height').order('name'), db.from('screens').select('*').order('name'), db.rpc('screen_gaps', { p_days: 7 })]);
  if (fail(g.error || s.error, 'טעינה')) return;
  const groups = Object.fromEntries(g.data.map((x) => [x.id, x]));
  // Black-screen gaps from proof of play. Missing (an older database) = no column data, not an error.
  const gaps = gq.error ? null : Object.fromEntries((gq.data || []).map((x) => [x.screen_id, x]));
  const gapCell = (x) => {
    if (!gaps) return '<span class="muted">—</span>';
    const r = gaps[x.id];
    if (!r || (!r.gaps && !r.unknown)) return x.last_seen ? '<span class="ok">0</span>' : '';
    return (r.gaps ? h`<span class="bad">${r.gaps}</span><div class="meta">סה"כ ${fmtSecs(r.gap_seconds)}, הארוך ${fmtSecs(r.longest_seconds)}</div>` : '<span class="ok">0</span>')
      + (r.unknown ? h`<div class="meta" title="המסך היה מנותק יותר מ-48 שעות, וחלק מרשומות הוכחת השידור לא נשמרו">${r.unknown} לא ידוע</div>` : '');
  };
  const gf = params.get('g') || '';
  const order = { bad: 0, warn: 1, '': 2, ok: 3 };
  const rows = s.data.filter((x) => !gf || x.group_id === gf).map((x) => ({ ...x, st: screenState(x) }))
    .sort((a, b) => order[a.st.cls] - order[b.st.cls] || (b.st.off || 0) - (a.st.off || 0));
  const okN = rows.filter((x) => x.st.cls === 'ok').length;
  app.innerHTML = h`<div class="row"><h1>מצב מסכים</h1><span class="spacer"></span>
      <select id="gf"><option value="">כל רשימות הניגון</option>${g.data.map((x) => h`<option value="${x.id}" ${x.id === gf ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <span class="chip"><span class="dot ${rows.length ? (okN === rows.length ? 'ok' : 'warn') : ''}"></span>${okN}/${rows.length} מחוברים</span><button id="refresh">${ICON.refresh}רענון</button></div>
    <p class="small muted">כל מסך מדווח לבד כל דקה. "ללא תקשורת" = המסך לא דיווח. ייתכן שהוא עדיין מנגן מהזיכרון המקומי, אבל אין לנו דרך לדעת. "חורים" = הפסקות של יותר משנייה בין קריאייטיבים ב-7 הימים האחרונים, לפי הוכחת השידור. היעד: 0.</p>
    <div class="tablewrap"><table class="status"><thead><tr><th>מסך</th><th>רשימת ניגון</th><th>מצב</th><th>דיווח אחרון</th><th>מציג עכשיו</th><th>סרטון</th><th>גרסה</th><th title="הפסקות של יותר משנייה בין קריאייטיבים, לפי הוכחת השידור">חורים (7 ימים)</th><th>שגיאה אחרונה</th></tr></thead><tbody>
    ${rows.map((x) => {
      const ls = x.last_status || {};
      const grp = groups[x.group_id];
      const lastErr = ls.recent_errors && ls.recent_errors.length ? ls.recent_errors[ls.recent_errors.length - 1] : '';
      return h`<tr><td data-l="מסך"><b>${esc(x.name)}</b>${x.vnnox_name ? h`<div class="meta">${esc(x.vnnox_name)}</div>` : ''}</td>
        <td data-l="רשימת ניגון"><a href="#/group/${x.group_id}">${esc(grp ? grp.name : '')}</a></td>
        <td data-l="מצב"><span class="dot ${x.st.cls}"></span>${esc(x.st.text)}${x.st.off ? h`<div class="meta">${fmtAgo(x.st.off)} ללא תקשורת</div>` : ''}</td>
        <td data-l="דיווח אחרון" class="small">${x.last_seen ? fmtDateTime(x.last_seen) : '—'}</td>
        <td data-l="מציג עכשיו" class="small">${ls.showing ? esc((ls.showing.slot || '') + ': ' + ls.showing.creative) : ''}</td>
        <td data-l="סרטון" class="small">${ls.video_fps != null ? esc(ls.video_fps + ' פריימים לשנייה') : ''}</td>
        <td data-l="גרסה" class="small muted">${esc(ls.v || '')}${ls.media ? h`<div>קבצים ${ls.media.ready}/${ls.media.total}</div>` : ''}</td>
        <td data-l="חורים (7 ימים)" class="small">${gapCell(x)}</td>
        <td data-l="שגיאה אחרונה" class="small">${lastErr ? h`<span class="bad">${esc(lastErr)}</span>` : ''}${ls.errors ? h`<div class="meta">סה"כ ${ls.errors}</div>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="9" class="muted">אין מסכים.</td></tr>'}</tbody></table></div>`;
  $('#refresh').onclick = route;
  $('#gf').onchange = (e) => { location.hash = '#/status' + (e.target.value ? '?g=' + e.target.value : ''); };
}

// ------------------------------------------------------------------ new content vs. offline screens
// After an admin changes what plays (upload, slot, creative, playlist settings), screens of those
// playlists that have no connection will not get it until they are back. A popup lists them,
// with a WhatsApp message to the contact of each screen's group (Edge Function notify-screen).
// A screen shown in the last 30 minutes is not shown again, so many edits in a row don't nag.
let bcGroups = new Set(), bcTimer = null;
const BC_SEEN = 'admin_offline_popup_seen';
function broadcast(groupIds) {
  (groupIds || []).filter(Boolean).forEach((g) => bcGroups.add(g));
  clearTimeout(bcTimer);
  bcTimer = setTimeout(showOfflinePopup, 1500);
}
const waText = (s) => `שלום, עלה תוכן חדש למסך "${s.name}"${s.groupName ? ' (רשימת ניגון ' + s.groupName + ')' : ''}, אבל המסך לא מחובר לרשת מאז ${s.last_seen ? fmtDateTime(s.last_seen) : '—'} ולא קיבל את העדכון. אפשר לבדוק את החיבור שלו?`;
const waLink = (phone, text) => 'https://wa.me/' + String(phone).replace(/\D/g, '').replace(/^0/, '972') + '?text=' + encodeURIComponent(text);

async function showOfflinePopup() {
  const ids = [...bcGroups]; bcGroups = new Set();
  if (!ids.length || document.querySelector('dialog.offline-pop')) return;
  const [sq, gq] = await Promise.all([
    db.from('screens').select('id,name,group_id,last_seen,site:sites(name,contact_phone)').in('group_id', ids).order('name'),
    db.from('groups').select('id,name').in('id', ids),
  ]);
  if (sq.error || gq.error) return; // a popup is a hint; the status page has the full picture
  const seen = JSON.parse(sessionStorage.getItem(BC_SEEN) || '{}'), now = Date.now();
  const gName = Object.fromEntries(gq.data.map((g) => [g.id, g.name]));
  const off = sq.data.filter((s) => s.last_seen && screenState(s).cls !== 'ok' && !(seen[s.id] > now - 1800000))
    .map((s) => ({ ...s, groupName: gName[s.group_id] || '' }));
  if (!off.length) return;
  off.forEach((s) => { seen[s.id] = now; });
  sessionStorage.setItem(BC_SEEN, JSON.stringify(seen));
  const inner = h`<form method="dialog"><h2 style="margin:0">${off.length === 1 ? 'מסך אחד לא קיבל את העדכון' : off.length + ' מסכים לא קיבלו את העדכון'}</h2>
    <div class="small muted">המסכים האלה ללא תקשורת. הם ממשיכים לנגן את מה שהיה, ויקבלו את התוכן החדש כשיחזרו לרשת.</div>
    <div class="dlist">${off.map((s, i) => h`<div class="drow" data-i="${i}"><span style="flex:1"><b>${esc(s.name)}</b>
      <span class="meta" style="display:block">${esc(s.groupName)}${s.site ? ' · קבוצה ' + esc(s.site.name) : ''} · ללא תקשורת מאז ${fmtDateTime(s.last_seen)}</span>
      <span class="small" data-msg style="display:block">${s.site && s.site.contact_phone ? 'איש קשר: <bdi dir="ltr">' + esc(s.site.contact_phone) + '</bdi>' : '<span class="warn">אין טלפון לאיש קשר. מגדירים אותו בקבוצה, בדף "מסכים"</span>'}</span></span>
      ${s.site && s.site.contact_phone ? '<button type="button" class="primary" data-wa>שליחת וואטסאפ</button>' : ''}</div>`).join('')}</div>
    <div class="row"><button value="close" formnovalidate>סגירה</button></div></form>`;
  openDialog(inner, (d, done) => {
    $$('[data-wa]', d).forEach((b) => {
      b.onclick = async () => {
        const row = b.closest('[data-i]'), s = off[+row.dataset.i], msg = $('[data-msg]', row);
        b.disabled = true; b.textContent = 'שולח...';
        const { data, error } = await db.functions.invoke('notify-screen', { body: { screen_id: s.id } });
        let j = data;
        if (error) { try { j = await error.context.json(); } catch (e) { j = { error: error.message }; } }
        if (j && j.ok) { b.remove(); msg.innerHTML = '<span class="ok">ההודעה נשלחה</span>'; return; }
        if (j && j.error === 'not_configured') {
          // Sending from the server is not set up yet: open WhatsApp here with the text ready.
          b.remove();
          msg.innerHTML = h`<span class="warn">שליחה מהשרת עוד לא מוגדרת.</span> <a class="btn" target="_blank" rel="noopener" href="${esc(waLink(s.site.contact_phone, waText(s)))}">פתיחה בוואטסאפ</a>`;
          return;
        }
        b.disabled = false; b.textContent = 'נסה שוב';
        msg.innerHTML = h`<span class="bad">${esc((j && (j.message || j.error)) || 'השליחה נכשלה')}</span>`;
      };
    });
    $('form', d).onsubmit = (e) => { e.preventDefault(); done(null); };
  }, 'wide offline-pop');
}

// ------------------------------------------------------------------ all screens and screen groups (admins)
// Every screen in VNNOX (Edge Function vnnox-sync) and the screens added by hand. A screen group
// (e.g. a mall) sets the playlist of its screens and holds the contact for messages about them.
let screensFilter = { site: '', q: '' };
async function screensPage() {
  const [sq, tq, gq] = await Promise.all([
    db.from('screens').select('*').order('name'),
    db.from('sites').select('*').order('name'),
    db.from('groups').select('id,name,width,height').order('name'),
  ]);
  if (fail(sq.error || tq.error || gq.error, 'טעינה')) return;
  const screens = sq.data, sites = tq.data, groups = gq.data;
  const gById = Object.fromEntries(groups.map((g) => [g.id, g])), sById = Object.fromEntries(sites.map((s) => [s.id, s]));
  const F = screensFilter, selected = new Set();
  const lastSync = screens.map((s) => s.vnnox_synced_at).filter(Boolean).sort().pop();

  const siteDialog = (t) => formDialog(t ? 'עריכת קבוצה' : 'קבוצת מסכים חדשה', [
    { name: 'name', label: 'שם (למשל שם הקניון)', value: t ? t.name : '', required: true },
    { name: 'group_id', label: 'רשימת ניגון לכל המסכים בקבוצה', type: 'select', value: t ? t.group_id || '' : '', options: [['', 'בלי (כל מסך לפי רשימה משלו)'], ...groups.map((g) => [g.id, g.name])] },
    { name: 'contact_phone', label: 'טלפון לאיש קשר (וואטסאפ)', value: t ? t.contact_phone || '' : '', placeholder: '0501234567' },
    { name: 'contact_email', label: 'מייל לאיש קשר', type: 'email', value: t ? t.contact_email || '' : '' },
    ...(t ? [{ name: 'delete', label: 'למחיקת הקבוצה הקלד: מחק (המסכים נשארים, בלי קבוצה)', placeholder: '' }] : []),
  ], 'שמירה', 'כל המסכים בקבוצה מנגנים את הרשימה שלה. שינוי הרשימה מגיע למסכים תוך כ-2 דקות.');

  const saveSite = async (t) => {
    const f = await siteDialog(t);
    if (!f) return;
    if (t && f.delete === 'מחק') {
      const { error } = await db.from('sites').delete().eq('id', t.id);
      if (!fail(error, 'מחיקה')) route();
      return;
    }
    const phone = (f.contact_phone || '').replace(/[\s()-]/g, '');
    if (phone && !/^\+?[0-9]{8,15}$/.test(phone)) return toast('טלפון לא תקין: ספרות בלבד, אפשר עם + בהתחלה');
    const row = { name: f.name.trim(), group_id: f.group_id || null, contact_phone: phone || null, contact_email: (f.contact_email || '').trim() || null };
    const { error } = t ? await db.from('sites').update(row).eq('id', t.id) : await db.from('sites').insert(row);
    if (!fail(error, 'שמירה')) {
      toast(t && row.group_id !== t.group_id ? 'נשמר. המסכים יתעדכנו תוך כ-2 דקות' : 'נשמר');
      if (t && row.group_id && row.group_id !== t.group_id) broadcast([row.group_id]);
      route();
    }
  };

  app.innerHTML = h`<div class="hero"><div><h1>מסכים</h1>
      <div class="muted small">כל המסכים ב-VNNOX${lastSync ? ' (סונכרן ' + fmtDateTime(lastSync) + ')' : ''}. קבוצה קובעת את רשימת הניגון של המסכים שבה, ואת איש הקשר להודעות עליהם.</div></div>
      <span class="spacer"></span><button id="sync">סנכרון מ-VNNOX</button><button class="primary" id="addsite">+ קבוצה חדשה</button></div>
    <div class="progress small" id="syncmsg"></div>
    <div class="grid">${sites.map((t) => {
      const scr = screens.filter((s) => s.site_id === t.id), on = scr.filter((s) => screenState(s).cls === 'ok').length, g = gById[t.group_id];
      return h`<div class="card"><div class="row nowrap"><b class="name">${esc(t.name)}</b><span class="spacer"></span><button class="link" data-site="${t.id}">עריכה</button></div>
        <div class="chips">${g ? h`<a class="chip link" href="#/group/${g.id}">${esc(g.name)}</a>` : '<span class="chip warn">בלי רשימת ניגון</span>'}
          <span class="chip"><span class="dot ${scr.length ? (on === scr.length ? 'ok' : 'warn') : ''}"></span>${on}/${scr.length} מחוברים</span></div>
        <div class="small muted">${t.contact_phone ? h`<bdi dir="ltr">${esc(t.contact_phone)}</bdi>` : '<span class="warn">אין טלפון</span>'}${t.contact_email ? h` · <bdi dir="ltr">${esc(t.contact_email)}</bdi>` : ''}</div></div>`;
    }).join('') || '<div class="muted small">עוד אין קבוצות.</div>'}</div>
    <div class="card toolbar">
      <input type="search" id="sq" placeholder="חיפוש לפי שם או מספר סידורי" value="${esc(F.q)}">
      <select id="sf"><option value="">כל הקבוצות</option><option value="none" ${F.site === 'none' ? 'selected' : ''}>בלי קבוצה</option>${sites.map((t) => h`<option value="${t.id}" ${F.site === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
      <span class="spacer"></span><span class="small muted" id="selinfo"></span>
      <select id="assign" disabled><option value="">שיוך הנבחרים לקבוצה...</option>${sites.map((t) => h`<option value="${t.id}">${esc(t.name)}</option>`).join('')}<option value="none">הוצאה מהקבוצה</option></select>
    </div>
    <div class="tablewrap"><table class="status"><thead><tr><th><input type="checkbox" id="all"></th><th>מסך</th><th>VNNOX</th><th>קבוצה</th><th>רשימת ניגון</th><th>הנגן שלנו</th><th>כתובת נגן</th></tr></thead><tbody id="rows"></tbody></table></div>`;

  const shown = () => screens.filter((s) => (!F.site || (F.site === 'none' ? !s.site_id : s.site_id === F.site))
    && (!F.q || [s.name, s.vnnox_name, s.vnnox_sn].some((v) => v && String(v).toLowerCase().includes(F.q.toLowerCase()))));
  const draw = () => {
    const list = shown();
    $('#rows').innerHTML = list.map((s) => {
      const st = screenState(s), g = gById[s.group_id], t = sById[s.site_id];
      return h`<tr><td><input type="checkbox" data-sel="${s.id}" ${selected.has(s.id) ? 'checked' : ''}></td>
        <td data-l="מסך"><b>${esc(s.name)}</b></td>
        <td data-l="VNNOX" class="small">${s.vnnox_player_id ? h`${s.vnnox_online == null ? '' : h`<span class="dot ${s.vnnox_online ? 'ok' : 'bad'}"></span>`}${esc(s.vnnox_name || '')}${s.vnnox_sn ? h`<div class="meta" dir="ltr">${esc(s.vnnox_sn)}</div>` : ''}` : '<span class="muted">נוסף ידנית</span>'}</td>
        <td data-l="קבוצה">${t ? esc(t.name) : '<span class="muted">—</span>'}</td>
        <td data-l="רשימת ניגון">${g ? h`<a href="#/group/${g.id}">${esc(g.name)}</a>` : '<span class="warn">בלי</span>'}</td>
        <td data-l="הנגן שלנו" class="small"><span class="dot ${st.cls}"></span>${esc(st.text)}</td>
        <td data-l="כתובת נגן"><button class="link" data-copy="${s.id}">העתקה</button></td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">אין מסכים. לחץ "סנכרון מ-VNNOX".</td></tr>';
    $('#selinfo').textContent = selected.size ? selected.size + ' נבחרו' : '';
    $('#assign').disabled = !selected.size;
    $$('[data-sel]').forEach((cb) => { cb.onchange = () => { cb.checked ? selected.add(cb.dataset.sel) : selected.delete(cb.dataset.sel); draw(); }; });
    $$('[data-copy]').forEach((b) => {
      b.onclick = async () => {
        const s = screens.find((x) => x.id === b.dataset.copy);
        try { await navigator.clipboard.writeText(playerUrl(s.player_key)); toast('הכתובת הועתקה. הדבק אותה בווידג\'ט Webpage ב-Vnnox'); } catch (e) { window.prompt('כתובת הנגן:', playerUrl(s.player_key)); }
      };
    });
  };
  draw();

  $('#sq').oninput = (e) => { F.q = e.target.value; draw(); };
  $('#sf').onchange = (e) => { F.site = e.target.value; selected.clear(); draw(); };
  $('#all').onchange = (e) => { shown().forEach((s) => (e.target.checked ? selected.add(s.id) : selected.delete(s.id))); draw(); };
  $('#addsite').onclick = () => saveSite(null);
  $$('[data-site]').forEach((b) => { b.onclick = () => saveSite(sById[b.dataset.site]); });
  $('#assign').onchange = async (e) => {
    const v = e.target.value;
    if (!v) return;
    const ids = [...selected], t = sById[v];
    const { error } = await db.from('screens').update({ site_id: v === 'none' ? null : v }).in('id', ids);
    if (fail(error, 'שיוך')) { e.target.value = ''; return; }
    toast(v === 'none' ? `${ids.length} מסכים הוצאו מהקבוצה` : `${ids.length} מסכים שויכו ל${t.name}${t.group_id ? '. המסכים יתעדכנו תוך כ-2 דקות' : ''}`, 4000);
    if (t && t.group_id) broadcast([t.group_id]);
    route();
  };
  $('#sync').onclick = async () => {
    const b = $('#sync'), m = $('#syncmsg');
    b.disabled = true; m.textContent = 'מסנכרן מ-VNNOX...';
    const { data, error } = await db.functions.invoke('vnnox-sync', { body: {} });
    let j = data;
    if (error) { try { j = await error.context.json(); } catch (x) { j = { error: error.message }; } }
    b.disabled = false;
    if (j && !j.error) { toast(`סונכרנו ${j.total} מסכים: ${j.added} חדשים, ${j.updated} עודכנו`, 5000); route(); return; }
    m.innerHTML = h`<span class="bad">${esc((j && (j.message || j.error)) || 'הסנכרון נכשל')}</span>`;
  };
}

// ------------------------------------------------------------------ alerts (admins)
// Settings for the WhatsApp alert and the daily email, and the outages the server found.
// The server checks every 5 minutes (check_outages in db/schema.sql). Sending is not wired yet.
async function alertsPage() {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const [aq, oq, sq, gq] = await Promise.all([
    db.from('alert_settings').select('*').eq('id', 1).maybeSingle(),
    db.from('screen_outages').select('*').or('closed_at.is.null,opened_at.gte.' + since).order('opened_at', { ascending: false }).limit(200),
    db.from('screens').select('id,name,group_id'),
    db.from('groups').select('id,name'),
  ]);
  if (fail(aq.error || oq.error || sq.error || gq.error, 'טעינה')) return;
  const a = aq.data || { offline_hours: 3, whatsapp_numbers: [], whatsapp_text: '', email: '', email_time: '08:00' };
  const scr = Object.fromEntries(sq.data.map((s) => [s.id, s]));
  const gName = Object.fromEntries(gq.data.map((g) => [g.id, g.name]));
  const open = oq.data.filter((o) => !o.closed_at), closed = oq.data.filter((o) => o.closed_at);
  const row = (o) => {
    const s = scr[o.screen_id] || {};
    const end = o.closed_at ? new Date(o.closed_at).getTime() : Date.now();
    return h`<tr><td data-l="מסך"><b>${esc(s.name || '?')}</b></td>
      <td data-l="רשימת ניגון">${esc(gName[s.group_id] || '')}</td>
      <td data-l="דיווח אחרון" class="small">${fmtDateTime(o.since)}</td>
      <td data-l="משך" class="small">${fmtAgo(end - new Date(o.since).getTime())}${o.closed_at ? '' : ' (עדיין)'}</td>
      <td data-l="חזר" class="small">${o.closed_at ? fmtDateTime(o.closed_at) : '<span class="bad">עדיין ללא תקשורת</span>'}</td>
      <td data-l="וואטסאפ" class="small">${o.whatsapp_sent_at ? 'נשלח ' + fmtDateTime(o.whatsapp_sent_at) : '<span class="muted">לא נשלח</span>'}</td></tr>`;
  };
  const table = (rows, empty) => h`<div class="tablewrap"><table class="status"><thead><tr><th>מסך</th><th>רשימת ניגון</th><th>דיווח אחרון</th><th>משך</th><th>חזר</th><th>וואטסאפ</th></tr></thead>
    <tbody>${rows.map(row).join('') || h`<tr><td colspan="6" class="muted">${empty}</td></tr>`}</tbody></table></div>`;

  app.innerHTML = h`<div class="hero"><div><h1>התראות</h1>
      <div class="muted small">השרת בודק כל 5 דקות. מסך שלא דיווח יותר מהזמן שנקבע נרשם כנפילה, פעם אחת לכל נפילה. המסכים דולקים 24/7, אז גם לילה נספר. כשמסך חוזר לפעול לא נשלחת הודעה.</div></div></div>
    <div class="warn-text small">שליחת הוואטסאפ והמייל עוד לא מחוברת. ההגדרות נשמרות, והנפילות נרשמות למטה.</div>
    <form class="card" id="af">
      <div class="fields two">
        <label class="f">התראה אחרי (שעות בלי דיווח)<input name="offline_hours" type="number" min="0.5" max="720" step="0.5" required value="${esc(a.offline_hours)}"></label>
        <label class="f">שעת המייל היומי (שעון ישראל)<input name="email_time" type="time" required value="${esc(String(a.email_time || '08:00').slice(0, 5))}"></label>
        <label class="f">מספרי וואטסאפ (אחד בכל שורה, למשל ‎+972501234567)<textarea name="numbers" rows="3" dir="ltr">${esc((a.whatsapp_numbers || []).join('\n'))}</textarea></label>
        <label class="f">כתובת למייל היומי<input name="email" type="email" dir="ltr" value="${esc(a.email || '')}"></label>
      </div>
      <label class="f">טקסט ההודעה<textarea name="text" rows="2">${esc(a.whatsapp_text || '')}</textarea></label>
      <div class="small muted">אפשר לשלב: <bdi dir="ltr">{screen}</bdi> שם המסך, <bdi dir="ltr">{playlist}</bdi> רשימת הניגון, <bdi dir="ltr">{last_seen}</bdi> מתי דיווח לאחרונה.</div>
      <div class="small bad" data-err></div>
      <div class="row"><button class="primary">שמירה</button></div>
    </form>
    <h2>ללא תקשורת עכשיו (${open.length})</h2>${table(open, 'כל המסכים מדווחים.')}
    <h2>נפילות ב-30 הימים האחרונים</h2>${table(closed, 'אין נפילות.')}`;

  $('#af').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target), err = (t) => { $('[data-err]').textContent = t; };
    const numbers = String(f.get('numbers') || '').split(/[\s,]+/).map((n) => n.replace(/[-()]/g, '')).filter(Boolean);
    const bad = numbers.filter((n) => !/^\+?[0-9]{8,15}$/.test(n));
    if (bad.length) return err('מספר לא תקין: ' + bad.join(', ') + '. ספרות בלבד, אפשר עם + בהתחלה.');
    err('');
    const { error } = await db.rpc('save_alert_settings', {
      p_offline_hours: +f.get('offline_hours'), p_whatsapp_numbers: numbers, p_whatsapp_text: f.get('text'),
      p_email: f.get('email'), p_email_time: f.get('email_time'),
    });
    if (!fail(error, 'שמירה')) toast('ההגדרות נשמרו');
  };
}

// ------------------------------------------------------------------ "מה מתנגן" (admins and sales managers)
// Every slot of the playlist's loop, in order: the creative it shows in this round, big, and
// the others in its rotation below. Follows the clock like the screens do.
async function nowPage(params) {
  app.innerHTML = '<p class="muted">טוען...</p>';
  const retry = (msg) => {
    app.innerHTML = h`<div class="card"><h1>מה מתנגן</h1><p class="bad">שגיאה בטעינה${msg ? ': ' + esc(msg) : ''}</p><button class="primary" id="retry">נסה שוב</button></div>`;
    $('#retry').onclick = route;
  };
  const gq = await db.from('groups').select('id,name,width,height,fit,slot_seconds').order('name');
  if (gq.error) return retry(gq.error.message);
  const groups = gq.data;
  if (!groups.length) {
    app.innerHTML = h`<div class="card"><h1>מה מתנגן</h1><p>${me.role === 'admin' ? 'עוד אין רשימות ניגון.' : 'לא הוקצו לך רשימות ניגון. פנה למנהל המערכת.'}</p></div>`;
    return;
  }
  const want = params.get('g') || localStorage.getItem('nowG');
  const group = groups.find((g) => g.id === want) || groups[0];
  localStorage.setItem('nowG', group.id);
  const sq = await db.from('slots').select('*').eq('group_id', group.id).order('position');
  if (sq.error) return retry(sq.error.message);
  let creatives = [];
  if (sq.data.length) {
    const cq = await db.from('creatives').select('id,slot_id,name,kind,file_path,poster_path,width,height,duration,play_seconds,start_date,end_date,weight,enabled,created_at').in('slot_id', sq.data.map((s) => s.id));
    if (cq.error) return retry(cq.error.message);
    creatives = cq.data;
  }
  app.innerHTML = h`<div class="hero"><div><h1>מה מתנגן</h1><div class="small muted">מתעדכן לבד לפי השעון, כמו המסכים.</div></div><span class="spacer"></span>
      ${groups.length > 1 ? h`<select id="ng">${groups.map((g) => h`<option value="${g.id}" ${g.id === group.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>` : h`<b>${esc(group.name)}</b>`}
      ${sizeChip(group)}</div>
    <div class="row small muted" id="nowinfo"></div>
    <div class="nowgrid" id="nowgrid"></div>`;
  if ($('#ng')) $('#ng').onchange = (e) => { location.hash = '#/now?g=' + e.target.value; };
  const plan = planner(group, sq.data, creatives);
  const wide = group.width && group.height && group.width / group.height > 2.5;
  const big = [Math.max(120, Math.min(wide ? 480 : 300, window.innerWidth - 90)), wide ? 140 : 220];
  $('#nowgrid').classList.toggle('wide', !!wide);
  let lastKey = '';
  const draw = () => {
    const grid = $('#nowgrid');
    if (!grid) { clearInterval(groupTimer); return; }
    const p = plan(Date.now());
    if (!p) { if (lastKey !== 'none') grid.innerHTML = '<div class="empty">אין סלוטים פעילים היום.</div>'; lastKey = 'none'; $('#nowinfo').textContent = ''; return; }
    $('#nowinfo').textContent = `${p.n} סלוטים בסבב · סבב של ${Math.round(p.loopMs / 1000)} שניות · ${Math.max(0, Math.ceil((p.end - Date.now()) / 1000))} שניות עד ההחלפה הבאה`;
    const key = p.loop + ':' + p.pos + ':' + p.start;
    if (key === lastKey) return;
    lastKey = key;
    grid.innerHTML = p.loopSlots.map((x, i) => {
      const live = i === p.pos;
      const others = x.list.filter((c) => c.id !== x.creative.id);
      return h`<section class="card nowslot ${live ? 'live' : ''}">
        <div class="row nowrap"><span class="pos">${i + 1}</span><b class="name">${esc(x.slot.label || 'סלוט ' + (i + 1))}</b><span class="spacer"></span>${live ? '<span class="tag ok">על המסך עכשיו</span>' : ''}</div>
        <div class="nowbig">${frame(group, thumbOf(x.creative), big[0], big[1])}</div>
        <div class="small"><b>${esc(x.creative.name)}</b> <span class="muted">· ${x.creative.kind === 'video' ? 'סרטון' : 'תמונה'} · ${playSecs(x.creative, group)} שנ'</span></div>
        ${others.length ? h`<div class="meta">עוד ברוטציה:</div><div class="nowrot">${others.map((c) => h`<span title="${esc(c.name)}">${frame(group, thumbOf(c), 90, 60)}</span>`).join('')}</div>` : ''}
      </section>`;
    }).join('');
  };
  draw(); clearInterval(groupTimer); groupTimer = setInterval(draw, 1000);
}

// ------------------------------------------------------------------ users (admins only)
async function callUsers(body) {
  const { data, error } = await db.functions.invoke('admin-users', { body });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  return data;
}

async function usersPage() {
  const [pq, aq, gq] = await Promise.all([
    db.from('profiles').select('*').order('created_at'),
    db.from('profile_groups').select('user_id,group_id'),
    db.from('groups').select('id,name,width,height').order('name'),
  ]);
  if (fail(pq.error || aq.error || gq.error, 'טעינת משתמשים')) return;
  const groups = gq.data, gName = Object.fromEntries(groups.map((g) => [g.id, g.name]));
  const assigned = (uid) => aq.data.filter((a) => a.user_id === uid).map((a) => a.group_id);

  // name, login (new only), password (new only), playlists
  const userDialog = (u) => openDialog(h`<form method="dialog"><h2 style="margin:0">${u ? 'עריכת ' + esc(u.name) : 'מנהל לקוח חדש'}</h2>
      <label class="f">שם<input name="name" required value="${esc(u ? u.name : '')}"></label>
      ${u ? '' : h`<label class="f">שם משתמש או מייל (לכניסה)<input name="login" required dir="ltr" autocomplete="off"></label>
        <label class="f">סיסמה ראשונית (8 תווים לפחות)<input name="password" required minlength="8" dir="ltr" autocomplete="new-password"></label>`}
      <div class="label">רשימות ניגון שהוא רואה</div>
      <div class="pl-list">${groups.map((g) => h`<label class="pl-row"><span class="row nowrap"><input type="checkbox" name="g" value="${g.id}" ${u && assigned(u.user_id).includes(g.id) ? 'checked' : ''}><b class="name">${esc(g.name)}</b>${sizeChip(g)}</span></label>`).join('') || '<div class="muted">אין רשימות ניגון.</div>'}</div>
      <div class="small bad" data-err></div>
      <div class="row"><button class="primary" value="ok">שמירה</button><button value="cancel" formnovalidate>ביטול</button></div></form>`,
    (d, done) => {
      $('form', d).onsubmit = async (e) => {
        if (e.submitter && e.submitter.value !== 'ok') return;
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = u ? { action: 'update', user_id: u.user_id, name: fd.get('name'), groups: fd.getAll('g') }
          : { action: 'create', name: fd.get('name'), login: fd.get('login'), password: fd.get('password'), groups: fd.getAll('g') };
        e.submitter.disabled = true;
        try { await callUsers(body); done(true); } catch (err) { $('[data-err]', d).textContent = err.message; e.submitter.disabled = false; }
      };
    }, 'wide');

  app.innerHTML = h`<div class="hero"><div><h1>משתמשים</h1>
      <div class="muted small">מנהל לקוח רואה רק את דף "מה מתנגן", ורק את רשימות הניגון שהוקצו לו. הוא לא יכול לשנות כלום.</div></div>
      <span class="spacer"></span><button class="primary" id="addu">${ICON.plus}מנהל לקוח חדש</button></div>
    <div class="tablewrap"><table class="status"><thead><tr><th>שם</th><th>כניסה</th><th>תפקיד</th><th>רשימות ניגון</th><th>מצב</th><th></th></tr></thead><tbody>
    ${pq.data.map((u) => h`<tr data-u="${u.user_id}">
      <td data-l="שם"><b>${esc(u.name)}</b></td>
      <td data-l="כניסה" dir="ltr" class="small">${esc(u.login || '')}</td>
      <td data-l="תפקיד">${u.role === 'admin' ? 'מנהל מערכת' : 'מנהל לקוח'}</td>
      <td data-l="רשימות ניגון" class="small">${u.role === 'admin' ? 'הכל' : esc(assigned(u.user_id).map((g) => gName[g]).filter(Boolean).join(', ')) || '<span class="warn">לא הוקצו</span>'}</td>
      <td data-l="מצב">${u.blocked ? '<span class="tag bad">חסום</span>' : '<span class="tag ok">פעיל</span>'}</td>
      <td>${u.role === 'admin' ? '' : h`<span class="row">
        <button data-a="edit">עריכה</button><button data-a="pass">איפוס סיסמה</button>
        <button data-a="block">${u.blocked ? 'ביטול חסימה' : 'חסימה'}</button><button class="icon danger" data-a="del" title="מחיקה">${ICON.trash}</button></span>`}</td></tr>`).join('')}
    </tbody></table></div>`;

  $('#addu').onclick = async () => { if (await userDialog(null)) { toast('המשתמש נוצר'); route(); } };
  $$('[data-u]').forEach((tr) => {
    const u = pq.data.find((x) => x.user_id === tr.dataset.u);
    if (u.role === 'admin') return;
    const act = async (body, okMsg) => { try { await callUsers(body); toast(okMsg); route(); } catch (e) { fail(e, 'משתמשים'); } };
    $('[data-a=edit]', tr).onclick = async () => { if (await userDialog(u)) { toast('נשמר'); route(); } };
    $('[data-a=pass]', tr).onclick = async () => {
      const f = await formDialog('איפוס סיסמה ל' + u.name, [{ name: 'password', label: 'סיסמה חדשה (8 תווים לפחות)', required: true, min: null }]);
      if (f) act({ action: 'password', user_id: u.user_id, password: f.password }, 'הסיסמה עודכנה');
    };
    $('[data-a=block]', tr).onclick = async () => {
      if (!u.blocked && !(await confirmBox(`לחסום את ${u.name}? הוא לא יוכל להיכנס.`))) return;
      act({ action: 'block', user_id: u.user_id, blocked: !u.blocked }, u.blocked ? 'החסימה בוטלה' : 'המשתמש נחסם');
    };
    $('[data-a=del]', tr).onclick = async () => {
      if (await confirmBox(`למחוק את המשתמש ${u.name}?`)) act({ action: 'delete', user_id: u.user_id }, 'המשתמש נמחק');
    };
  });
}

// ------------------------------------------------------------------ router
let statusTimer = null;
async function loadMe(session) {
  if (me && me.id === session.user.id) return me;
  const { data } = await db.from('profiles').select('*').eq('user_id', session.user.id).maybeSingle();
  me = { id: session.user.id, role: data ? data.role : 'none', name: data ? data.name : '', blocked: data ? data.blocked : false };
  if (me.role === 'admin') dropFiles([]); // files left over from an upload that failed offline
  return me;
}
async function route() {
  clearInterval(groupTimer); clearInterval(statusTimer);
  if (!db) return setupPage();
  const { data } = await db.auth.getSession();
  if (!data.session) { me = null; return loginPage(); }
  await loadMe(data.session);
  nav.hidden = false;
  const admin = me.role === 'admin';
  $$('#nav [data-admin]').forEach((a) => { a.hidden = !admin; });
  if (!admin && (me.role !== 'sales' || me.blocked)) {
    app.innerHTML = '<div class="card"><h1>אין גישה</h1><p>למשתמש הזה אין הרשאה למערכת. פנה למנהל המערכת.</p></div>';
    return;
  }
  let hash = location.hash || (admin ? '#/groups' : '#/now');
  // a sales manager only sees "מה מתנגן"; the server blocks the rest anyway
  if (!admin && !hash.startsWith('#/now')) { hash = '#/now'; history.replaceState(null, '', hash); }
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query || '');
  $$('#nav a').forEach((a) => a.classList.toggle('on', path.startsWith(a.getAttribute('href')) || (a.getAttribute('href') === '#/groups' && path.startsWith('#/group/'))));
  const m = /^#\/group\/([\w-]+)/.exec(path);
  try {
    if (path.startsWith('#/now')) await nowPage(params);
    else if (m) await groupPage(m[1]);
    else if (path.startsWith('#/bank')) await bankPage();
    else if (path.startsWith('#/users')) await usersPage();
    else if (path.startsWith('#/alerts')) await alertsPage();
    else if (path.startsWith('#/screens')) await screensPage();
    else if (path.startsWith('#/status')) {
      await statusPage(params);
      statusTimer = setInterval(() => { if (!document.querySelector('dialog[open]')) statusPage(params); }, 60000);
    }
    else await groupsPage();
  } catch (e) { fail(e); }
}

if (CFG.supabaseUrl && CFG.anonKey) {
  db = createClient(CFG.supabaseUrl, CFG.anonKey, { auth: { persistSession: true } });
}
document.getElementById('logout').onclick = async () => { await db.auth.signOut(); me = null; location.hash = ''; route(); };
window.addEventListener('hashchange', route);
route();
