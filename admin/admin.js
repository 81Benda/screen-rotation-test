// Admin pages for the screen rotation system (Hebrew, right to left).
// Runs in a modern browser (PC or phone) and talks to Supabase directly.
// Words: a "group" in the database is a "רשימת ניגון" (playlist) on screen. Every playlist
// has one screen size, and all previews of it are drawn at that size.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { scanFolder } from './smart.js';
import { makeVideo, makeImage, videoFormat, videoFps, VARIANT_QUALITY } from './compress.js';

// The admin pages' version, shown under the sidebar: raise it with every change, so it is easy
// to see that the browser loaded the new pages (Ctrl+F5 when it did not).
const ADMIN_VERSION = '1.36 · 25.12.2026';
const CFG = window.ROTATION_CONFIG || {};
const app = document.getElementById('app');
const nav = document.getElementById('nav');
document.getElementById('ver').textContent = 'גרסה ' + ADMIN_VERSION;
let db = null;
let me = null; // {id, role: 'admin'|'sales', name, blocked}
let shownFor; // the signed-in user id the page on screen was drawn for (null = login page)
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
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  upload: svg('<path d="M12 15V4M7 9l5-5 5 5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>'),
  send: svg('<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>'),
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'),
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
// Israel date and time to the minute: "2026-12-19 08:30".
const minIL = (ms = Date.now()) => dayIL(ms) + ' ' + new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms)).replace(/^24/, '00');
// A creative's start and end time ("08:30"); the database gives "08:30:00".
const hm = (t, dflt) => (t ? String(t).slice(0, 5) : dflt);
const startAt = (c) => (c.start_date ? c.start_date + ' ' + hm(c.start_time, '00:00') : null);
const endAt = (c) => (c.end_date ? c.end_date + ' ' + hm(c.end_time, '23:59') : null);
// On at this Israel minute: from start date + time to the end of end date + time's minute
// (same rule as isOn in player/player.js).
const isOn = (c, at) => !(startAt(c) && startAt(c) > at) && !(endAt(c) && endAt(c) < at);
const isOver = (c, at) => !!(endAt(c) && endAt(c) < at);
// Plays from or until an hour, not whole days.
const hasHours = (c) => hm(c.start_time, '00:00') !== '00:00' || hm(c.end_time, '23:59') !== '23:59';
// "19.12.2026" or "19.12.2026 08:30" when the time is not the default
const whenText = (d, t, dflt) => ilDate(d) + (hm(t, dflt) !== dflt ? ' ' + hm(t, dflt) : '');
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
// Any other shape gets the alert (PRD V0.8); 1% leaves room for rounding (1920x1088).
const MAX_DISTORTION = 0.01;
function distortion(m, g) {
  if (!sizeOf(g) || !m.width || !m.height || fitCss(g) !== 'fill') return 0;
  const a = m.width / m.height, b = g.width / g.height;
  return Math.max(a, b) / Math.min(a, b) - 1;
}
const distorted = (m, g) => distortion(m, g) > MAX_DISTORTION;
const pct = (x) => Math.round(x * 100) + '%';
// "יחס מידות שונה, הגרפיקה תיראה מעוותת (125%). מומלץ להעלות גרפיקה בגודל 2560×640" when the shapes differ.
const distortNote = (m, g) => (distorted(m, g) ? 'יחס מידות שונה, הגרפיקה תיראה מעוותת (' + pct(distortion(m, g)) + '). מומלץ להעלות גרפיקה בגודל ' + dimsText(g.width, g.height) : '');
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

// When the screen was last known to be connected: from Vnnox when we have its answer (PRD V0.17),
// otherwise from our player's heartbeat. Same rule as screen_last_ok in db/schema.sql.
const lastOk = (s) => (s.vnnox_checked_at ? (s.vnnox_online ? s.vnnox_checked_at : s.vnnox_last_online || s.last_seen) : s.last_seen);
function screenState(s) {
  if (s.vnnox_checked_at) {
    const age = Date.now() - new Date(s.vnnox_checked_at).getTime();
    const stale = age > 1800000 ? ' (נבדק לפני ' + fmtAgo(age) + ')' : '';
    if (s.vnnox_online) return { cls: 'ok', text: 'מחובר' + stale, off: null, src: 'Vnnox' };
    const t = lastOk(s);
    return { cls: 'bad', text: 'ללא תקשורת' + stale, off: t ? Date.now() - new Date(t).getTime() : null, src: 'Vnnox' };
  }
  if (!s.last_seen) return { cls: '', text: 'לא התחבר עדיין', off: null };
  const ago = Date.now() - new Date(s.last_seen).getTime();
  if (ago < 180000) return { cls: 'ok', text: 'מחובר', off: null };
  if (ago < 900000) return { cls: 'warn', text: 'לא דיווח ' + Math.round(ago / 60000) + ' דקות', off: ago };
  return { cls: 'bad', text: 'ללא תקשורת', off: ago };
}

async function confirmBox(text) { return window.confirm(text); }

// Screens that will not hear about a removal until they are back online: a screen with no
// connection keeps playing its local copy of the schedule.
const offlineScreens = (screens) => screens.filter((s) => screenState(s).cls === 'bad');
const offlineSince = (s) => (lastOk(s) ? 'מאז ' + fmtDateTime(lastOk(s)) : 'לא ידוע ממתי');
const offlineText = (s) => s.name + ' (ללא תקשורת ' + offlineSince(s) + ')';
const SCREEN_COLS = 'id,group_id,name,last_seen,vnnox_sn,vnnox_online,vnnox_last_online,vnnox_checked_at';

// Asks the Vnnox OpenAPI for the players' status (Edge Function vnnox-status), at most once a
// minute. Not set up yet (no keys, or the function is not deployed) = keep the heartbeat.
let vnnoxAt = 0, vnnoxOff = false;
// Every Vnnox player of the account (system admins), for picking a screen's serial number:
// {players, error}. error = why the list could not be loaded ('' when it was).
async function vnnoxPlayers() {
  if (vnnoxOff) return { players: [], error: 'החיבור ל-Vnnox לא מוגדר בשרת' };
  try {
    const { data, error } = await db.functions.invoke('vnnox-status', { body: { action: 'list' } });
    if (error) {
      const st = error.context && error.context.status;
      let msg = error.message;
      try { const b = await error.context.json(); if (b && b.error) msg = b.error; } catch (e) { /* no body */ }
      if (st === 501 || st === 404) vnnoxOff = true;
      console.warn('vnnox-status list', st, msg);
      return { players: [], error: msg + (st ? ' (' + st + ')' : '') };
    }
    const players = ((data && data.players) || []).slice().sort((x, y) => x.name.localeCompare(y.name, 'he'));
    return { players, error: players.length ? '' : 'אין נגנים בחשבון Vnnox' };
  } catch (e) { return { players: [], error: String((e && e.message) || e) }; }
}
async function refreshVnnox() {
  if (vnnoxOff || Date.now() - vnnoxAt < 60000) return;
  vnnoxAt = Date.now();
  try {
    const { error } = await db.functions.invoke('vnnox-status', { body: {} });
    if (error) {
      const st = error.context && error.context.status;
      if (st === 501 || st === 404) vnnoxOff = true;
      else console.warn('vnnox-status', error.message);
    }
  } catch (e) { console.warn('vnnox-status', e); }
}

// ------------------------------------------------------------------ live playlists (PRD V0.22)
// A live playlist plays on its screens as a native Vnnox program. The server (Edge Function
// vnnox-publish) sends every change to all its screens by itself, a minute after the last edit.
// What each screen has: {cls, text, busy}. null = nothing was sent to it.
const PUB_COLS = 'id,publish_id,publish_state,publish_progress,publish_error,publish_at,shot_url,shot_at';
function publishState(s) {
  if (!s.publish_state) return null;
  const at = fmtDateTime(s.publish_at);
  if (s.publish_state === 'waiting') return { cls: 'warn', text: 'אין למסך תקשורת. יתעדכן לבד כשיתחבר', busy: false };
  if (s.publish_state === 'failed') return { cls: 'bad', text: 'העדכון נכשל: ' + (s.publish_error || 'סיבה לא ידועה'), busy: false };
  if (s.publish_state === 'done') return { cls: 'ok', text: 'מתנגן, עודכן ב-' + at, busy: false };
  // reports from Vnnox can take 2 minutes; after 10 something is probably wrong
  const age = Date.now() - new Date(s.publish_at).getTime();
  if (age > 600000) return { cls: 'warn', text: 'נשלח ב-' + at + ', ועוד לא דווח שהקבצים ירדו', busy: false };
  return s.publish_state === 'downloading'
    ? { cls: 'warn', text: 'מוריד קבצים, ' + Math.round((s.publish_progress || 0) * 100) + '%', busy: true }
    : { cls: 'warn', text: 'נשלח, מחכה לדיווח מהמסך', busy: true };
}
// Vnnox keeps a picture of the screen for 2 hours.
const shotOf = (s) => (s.shot_url && Date.now() - new Date(s.shot_at).getTime() < 7000000 ? s.shot_url : '');
const durText = (sec) => (sec < 60 ? sec + ' שניות' : Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') + ' דקות');

// Making a playlist live, once: true = go ahead.
function liveDialog(group, screens, check) {
  const row = (s) => { const st = screenState(s); return h`<div class="pick-row ${s.vnnox_sn ? '' : 'off'}"><span class="dot ${st.cls}"></span>
    <span><b>${esc(s.name)}</b> <span class="meta">${s.vnnox_sn ? esc([s.vnnox_name, st.text].filter(Boolean).join(' · ')) : 'לא מקושר לנגן ב-Vnnox, ולכן לא יקבל. מקשרים ב"עריכה" של המסך'}</span></span></div>`; };
  const n = screens.filter((s) => s.vnnox_sn).length;
  return openDialog(h`<h2 style="margin:0">הפעלת "${esc(group.name)}" במסכים</h2>
    <p class="small">עושים את זה פעם אחת. מכאן כל שינוי ברשימה מגיע לבד לכל המסכים שמשויכים אליה, תוך 2-3 דקות.</p>
    <div class="picklist">${screens.map(row).join('')}</div>
    <p class="small muted">${check.pages} הצגות${check.loops > 1 ? ' ב-' + check.loops + ' סבבים' : ''}, ${durText(check.seconds)}, ואז מההתחלה.</p>
    ${check.shortened ? '<div class="tag warn">הרוטציה המלאה ארוכה מדי לתוכנית אחת, ולכן היא קוצרה. כל התכנים יתנגנו, אבל לא בדיוק באותו מספר פעמים.</div>' : ''}
    <p class="small"><b>ההפעלה מחליפה את מה שמתנגן עכשיו במסכים האלה,</b> גם תוכנית שהוגדרה ידנית ב-Vnnox. מסך בלי תקשורת יקבל את הרשימה כשיתחבר.</p>
    <div class="row"><button class="primary" data-a="ok" ${n ? '' : 'disabled'}>הפעלה ב${n === 1 ? 'מסך אחד' : '-' + n + ' מסכים'}</button><button data-a="cancel">ביטול</button></div>`, (d, done) => {
    $('[data-a=ok]', d).onclick = () => done(true);
    $('[data-a=cancel]', d).onclick = () => done(null);
  });
}
// Asked before screens join a live playlist, because it replaces what they play.
const joinLive = (group, n) => !group.live || confirmBox(`הרשימה "${group.name}" פעילה. תוך 2-3 דקות היא תחליף את מה שמתנגן עכשיו ב${n === 1 ? 'מסך הזה' : '-' + n + ' המסכים האלה'}, גם תוכנית שהוגדרה ידנית ב-Vnnox. להמשיך?`);

// After a change to playlists (PRD 4.1.4): if any of their screens has no connection, a popup
// lists them, with sending a WhatsApp message "screen X has no connection" to the numbers in
// "התראות". The same screens are not shown again for 10 minutes. Changes made one after the
// other are gathered into one popup.
const offlineShown = new Map();
let changedGroups = new Set(), changedTimer = null;
function playlistChanged(groupIds) {
  if (!me || me.role !== 'admin') return;
  (groupIds || []).filter(Boolean).forEach((g) => changedGroups.add(g));
  clearTimeout(changedTimer);
  changedTimer = setTimeout(showOfflineAfterChange, 1200);
}
async function showOfflineAfterChange() {
  const ids = [...changedGroups];
  changedGroups = new Set();
  if (!ids.length) return;
  await refreshVnnox();
  const [scq, gq] = await Promise.all([db.from('screens').select(SCREEN_COLS).in('group_id', ids).order('name'), db.from('groups').select('id,name').in('id', ids)]);
  if (scq.error || gq.error) return;
  const gName = Object.fromEntries(gq.data.map((g) => [g.id, g.name]));
  const now = Date.now();
  const off = offlineScreens(scq.data);
  const key = off.map((x) => x.id).sort().join(',');
  if (!off.length || now - (offlineShown.get(key) || 0) < 600000) return;
  offlineShown.set(key, now);
  await offlineDialog(off, gName);
}
async function offlineDialog(off, gName) {
  const inner = h`<form method="dialog"><h2 style="margin:0">${off.length === 1 ? 'מסך ללא תקשורת' : off.length + ' מסכים ללא תקשורת'}</h2>
    <div class="small muted">השינוי יגיע אליהם רק כשיחזרו לרשת. עד אז הם ממשיכים לנגן את התוכן הקודם.</div>
    <div class="dlist">${off.map((x) => h`<label class="drow"><input type="checkbox" data-id="${x.id}" checked>
      <span><b>${esc(x.name)}</b>${x.vnnox_sn ? h` <span class="meta" dir="ltr">${esc(x.vnnox_sn)}</span>` : ''}
      <span class="meta" style="display:block">${esc(gName[x.group_id] || '')} · ללא תקשורת ${esc(offlineSince(x))}</span></span></label>`).join('')}</div>
    <div class="small" data-res></div>
    <div class="row"><button class="primary" value="send" data-send>שליחת וואטסאפ</button><button value="cancel" formnovalidate>סגירה</button></div></form>`;
  await openDialog(inner, (d, done) => {
    const btn = $('[data-send]', d), res = $('[data-res]', d);
    const count = () => { const n = $$('[data-id]:checked', d).length; btn.disabled = !n; btn.textContent = 'שליחת וואטסאפ' + (off.length > 1 ? ' (' + n + ')' : ''); };
    $$('[data-id]', d).forEach((cb) => { cb.onchange = count; });
    count();
    $('form', d).onsubmit = async (e) => {
      if (!e.submitter || e.submitter.value !== 'send') return;
      e.preventDefault();
      btn.disabled = true; res.className = 'small'; res.textContent = 'שולח...';
      try {
        const r = await callFunction('whatsapp-send', { screen_ids: $$('[data-id]:checked', d).map((cb) => cb.dataset.id) });
        const bad = (r.results || []).filter((x) => !x.ok);
        res.className = 'small ' + (bad.length ? 'bad' : 'ok');
        res.textContent = `נשלחו ${r.sent} הודעות` + (bad.length ? `, ${bad.length} נכשלו: ${bad.slice(0, 3).map((x) => x.screen + ' → ' + x.to + ': ' + x.error).join(' · ')}` : '');
        if (!bad.length) setTimeout(() => done(true), 1500);
      } catch (err) { res.className = 'small bad'; res.textContent = 'השליחה נכשלה: ' + err.message; }
      btn.disabled = false;
    };
  }, 'wide');
}
const OFFLINE_WARN = 'במסכים האלה הגרפיקה תמשיך לרוץ עד שיחזרו לרשת';

// A small form dialog. fields: [{name,label,type,value,options,min,max,required}]
function formDialog(title, fields, okText = 'שמירה', intro = '') {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = h`<form method="dialog"><h2 style="margin:0">${esc(title)}</h2>${intro ? h`<div class="small muted">${intro}</div>` : ''}
      ${fields.map((f) => f.type === 'select'
        ? h`<label class="f">${esc(f.label)}<select name="${f.name}">${f.options.map(([v, l]) => h`<option value="${esc(v)}" ${String(v) === String(f.value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
        : f.type === 'picker'
        // a list to pick from, with a search box above it (f.options: [[value, label]])
        ? h`<div class="f pickf">${esc(f.label)}<input type="search" data-pick-search="${f.name}" placeholder="${esc(f.placeholder || 'חיפוש')}" autocomplete="off">
            <select name="${f.name}" size="8" data-pick="${f.name}" dir="auto">${f.options.map(([v, l]) => h`<option value="${esc(v)}" ${String(v) === String(f.value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>${f.note ? h`<span class="small muted" data-pick-count="${f.name}" data-all="${esc(f.note)}">${f.note}</span>` : ''}</div>`
        : h`<label class="f">${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.min != null ? 'min="' + f.min + '"' : ''} ${f.max != null ? 'max="' + f.max + '"' : ''} ${f.required ? 'required' : ''} ${f.placeholder ? 'placeholder="' + esc(f.placeholder) + '"' : ''} ${f.dir ? 'dir="' + f.dir + '"' : ''}>${f.note ? h`<span class="small muted">${f.note}</span>` : ''}</label>`).join('')}
      <div class="row"><button class="primary" value="ok">${esc(okText)}</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
    document.body.appendChild(d);
    $$('[data-pick-search]', d).forEach((inp) => {
      const sel = $('[data-pick="' + inp.dataset.pickSearch + '"]', d);
      // the list holds only the matching options (Safari ignores hidden options in a list)
      const all = Array.from(sel.options);
      const count = $('[data-pick-count="' + inp.dataset.pickSearch + '"]', d);
      inp.oninput = () => {
        const q = inp.value.trim().toLowerCase();
        const keep = sel.value;
        const hits = all.filter((o) => !q || !o.value || o.text.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
        sel.replaceChildren(...hits);
        const still = hits.find((o) => o.value === keep);
        const first = hits.find((o) => o.value);
        if (still && (keep || !q || !first)) still.selected = true;
        else if (first) first.selected = true;
        if (count) count.textContent = q ? (hits.length - 1) + ' נמצאו מתוך ' + (all.length - 1) : count.dataset.all;
      };
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') e.preventDefault();
        if (e.key === 'ArrowDown') { e.preventDefault(); sel.focus(); }
      };
    });
    d.addEventListener('close', () => {
      const out = d.returnValue === 'ok' ? Object.fromEntries(new FormData(d.querySelector('form'))) : null;
      d.remove(); resolve(out);
    });
    d.showModal();
    const picked = $('[data-pick] option:checked', d);
    if (picked && picked.value) picked.scrollIntoView({ block: 'nearest' });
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

// The exclusive creatives on air at this Israel minute. While there are any, in any slot, only
// they play on the playlist's screens.
const exclusiveOn = (slots, creatives, at) => creatives.filter((c) => c.exclusive && c.enabled && isOn(c, at) && slots.some((s) => s.enabled && s.id === c.slot_id));

function planner(group, slots, creatives) {
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  const ms = (c) => Math.max(1000, Math.round(playSecs(c, group) * 1000));
  const choice = (a, loop) => (a.list.length === 1 ? 0 : a.seq ? a.seq[loop % a.seq.length] : loop % a.list.length);
  const byKey = {}, byMin = {};
  function cycle(at) {
    if (byMin[at]) return byMin[at];
    const act = [];
    const only = exclusiveOn(slots, creatives, at).length > 0; // then only exclusive creatives play
    for (const s of slots) {
      if (!s.enabled) continue;
      const list = creatives.filter((c) => c.slot_id === s.id && c.enabled && isOn(c, at) && (c.exclusive || !only))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1));
      if (list.length) act.push({ slot: s, list, seq: s.rotation === 'weighted' ? weightedSeq(list) : null });
    }
    const key = act.map((a) => a.list.map((c) => c.id).join(',')).join('|');
    if (byKey[key]) return (byMin[at] = byKey[key]);
    let P = 1, D = 0;
    const starts = [0];
    for (const a of act) { const L = a.seq ? a.seq.length : a.list.length; P = Math.min(2000, (P / gcd(P, L)) * L); }
    if (act.length) for (let k = 0; k < P; k++) { for (const a of act) D += ms(a.list[choice(a, k)]); starts.push(D); }
    return (byMin[at] = byKey[key] = { act, P, D, starts });
  }
  return (t) => {
    const cyc = cycle(minIL(t));
    if (!cyc.act.length) return null;
    const g = Math.floor(t / cyc.D), r = t - g * cyc.D;
    let lo = 0, hi = cyc.P - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cyc.starts[mid] <= r) lo = mid; else hi = mid - 1; }
    let st = g * cyc.D + cyc.starts[lo];
    for (let pos = 0; pos < cyc.act.length; pos++) {
      const a = cyc.act[pos], c = a.list[choice(a, lo)], d = ms(c);
      if (t < st + d || pos === cyc.act.length - 1) return { start: st, end: st + d, n: cyc.act.length, pos, loop: lo, loopMs: cyc.starts[lo + 1] - cyc.starts[lo], slot: a.slot, creative: c,
        // every active slot, with all the creatives in its rotation at this time
        loopSlots: cyc.act.map((x) => ({ slot: x.slot, list: x.list })) };
      st += d;
    }
    return null;
  };
}

// ------------------------------------------------------------------ media: probe and upload to the bank
// Only these can play on the screens (PRD 4.5): JPG and PNG images, MP4 videos.
const ACCEPT = 'image/jpeg,image/png,video/mp4,.jpg,.jpeg,.png,.mp4';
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
    v.onerror = () => finish(new Error('הדפדפן לא מצליח לקרוא את הסרטון. צריך MP4 (H.264)'));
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
  const isVideo = file.type === 'video/mp4' || /\.mp4$/i.test(file.name);
  const isImage = /^image\/(jpeg|png)$/.test(file.type) || /\.(jpe?g|png)$/i.test(file.name);
  if (!isVideo && !isImage) {
    throw new Error(/^video\//.test(file.type) || /\.(mov|m4v|webm|avi|mkv|wmv)$/i.test(file.name)
      ? 'רק סרטוני MP4 מתנגנים במסכים. ' + file.name + ' לא הועלה'
      : 'סוג קובץ לא נתמך: ' + file.name + '. אפשר JPG, PNG או MP4');
  }
  const info = isVideo ? await probeVideo(file) : await probeImage(file);
  if (isVideo) { info.fps = await videoFps(file); info.format = await videoFormat(file); info.size = file.size; }
  return { ...info, isVideo };
}

// Puts the original file in the bank (storage + media row) and returns the media row. What
// the screens play is made from it for each playlist size (ensureVariant). owner: {client_id,
// folder_id} when it goes into a client's bank.
async function storeMedia(file, info, onStep, owner = {}) {
  const isVideo = info.isVideo;
  const id = uuid();
  const ext = isVideo ? 'mp4' : (file.name.split('.').pop() || 'jpg').toLowerCase();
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
    name: baseName(file.name), kind: isVideo ? 'video' : 'image', file_path: path, poster_path: posterPath,
    width: info.width, height: info.height, duration: isVideo ? info.duration : null, size_bytes: file.size, ...owner,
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

// ---- the file the screens of a playlist play (PRD 4.1.2 ו, 4.5)
// One per graphic and playlist size and fit, shared by playlists of the same size and fit:
// images drawn at exactly the playlist's size, videos in its shape and size (up to 30 fps, no
// sound). Made in this browser; src = the original file when it is at hand.
const variantFit = (g) => ({ width: g.width, height: g.height, fit: fitCss(g) });
const isAdapted = (v, g) => !!(v && sizeOf(g) && v.width === g.width && v.height === g.height && v.fit === fitCss(g));
// A video file from before full quality (compress.js). It plays, but a better one can be made.
const isLowQuality = (kind, v) => kind === 'video' && !!v && v.quality < VARIANT_QUALITY;
async function ensureVariant(m, g, onStep, src = null) {
  if (!sizeOf(g)) throw new Error('לרשימה "' + g.name + '" אין גודל מסך');
  const t = variantFit(g);
  const find = () => db.from('media_variants').select('*').eq('media_id', m.id).eq('width', t.width).eq('height', t.height).eq('fit', t.fit)
    .gte('quality', m.kind === 'video' ? VARIANT_QUALITY : 1).order('quality', { ascending: false }).limit(1).maybeSingle();
  let q = await find();
  if (q.error) throw q.error;
  if (q.data) return q.data;
  let file = src && src.file, info = src && src.info;
  if (!file) {
    onStep('מוריד את ' + m.name + ' מהבנק');
    const res = await fetch(mediaUrl(m.file_path));
    if (!res.ok) throw new Error('הורדה מהבנק נכשלה (' + res.status + ')');
    file = new File([await res.blob()], m.name + (m.kind === 'video' ? '.mp4' : '.' + (m.file_path.split('.').pop() || 'jpg')), { type: res.headers.get('content-type') || '' });
    info = { width: m.width, height: m.height, duration: m.duration, size: file.size };
    if (m.kind === 'video') { info.fps = await videoFps(file); info.format = await videoFormat(file); }
  }
  const label = m.name + ' ל-' + dimsText(t.width, t.height);
  let out = null, row = { media_id: m.id, ...t, quality: VARIANT_QUALITY, poster_path: null };
  if (m.kind === 'video') {
    try { out = await makeVideo(file, info, t, (s) => onStep(s + ' · ' + label)); } catch (e) { throw new Error('הכנת הסרטון נכשלה: ' + ((e && e.message) || e)); }
    const pi = await probeVideo(out);
    Object.assign(row, { file_width: pi.width, file_height: pi.height, duration: pi.duration, size_bytes: out.size });
  } else {
    onStep('מתאים את ' + label);
    out = await makeImage(file, info, t);
    if (!out) Object.assign(row, { file_path: m.file_path, file_width: t.width, file_height: t.height, size_bytes: m.size_bytes });
    else Object.assign(row, { file_width: t.width, file_height: t.height, size_bytes: out.size });
  }
  if (out) {
    row.file_path = `bank/${uuid()}.${m.kind === 'video' ? 'mp4' : out.type === 'image/png' ? 'png' : 'jpg'}`;
    onStep('מעלה ' + label + ' (' + fmtSize(out.size) + ')');
    const up = await db.storage.from('media').upload(row.file_path, out, { contentType: out.type, upsert: false, cacheControl: '31536000' });
    if (up.error) { await dropFiles([row.file_path]); throw up.error; }
  }
  const ins = await db.from('media_variants').insert(row).select().single();
  if (ins.error) {
    if (out) await dropFiles([row.file_path]);
    if (ins.error.code === '23505') { q = await find(); if (!q.error && q.data) return q.data; } // made meanwhile in another tab
    throw ins.error;
  }
  return ins.data;
}
// The variants of these graphics for every playlist in targets: Map "mediaId|groupId" -> variant.
async function variantsFor(items, groups, onStep, srcs = {}) {
  const out = new Map();
  for (const m of items) for (const g of groups) out.set(m.id + '|' + g.id, await ensureVariant(m, g, onStep, srcs[m.id]));
  return out;
}

// Creatives that point at bank files and the file made for their playlist. The database copies
// the file fields.
function creativeRows(items, slotId, group, settings, variants, links) {
  return items.map((m) => ({ slot_id: slotId, media_id: m.id, variant_id: variants.get(m.id + '|' + group.id).id,
    link_id: links[m.id] || null, name: m.name, kind: m.kind, file_path: m.file_path, ...settings }));
}

// ------------------------------------------------------------------ assign to playlists (upload and bank)
// Choose playlists, a slot in each (or a new one), and the settings that apply to all of them.
// items: [{name,width,height,src}]. Returns {targets:[{group,slot}], settings} or null.
// only: {groupId, slotId}: upload or bank pick from a slot, to that playlist alone (PRD 4.1.2 א).
// client: only this client's playlists.
async function assignDialog(items, title, { allowEmpty = false, okText = 'שיבוץ', only = null, client = null } = {}) {
  const [gq, sq] = await Promise.all([db.from('groups').select('*').order('name'), db.from('slots').select('id,group_id,position,label').order('position')]);
  if (fail(gq.error || sq.error, 'טעינה')) return null;
  const groups = only ? gq.data.filter((g) => g.id === only.groupId) : client ? gq.data.filter((g) => g.client_id === client.id) : gq.data, slots = sq.data;
  const known = items.filter((m) => m.width && m.height);
  // Another shape is allowed, but loud: the worst graphic, drawn the way this playlist will show it.
  const fitTag = (g, known, off) => {
    const bad = known.filter((m) => distorted(m, g)).sort((a, b) => distortion(b, g) - distortion(a, g));
    const base = (off === known.length ? 'גודל שונה' : off + ' בגודל שונה') + ': יותאם ל-' + dims(g.width, g.height) + ' (' + FIT_SHORT[fitCss(g)] + ')';
    if (!bad.length) return h`<span class="tag">${base}</span>`;
    return h`<span class="tag bad">לא מתאים${bad.length > 1 ? ' (' + bad.length + ')' : ''}: ${esc(distortNote(bad[0], g))}</span>
      ${bad[0].src ? h`<span class="distort-preview">${frame(g, bad[0].src, 120, 60)}<span class="meta">כך זה ייראה</span></span>` : ''}`;
  };
  const inner = h`<form method="dialog"><h2 style="margin:0">${esc(title)}</h2>
    <div class="small muted">${items.length === 1 ? esc(items[0].name) : items.length + ' גרפיקות: ' + esc(items.slice(0, 3).map((m) => m.name).join(', ')) + (items.length > 3 ? '...' : '')}${known.length === 1 && items.length === 1 ? ' · ' + dims(known[0].width, known[0].height) : ''}</div>
    <div class="label">${only ? 'רשימת הניגון' : 'לאילו רשימות ניגון' + (allowEmpty ? ' (אפשר גם לא לבחור, ואז הקבצים רק נשמרים בבנק)' : '')}</div>
    <div class="pl-list">${groups.map((g) => {
      const off = known.filter((m) => !sameSize(m, g)).length;
      const gs = slots.filter((s) => s.group_id === g.id);
      return h`<div class="pl-row" data-g="${g.id}">
        <label class="row nowrap"><input type="checkbox" data-pick ${only ? 'checked disabled' : ''}><b class="name">${esc(g.name)}</b>${sizeChip(g)}</label>
        ${off && sizeOf(g) ? fitTag(g, known, off) : ''}
        <select data-slot disabled>${gs.map((s, i) => h`<option value="${s.id}">סלוט ${i + 1}${s.label ? ': ' + esc(s.label) : ''}</option>`).join('')}<option value="new" ${gs.length ? '' : 'selected'}>+ סלוט חדש</option></select>
      </div>`;
    }).join('') || '<div class="muted">אין עדיין רשימות ניגון.</div>'}</div>
    ${only ? '' : '<div class="small muted">שיבוץ ליותר מרשימה אחת הוא <b>שיבוץ משותף</b>: שינוי תאריכים, זמן ניגון או משקל, והסרה, יחולו על כל הרשימות. אפשר לנתק אותו אחר כך.</div>'}
    <div class="label">הגדרות${only ? '' : ' (חלות על כל הרשימות שנבחרו)'}</div>
    <div class="fields two">
      <label>מתאריך<input type="date" name="start_date"></label>
      <label>עד תאריך<input type="date" name="end_date"></label>
      <label>משעה<input type="time" name="start_time" value="00:00"></label>
      <label>עד שעה<input type="time" name="end_time" value="23:59"></label>
      <label>זמן ניגון (שניות)<input type="number" name="play_seconds" min="1" max="600" step="0.5" placeholder="תמונה: ברירת מחדל, סרטון: אורכו"></label>
      <label>משקל (בסלוט לפי משקלים)<input type="number" name="weight" min="1" max="100" value="1"></label>
    </div>
    <div class="small bad" data-err></div>
    <div class="row"><button class="primary" value="ok">${esc(okText)}</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
  return openDialog(inner, (d, done) => {
    $$('.pl-row', d).forEach((row) => {
      const cb = $('[data-pick]', row), sel = $('[data-slot]', row);
      cb.onchange = () => { sel.disabled = !cb.checked; row.classList.toggle('on', cb.checked); };
      if (only) { cb.onchange(); if (only.slotId) sel.value = only.slotId; }
    });
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      const targets = $$('.pl-row', d).filter((r) => $('[data-pick]', r).checked)
        .map((r) => ({ group: groups.find((g) => g.id === r.dataset.g), slot: $('[data-slot]', r).value }));
      const err = (t) => { $('[data-err]', d).textContent = t; };
      if (!targets.length && !allowEmpty) return err('בחר לפחות רשימת ניגון אחת');
      if (targets.some((t) => !sizeOf(t.group))) return err('לרשימה "' + targets.find((t) => !sizeOf(t.group)).group.name + '" אין גודל מסך. קבע אותו בהגדרות הרשימה');
      const st = f.start_time || '00:00', et = f.end_time || '23:59';
      if (f.start_date && f.end_date && f.end_date + ' ' + et < f.start_date + ' ' + st) return err('זמן הסיום לפני זמן ההתחלה');
      const ps = f.play_seconds === '' ? null : Math.max(1, Math.min(600, Math.round(parseFloat(f.play_seconds) * 10) / 10 || 10));
      done({ targets, settings: { start_date: f.start_date || null, end_date: f.end_date || null, start_time: st, end_time: et, play_seconds: ps, weight: Math.max(1, Math.min(100, parseInt(f.weight, 10) || 1)) } });
    };
  }, 'wide');
}

// Creates the creatives (and new slots) chosen in assignDialog, each pointing at the file made
// for its playlist. shared: one shared assignment per graphic when there are 2 or more targets.
// Returns how many were made.
async function applyAssign(items, res, variants, { shared = false, label = items.length === 1 ? items[0].name : '' } = {}) {
  const links = {};
  if (shared && res.targets.length > 1) items.forEach((m) => { links[m.id] = uuid(); });
  let n = 0;
  for (const t of res.targets) {
    let slotId = t.slot;
    if (slotId === 'new') {
      const mx = await db.from('slots').select('position').eq('group_id', t.group.id).order('position', { ascending: false }).limit(1);
      if (mx.error) throw mx.error;
      const pos = mx.data.length ? mx.data[0].position + 1 : 1;
      const ins = await db.from('slots').insert({ group_id: t.group.id, position: pos, label }).select('id').single();
      if (ins.error) throw ins.error;
      slotId = ins.data.id;
      t.slot = slotId; // the next file, or a retry, goes to this same new slot
    }
    const { error } = await db.from('creatives').insert(creativeRows(items, slotId, t.group, res.settings, variants, links));
    if (error) throw error;
    n += items.length;
  }
  playlistChanged(res.targets.map((t) => t.group.id));
  return n;
}

// Upload files to the bank and, optionally, to playlists: each file goes to the bank, then
// a file is made for each playlist size, then it is assigned. A file that fails at any step is
// not assigned and is listed with "נסה שוב". only: {groupId, slotId} = from a slot, to that
// playlist alone; otherwise several playlists make a shared assignment. bankOnly: straight to
// the bank, without asking about playlists. client, owner: from a client's bank (assignDialog, storeMedia).
async function uploadToPlaylists(files, onStep, only = null, { bankOnly = false, client = null, owner = {} } = {}) {
  const probed = [];
  for (const file of Array.from(files || [])) {
    try { onStep('בודק ' + file.name); probed.push({ file, info: await probeFile(file) }); } catch (e) { fail(e, file.name); }
  }
  onStep('');
  if (!probed.length) return 0;
  const previews = bankOnly ? [] : probed.map((p) => { const b = p.file.type.startsWith('image/') ? p.file : p.info.poster; return b ? URL.createObjectURL(b) : ''; });
  const res = bankOnly ? { targets: [] } : await assignDialog(probed.map((p, i) => ({ name: baseName(p.file.name), width: p.info.width, height: p.info.height, src: previews[i] })), 'העלאה ושיבוץ', { allowEmpty: !only, okText: 'העלאה', only, client });
  previews.forEach((u) => u && URL.revokeObjectURL(u));
  if (!res) return 0;
  const groups = res.targets.map((t) => t.group);
  const label = probed.length === 1 ? baseName(probed[0].file.name) : '';
  const done = [], failed = [];
  // one file, all the way: bank, playlist files, assignment. p.media stays set on a retry.
  const processOne = async (p, step) => {
    if (!p.media) p.media = await storeMedia(p.file, p.info, step, owner);
    if (!groups.length) return;
    const variants = await variantsFor([p.media], groups, step, { [p.media.id]: { file: p.file, info: p.info } });
    await applyAssign([p.media], res, variants, { shared: !only, label });
  };
  for (const p of probed) {
    try { await processOne(p, onStep); done.push(p.media); } catch (e) { failed.push({ ...p, error: e }); }
  }
  onStep('');
  let n = done.length;
  if (failed.length) n += await failedUploads(failed, processOne, onStep, done.length, !groups.length);
  const notes = [...new Set(done.flatMap((m) => groups.map((g) => distortNote(m, g) || fitNote(m, g)).filter(Boolean)))];
  const loud = done.some((m) => groups.some((g) => distorted(m, g)));
  if (done.length) toast(`נשמרו ${done.length} קבצים בבנק${groups.length ? ` ושובצו ב-${groups.length} רשימות ניגון${!only && groups.length > 1 ? ' (שיבוץ משותף)' : ''}` : ''}${notes.length ? '. ' + notes.join(' · ') : ''}`, loud ? 10000 : notes.length ? 7000 : 4000);
  return n;
}

// Files that did not upload, or whose playlist file could not be made: each with its error and
// "נסה שוב", which goes on from where that file stopped, to the same playlists, slots and
// settings. The other files are already saved. bankOnly: no playlists were chosen.
// Resolves to how many were saved on retry.
function failedUploads(failed, processOne, onStep, okCount, bankOnly = false) {
  const verb = bankOnly ? ['הועלה', 'הועלו'] : ['שובץ', 'שובצו'];
  const msg = (e) => (e && e.message) || String(e);
  const inner = h`<form method="dialog"><h2 style="margin:0">${failed.length === 1 ? 'קובץ אחד לא ' + verb[0] : failed.length + ' קבצים לא ' + verb[1]}</h2>
    <div class="small muted">${okCount ? okCount + ' קבצים אחרים נשמרו. ' : ''}הקבצים האלה לא ${verb[1]}${!bankOnly && failed.some((f) => !f.media) ? ', ומה שלא הועלה לא נכנס לבנק' : ''}.</div>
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
          await processOne(f, step);
          saved++;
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
  // in a client's playlist: the client's own graphics first
  const own = group.client_id ? mq.data.filter((m) => m.client_id === group.client_id) : mq.data;
  let all = own;
  const inner = h`<form method="dialog"><h2 style="margin:0">בחירה מהבנק</h2>
    <div class="small muted">כך זה ייראה ב"${esc(group.name)}" (${dims(group.width, group.height)}, ${FIT_SHORT[fitCss(group)]})</div>
    <input type="search" data-q placeholder="חיפוש לפי שם">
    ${group.client_id ? '<label class="row small"><input type="checkbox" data-wide> להציג גם גרפיקות שלא שייכות ללקוח</label>' : ''}
    <div class="picker" data-list></div>
    <div class="row"><button class="primary" value="ok">הוספה לסלוט</button><button value="cancel" formnovalidate>ביטול</button><span class="small muted" data-n></span></div></form>`;
  return openDialog(inner, (d, done) => {
    const chosen = new Set();
    const draw = () => {
      const q = $('[data-q]', d).value.trim().toLowerCase();
      $('[data-list]', d).innerHTML = all.filter((m) => !q || m.name.toLowerCase().includes(q)).map((m) => h`<label class="pick ${chosen.has(m.id) ? 'on' : ''}" data-m="${m.id}">
        <input type="checkbox" ${chosen.has(m.id) ? 'checked' : ''}>${frame(group, thumbOf(m), 150, 110)}
        <span class="name small">${esc(m.name)}</span><span class="meta">${dims(m.width, m.height)}${sameSize(m, group) ? '' : distorted(m, group) ? ' · <span class="bad">יחס מידות שונה</span>' : ' · יותאם'}</span></label>`).join('') || '<div class="muted">אין גרפיקות.</div>';
      $$('[data-m]', d).forEach((el) => {
        $('input', el).onchange = (e) => { e.target.checked ? chosen.add(el.dataset.m) : chosen.delete(el.dataset.m); el.classList.toggle('on', e.target.checked); $('[data-n]', d).textContent = chosen.size ? 'נבחרו ' + chosen.size : ''; };
      });
    };
    $('[data-q]', d).oninput = draw;
    if ($('[data-wide]', d)) $('[data-wide]', d).onchange = (e) => { all = e.target.checked ? mq.data : own; draw(); };
    draw();
    $('form', d).onsubmit = (e) => {
      if (e.submitter && e.submitter.value !== 'ok') return;
      e.preventDefault();
      if (!chosen.size) return;
      done(mq.data.filter((m) => chosen.has(m.id)));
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
    const { data, error } = await db.auth.signInWithPassword({ email: loginEmail(f.email), password: f.password });
    if (error) $('#lerr').textContent = 'הכניסה נכשלה: ' + error.message;
    else { shownFor = data.user.id; route(); }
  };
}

// All tabs of a browser share one sign-in. When it ends or changes in another tab, a page left
// open here would keep its buttons and every action would fail, so it is drawn again.
function followSignIn() {
  db.auth.onAuthStateChange((event, session) => {
    // not inside the callback: supabase-js holds its session lock while it runs
    setTimeout(() => {
      const uid = session ? session.user.id : null;
      if (shownFor === undefined || uid === shownFor) return;
      signInChanged();
    }, 0);
  });
}
function signInChanged() {
  $$('dialog[open]', document).forEach((d) => d.close());
  return route();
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

// Deletes a playlist with its slots and creatives. Its screens stay in the system with no
// playlist (db v12), and the graphics stay in the bank. Nothing is sent to the players, so they
// go on playing what they have. Resolves to true when it was deleted.
async function deletePlaylist(group) {
  const [scq, slq] = await Promise.all([
    db.from('screens').select('id,name').eq('group_id', group.id).order('name'),
    db.from('slots').select('id,creatives(id)').eq('group_id', group.id),
  ]);
  if (fail(scq.error || slq.error, 'טעינה')) return false;
  const screens = scq.data, slots = slq.data.length, creatives = slq.data.reduce((n, x) => n + x.creatives.length, 0);
  const count = (n, one, many) => (n === 1 ? one : n + ' ' + many);
  const goes = [slots && count(slots, 'סלוט אחד', 'סלוטים'), creatives && count(creatives, 'קריאייטיב אחד', 'קריאייטיבים')].filter(Boolean);
  const yes = await openDialog(h`<form method="dialog"><h2 style="margin:0">מחיקת "${esc(group.name)}"</h2>
    <div class="small">${goes.length ? 'יחד עם הרשימה יימחקו: ' + goes.join(', ') + '.' : 'אין ברשימה תוכן.'} אי אפשר לשחזר. הגרפיקות נשארות בבנק.</div>
    ${screens.length ? h`<div class="small"><b>${screens.length === 1 ? 'הנגן הזה לא נמחק, רק השיוך שלו לרשימה מתבטל:' : 'הנגנים האלה לא נמחקים, רק השיוך שלהם לרשימה מתבטל:'}</b></div>
      <div class="picklist">${screens.map((s) => h`<div class="pick-row"><b>${esc(s.name)}</b></div>`).join('')}</div>
      <div class="small muted">עד שישויכו לרשימה אחרת, בדף "נגנים", הם ימשיכו להציג את התוכן האחרון שקיבלו.</div>` : ''}
    <div class="row"><button type="button" class="primary danger-bg" data-a="ok">מחיקת הרשימה</button><button value="cancel" autofocus>ביטול</button></div></form>`, (d, done) => {
    $('[data-a=ok]', d).onclick = () => done(true);
  });
  if (!yes) return false;
  if (screens.length) {
    // First, and by itself: in a database before v12 this fails, and nothing is deleted.
    // There, deleting the playlist would delete its screens too.
    const { error } = await db.from('screens').update({ group_id: null, publish_id: null, publish_state: null, publish_progress: null, publish_error: null }).eq('group_id', group.id);
    if (fail(error && error.code === '23502' ? new Error('צריך קודם להתקין את עדכון מסד הנתונים (גרסה 12). שום דבר לא נמחק') : error, 'ביטול שיוך')) return false;
  }
  const { error } = await db.from('groups').delete().eq('id', group.id);
  if (fail(error, 'מחיקה')) return false;
  toast(`הרשימה "${group.name}" נמחקה` + (screens.length ? '. ' + (screens.length === 1 ? 'הנגן שלה לא משויך עכשיו' : 'הנגנים שלה לא משויכים עכשיו') : ''), 5000);
  return true;
}

async function groupsPage() {
  const [g, s, sl, c] = await Promise.all([
    db.from('groups').select('*').order('name'),
    db.from('screens').select('id,group_id,last_seen'),
    db.from('slots').select('id,group_id,enabled'),
    db.from('creatives').select('id,slot_id,enabled,end_date,end_time'),
  ]);
  if (fail(g.error || s.error || sl.error || c.error, 'טעינה')) return;
  const nowAt = minIL();
  app.innerHTML = h`<div class="hero"><div><h1>רשימות ניגון</h1>
      <div class="muted small">רשימת ניגון היא כמה מסכים באותו גודל שמציגים את אותו סבב באותו רגע, למשל כל הטוטמים במתחם אחד.</div></div>
      <span class="spacer"></span><a class="btn" href="#/bank">העלאה לכמה רשימות</a><button class="primary" id="addg">${ICON.plus}רשימת ניגון חדשה</button></div>
    <div class="grid">${g.data.map((grp) => {
      const scr = s.data.filter((x) => x.group_id === grp.id);
      const online = scr.filter((x) => screenState(x).cls === 'ok').length;
      const slots = sl.data.filter((x) => x.group_id === grp.id && x.enabled);
      const slotIds = new Set(slots.map((x) => x.id));
      const live = c.data.filter((x) => slotIds.has(x.slot_id) && x.enabled && !isOver(x, nowAt)).length;
      return h`<div class="card groupcard" data-href="#/group/${grp.id}">
        <div class="row nowrap"><a class="gname" href="#/group/${grp.id}">${esc(grp.name)}</a><span class="spacer"></span>${sizeChip(grp)}
          <button class="icon danger" data-delg="${grp.id}" title="מחיקת הרשימה" aria-label="מחיקת הרשימה ${esc(grp.name)}">${ICON.trash}</button></div>
        <div class="shape">${frame(grp, '', 220, 70)}</div>
        <div class="chips"><a class="chip link" href="#/status?g=${grp.id}" title="מצב המסכים ברשימה"><span class="dot ${scr.length ? (online === scr.length ? 'ok' : 'warn') : ''}"></span>${online}/${scr.length} מחוברים</a>
          <span class="chip">${slots.length} סלוטים</span><span class="chip">${live} קריאייטיבים</span></div></div>`;
    }).join('') || '<div class="empty"><b>עוד אין רשימות ניגון</b><br>התחל ב"רשימת ניגון חדשה".</div>'}</div>`;
  $$('[data-href]').forEach((el) => { el.onclick = (e) => { if (!e.target.closest('a, button')) location.hash = el.dataset.href; }; });
  $$('[data-delg]').forEach((b) => { b.onclick = async () => { if (await deletePlaylist(g.data.find((x) => x.id === b.dataset.delg))) route(); }; });
  $('#addg').onclick = async () => {
    const f = await formDialog('רשימת ניגון חדשה', playlistFields(), 'יצירה', 'כל המסכים ברשימה באותו גודל. הגודל קובע איך נראות כל התצוגות של הרשימה.');
    if (!f) return;
    const { data, error } = await db.from('groups').insert(playlistRow(f)).select().single();
    if (!fail(error, 'יצירת רשימת ניגון')) location.hash = '#/group/' + data.id;
  };
}

let groupTimer = null, pubTimer = null;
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
    const cq = await db.from('creatives').select((group.auto_remove ? '*, remove_at' : '*') + ', media:media!creatives_media_id_fkey(*), variant:media_variants!creatives_variant_id_fkey(width,height,fit,quality)')
      .in('slot_id', slots.map((x) => x.id)).order('created_at');
    if (fail(cq.error, 'טעינת קריאייטיבים')) return;
    creatives = cq.data;
  }
  let client = null;
  if (group.client_id) ({ data: client } = await db.from('clients').select('id,name').eq('id', group.client_id).maybeSingle());
  // What the server took out of the playlist by itself in the last month (PRD 4.1.2 י).
  let removed = [], goneScreens = [];
  const rq = await db.from('auto_removals').select('*').eq('group_id', id).order('removed_at', { ascending: false }).limit(200);
  if (fail(rq.error, 'טעינת מה שהוסר')) return;
  if (group.auto_remove) removed = rq.data.filter((x) => x.kind !== 'screen');
  goneScreens = rq.data.filter((x) => x.kind === 'screen');
  // Shared assignments: every place each one plays (playlist and slot).
  const links = {};
  const linkIds = [...new Set(creatives.map((c) => c.link_id).filter(Boolean))];
  if (linkIds.length) {
    const lq = await db.from('creatives').select('id,link_id,slot_id,slots(group_id,position,label,groups(name))').in('link_id', linkIds);
    if (fail(lq.error, 'טעינת שיבוצים משותפים')) return;
    for (const x of lq.data) (links[x.link_id] = links[x.link_id] || []).push(x);
  }
  const shared = (c) => (c.link_id && links[c.link_id] && links[c.link_id].length > 1 ? links[c.link_id] : null);
  const placeName = (x) => (x.slots && x.slots.groups ? x.slots.groups.name : '?') + (x.slots && x.slots.label ? ' › ' + x.slots.label : '');
  const today = todayIL(), nowAt = minIL();
  // the original's size, for the "another shape" warnings (the file played has the playlist's size)
  const srcOf = (c) => c.media || c;
  const adapted = (c) => isAdapted(c.variant, group);
  const lowQ = (c) => adapted(c) && isLowQuality(c.kind, c.variant);
  const unadapted = sizeOf(group) ? creatives.filter((c) => c.media && !adapted(c)) : [];
  const improvable = creatives.filter((c) => c.media && lowQ(c));

  function creativeWarnings(c) {
    const w = [];
    const note = fitNote(srcOf(c), group);
    if (distorted(srcOf(c), group)) w.push(['warn', note + ' · ' + distortNote(srcOf(c), group)]);
    else if (note) w.push(['', note]);
    if (c.kind === 'video' && c.play_seconds && c.duration && Number(c.play_seconds) < c.duration - 0.2) w.push(['warn', 'הסרטון ייחתך אחרי ' + c.play_seconds + ' שנ\'']);
    if (sizeOf(group) && c.media && !adapted(c)) w.push(['bad', 'הקובץ לא מותאם ל-' + dimsText(group.width, group.height) + '. לחץ "התאמה לרשימה"']);
    if (c.media && lowQ(c)) w.push(['warn', 'איכות ישנה. לחץ "שיפור איכות"']);
    if (c.drop_after_end) w.push(['warn', 'הרשימה הוחלפה. יורד מהרשימה ב-' + whenText(c.end_date, c.end_time, '23:59')]);
    else if (isOver(c, nowAt)) w.push(['', 'הסתיים']);
    else if (startAt(c) && startAt(c) > nowAt) w.push(['', 'מתחיל ב-' + whenText(c.start_date, c.start_time, '00:00')]);
    if (c.remove_at) w.push(['warn', 'לא מתנגן. יוסר אוטומטית ב-' + ilDate(dayIL(c.remove_at))]);
    if (c.exclusive) w.push(['ok', 'בלעדי' + (c.end_date ? ' עד ' + whenText(c.end_date, c.end_time, '23:59') : '')]);
    else if (soleNow.length && c.enabled && isOn(c, nowAt)) {
      const last = soleNow.slice().sort((a, b) => (endAt(a) < endAt(b) ? -1 : 1)).pop();
      w.push(['warn', 'מושהה: יש ברשימה תוכן בלעדי עד ' + whenText(last.end_date, last.end_time, '23:59')]);
    }
    return w;
  }
  // Exclusive creatives: on air now (the rest of the playlist waits for them), and the ones still
  // to come. The row at the top of the page lists them.
  const soleNow = exclusiveOn(slots, creatives, nowAt);
  const slotOn = (c) => slots.some((s) => s.enabled && s.id === c.slot_id);
  const sole = [...soleNow, ...creatives.filter((c) => c.exclusive && c.enabled && slotOn(c) && startAt(c) > nowAt)]
    .sort((a, b) => slots.findIndex((s) => s.id === a.slot_id) - slots.findIndex((s) => s.id === b.slot_id));
  const soleBar = () => h`<div class="card row solebar"><div class="solehead"><b>תוכן בלעדי</b><br><span class="small">${soleNow.length
      ? (sole.length === 1 ? 'רק הוא מתנגן' : 'רק תכנים בלעדיים מתנגנים') + ' עכשיו במסכים של הרשימה' : 'עוד לא התחיל. כשיתחיל, רק תוכן בלעדי יתנגן'}</span></div>
    <div class="solelist">${sole.map((c) => { const i = slots.findIndex((s) => s.id === c.slot_id); return h`<span class="solechip"><button type="button" class="link" data-goto="${c.id}" title="מעבר לתוכן ברשימה"><b class="name">${esc(c.name)}</b>
        <span class="meta">${esc(slots[i].label || 'סלוט ' + (i + 1))} · ${datesText(c)}</span></button>${sole.length > 1 ? h`<button type="button" class="icon" data-unsole="${c.id}" title="ביטול הבלעדיות של התוכן הזה" aria-label="ביטול הבלעדיות של ${esc(c.name)}">${ICON.close}</button>` : ''}</span>`; }).join('')}</div>
    <span class="spacer"></span><button type="button" data-unsole="all">${sole.length > 1 ? 'ביטול הבלעדיות לכולם' : 'ביטול הבלעדיות'}</button></div>`;

  const slotHtml = (s, i) => {
    const list = creatives.filter((c) => c.slot_id === s.id);
    const liveN = list.filter((c) => c.enabled && !isOver(c, nowAt)).length;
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
          <button type="button" class="icon trash" data-a="trash" title="הסרה מהסלוט" aria-label="הסרה מהסלוט"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg></button>
          <a class="pic" href="${esc(mediaUrl(c.file_path))}" target="_blank" rel="noopener" title="צפייה בקובץ">
            ${frame(group, thumbOf(c), 160, 130, h`<span class="badge">${c.kind === 'video' ? '▶ ' : ''}${playSecs(c, group)} שנ'</span>`)}
          </a>
          <div class="tile-body">
            <div class="row nowrap"><div class="name" title="${esc(c.name)}">${esc(c.name)}</div><span class="spacer"></span>
              <label class="switch sm" title="פעיל"><input type="checkbox" data-f="enabled" ${c.enabled ? 'checked' : ''}><span></span></label></div>
            <div class="meta">${c.kind === 'video' ? 'סרטון' : 'תמונה'} · ${dims(c.width, c.height)} · ${fmtSize(c.size_bytes)}</div>
            ${shared(c) ? h`<button type="button" class="tag link-tag" data-a="link" title="${esc(shared(c).map(placeName).join('\n'))}">משותף ל-${new Set(shared(c).map((x) => x.slots && x.slots.group_id)).size} רשימות</button>` : ''}
            ${w.length ? h`<div class="tags">${w.map(([cls, t]) => h`<span class="tag ${cls}">${esc(t)}</span>`).join('')}</div>` : ''}
            ${sizeOf(group) && c.media && !adapted(c) ? '<button data-a="adapt" class="primary wide">התאמה לרשימה</button>' : c.media && lowQ(c) ? '<button data-a="adapt" class="wide">שיפור איכות</button>' : ''}
            <details><summary>זמנים ותאריכים</summary>
              ${c.start_date || c.end_date ? h`<div class="small when">${datesText(c)}</div>` : ''}
              <form class="fields" data-when novalidate>
                <label>זמן ניגון (שניות)<input type="number" step="0.5" min="1" max="600" data-f="play_seconds" value="${c.play_seconds ?? ''}" placeholder="${playSecs({ ...c, play_seconds: null }, group)} (ברירת מחדל)"></label>
                <label>מתאריך<input type="date" data-f="start_date" value="${c.start_date || ''}"></label>
                <label>משעה<input type="time" data-f="start_time" value="${hm(c.start_time, '00:00')}"></label>
                <label>עד תאריך<input type="date" data-f="end_date" value="${c.end_date || ''}"></label>
                <label>עד שעה<input type="time" data-f="end_time" value="${hm(c.end_time, '23:59')}"></label>
                <button type="button" class="link" data-a="allday" ${hasHours(c) ? '' : 'hidden'}>ביטול שעות הניגון (כל היום)</button>
                ${s.rotation === 'weighted' ? h`<label>משקל<input type="number" min="1" max="100" data-f="weight" value="${c.weight}"></label>` : ''}
                <label class="check wide" title="אפשר לסמן כמה תכנים, גם בסלוטים שונים, ואז רק הם מתנגנים. כשהתאריכים עוברים, הרשימה חוזרת לרגיל"><input type="checkbox" data-f="exclusive" ${c.exclusive ? 'checked' : ''}> בלעדי: רק הוא מתנגן במסך, בלי שאר הסלוטים</label>
                <div class="small bad" data-err role="alert"></div>
                <button class="primary" data-a="savewhen" disabled>שמירה</button>
                <button type="button" data-a="delcr" class="danger">הסרה מהסלוט</button>
              </form>
            </details>
          </div>
        </article>`;
      }).join('')}
        <div class="tile add">
          <label class="drop"><span class="plus">${ICON.upload}</span><span>העלאת תמונה או סרטון</span><span class="meta">נדרש: ${sizeOf(group) ? dims(group.width, group.height) : '?'} · אפשר לגרור לכאן</span>
            <input type="file" accept="${ACCEPT}" multiple hidden data-a="upload"></label>
          <button data-a="frombank" class="wide">מהבנק</button>
        </div>
      </div>
      <div class="progress small" data-progress></div>
    </section>`;
  };

  const onlineN = screens.filter((x) => screenState(x).cls === 'ok').length;
  const tab = sessionStorage.getItem('tab') === 'screens' ? 'screens' : 'content';
  app.innerHTML = h`
    <div class="crumbs">${client ? h`<a href="#/branches">ניהול סניפים</a> ‹ <a href="${clientUrl(client.id)}">${esc(client.name)}</a>` : '<a href="#/groups">כל רשימות הניגון</a>'} ‹ ${esc(group.name)}</div>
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
      <div class="row hero-actions"><button id="editg">${ICON.gear}הגדרות</button><button id="delg" class="danger">${ICON.trash}מחיקה</button>
        ${screens.length && !group.live ? h`<button id="golive" class="primary">${ICON.send}הפעלה במסכים</button>` : ''}</div>
    </div>
    ${sole.length ? soleBar() : ''}
    <div id="pubbar" hidden></div>
    ${sizeOf(group) ? '' : '<div class="card notice">לרשימה הזו עוד אין גודל מסך. קבע אותו ב"הגדרות", כדי שהתצוגות וההתאמה של הגרפיקות יהיו לפי המסך.</div>'}
    ${unadapted.length ? h`<div class="card notice row"><span>${unadapted.length === 1 ? 'קובץ אחד לא מותאם' : unadapted.length + ' קבצים לא מותאמים'} לגודל הרשימה (${dims(group.width, group.height)}, ${FIT_SHORT[fitCss(group)]}). המסכים מנגנים אותם כמו שהם.</span><span class="spacer"></span><button class="primary" id="adaptall">התאמת הכל</button><span class="small muted" id="adaptprog"></span></div>` : ''}
    ${improvable.length ? h`<div class="card notice row"><span>${improvable.length === 1 ? 'סרטון אחד הוכן' : improvable.length + ' סרטונים הוכנו'} באיכות נמוכה, לפני שהמערכת עברה לאיכות מלאה. הם ממשיכים להתנגן, ואפשר להכין אותם מחדש מהמקור שבבנק.</span><span class="spacer"></span><button class="primary" id="improveall">שיפור איכות</button><span class="small muted" id="improveprog"></span></div>` : ''}
    <div class="tabs"><button data-tab="content" class="${tab === 'content' ? 'on' : ''}">תוכן וסבב</button><button data-tab="screens" class="${tab === 'screens' ? 'on' : ''}">מסכים (${screens.length})</button></div>

    <div data-pane="content" ${tab === 'content' ? '' : 'hidden'}>
      <div class="card">
        <div class="row"><h2>מה מוצג עכשיו ובהמשך</h2><span class="spacer"></span><span class="small muted" id="pvinfo"></span></div>
        <div class="preview" id="preview"></div>
      </div>
      <div id="slots">${slots.map(slotHtml).join('') || '<div class="empty"><b>עוד אין סלוטים</b><br>סלוט = מקום בסבב שנמכר למפרסם. הוסף סלוט ואז העלה אליו תמונות או סרטונים.</div>'}</div>
      <button class="big" id="addslot">${ICON.plus}הוספת סלוט</button>
      ${removed.length ? h`<details class="card" id="removed"><summary>הוסרו אוטומטית בחודש האחרון (${removed.length})</summary>
        <div class="small muted">הקבצים נשארו בבנק הגרפיקות, ואפשר לשבץ אותם שוב.</div>
        <div class="dlist">${removed.map((x) => h`<div class="drow"><span>${esc(x.name)}<span class="meta" style="display:block">${x.slot_label ? esc(x.slot_label) + ' · ' : ''}${ilDate(dayIL(x.removed_at))}</span></span></div>`).join('')}</div></details>` : ''}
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
          <div data-pub></div>
          ${ls.showing && !s.publish_id ? h`<div class="small">מציג: ${esc(ls.showing.creative)}</div>` : ''}
          ${ls.media && !s.publish_id ? h`<div class="meta">קבצים ${ls.media.ready}/${ls.media.total}${ls.video_fps != null ? ' · סרטון ' + ls.video_fps + ' פריימים לשנייה' : ''}${ls.errors ? ' · שגיאות ' + ls.errors : ''}</div>` : ''}
          <div class="row" style="margin-top:8px">${s.vnnox_sn ? h`<button data-a="shot" title="תמונה של מה שמוצג במסך ברגע זה">${ICON.camera}צילום מסך</button>` : ''}<button data-a="editscreen">עריכה</button><button class="icon" data-a="copy" title="העתקת כתובת הנגן">${ICON.copy}</button><button class="icon danger" data-a="delscreen" title="מחיקה">${ICON.trash}</button></div>
        </div>`;
      }).join('')}
        <button class="card addcard" id="addscreen"><span class="plus">${ICON.plus}</span>הוספת מסך</button>
      </div>
      ${goneScreens.length ? h`<details class="card"><summary>נגנים שנמחקו מ-Vnnox והוסרו בחודש האחרון (${goneScreens.length})</summary>
        <div class="dlist">${goneScreens.map((x) => h`<div class="drow"><span>${esc(x.name)}<span class="meta" style="display:block">${ilDate(dayIL(x.removed_at))}</span></span></div>`).join('')}</div></details>` : ''}
      <p class="small muted">אחרי "הפעלה במסכים" הרשימה נשלחת ישר לנגנים ב-Vnnox, והם מנגנים את הקבצים בעצמם. צריך רק לקשר כל מסך לנגן שלו. הדרך הקודמת עדיין עובדת ברשימה שלא הופעלה: מדביקים את כתובת הנגן בווידג'ט Webpage ב-Vnnox.</p>
    </div>`;

  $$('.tabs [data-tab]').forEach((b) => {
    b.onclick = () => {
      sessionStorage.setItem('tab', b.dataset.tab);
      $$('.tabs [data-tab]').forEach((x) => x.classList.toggle('on', x === b));
      $$('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    };
  });

  // ---- the row of exclusive content
  $$('[data-goto]').forEach((b) => {
    b.onclick = () => {
      $('.tabs [data-tab=content]').click();
      const tile = $('[data-cr="' + b.dataset.goto + '"]');
      tile.scrollIntoView({ behavior: 'smooth', block: 'center' });
      tile.classList.remove('flash'); void tile.offsetWidth; tile.classList.add('flash');
    };
  });
  $$('[data-unsole]').forEach((b) => {
    b.onclick = async () => {
      const list = b.dataset.unsole === 'all' ? sole : sole.filter((c) => c.id === b.dataset.unsole);
      const places = list.flatMap((c) => shared(c) || []);
      if (places.length && !(await confirmBox(`הבלעדיות תתבטל בכל המקומות של השיבוץ המשותף:\n${places.map((x) => '• ' + placeName(x)).join('\n')}\n\nלהמשיך?`))) return;
      const { error } = await db.from('creatives').update({ exclusive: false }).in('id', list.map((c) => c.id));
      if (fail(error, 'ביטול הבלעדיות')) return;
      toast('הבלעדיות בוטלה. המסכים יתעדכנו תוך 2-3 דקות', 4000);
      playlistChanged([group.id, ...places.map((x) => x.slots && x.slots.group_id)]);
      route();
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

  // ---- live playlist: what each screen has, kept fresh while something is on its way
  let check = null;
  const drawPub = () => {
    const bar = $('#pubbar');
    if (!bar) return;
    $$('[data-screen]').forEach((el) => {
      const s = screens.find((x) => x.id === el.dataset.screen), p = publishState(s), shot = shotOf(s);
      const late = group.live && check && check.stale.includes(s.id) && p && p.cls === 'ok';
      // scheduled changes that are already on the player, and happen with no connection too
      const ahead = group.live && check && check.ahead && !late && s.publish_state === 'done' ? check.ahead[s.id] : 0;
      $('[data-pub]', el).innerHTML = (p ? h`<div class="small"><span class="dot ${late ? 'warn' : p.cls}"></span>${esc(p.text)}${late ? ' · שינוי בדרך' : ''}</div>${ahead ? h`<div class="meta">${ahead === 1 ? 'ההחלפה המתוזמנת הבאה כבר במסך, ותקרה' : ahead + ' ההחלפות המתוזמנות הבאות כבר במסך, ויקרו'} בזמן גם בלי תקשורת</div>` : ''}` : group.live && s.vnnox_sn ? '<div class="small muted">הרשימה בדרך למסך</div>' : '')
        + (shot ? h`<a class="shot" href="${esc(shot)}" target="_blank" rel="noopener"><img src="${esc(shot)}" alt="צילום מסך"><span class="meta">צולם ב-${fmtDateTime(s.shot_at)}</span></a>` : '');
    });
    bar.hidden = !group.live;
    if (!group.live) return;
    const problem = check ? check.problems.join('. ') : group.live_problem;
    const linked = screens.filter((s) => s.vnnox_sn), stale = check ? check.stale : [];
    const n = { ok: 0, way: 0, off: 0, bad: 0 };
    for (const s of linked) n[s.publish_state === 'waiting' ? 'off' : s.publish_state === 'failed' ? 'bad' : s.publish_state === 'done' && !stale.includes(s.id) ? 'ok' : 'way']++;
    const parts = [['ok', 'מעודכנים', 'ok'], ['way', 'בעדכון', 'warn'], ['off', 'מחכים לתקשורת', 'warn'], ['bad', 'נכשלו', 'bad']]
      .filter(([k]) => n[k]).map(([k, t, cls]) => h`<span class="chip"><span class="dot ${cls}"></span>${n[k]} ${t}</span>`).join('');
    bar.className = 'card row pubbar' + (problem ? ' notice' : '');
    bar.innerHTML = h`<span><b>${problem ? 'השינויים לא נשלחים למסכים' : 'פעילה במסכים'}</b><br><span class="small">${problem ? esc(problem) : check && check.empty ? 'אין תוכן פעיל, ולכן המסכים מציגים שחור' : 'כל שינוי מגיע לבד תוך 2-3 דקות'}</span></span>
      ${parts}<span class="spacer"></span>${!problem && (stale.length || n.bad) ? '<button data-a="now">עדכון עכשיו</button>' : ''}<button class="link small" data-a="stop">הפסקת העדכון</button>`;
    if ($('[data-a=now]', bar)) $('[data-a=now]', bar).onclick = (e) => syncNow(e.target, false);
    $('[data-a=stop]', bar).onclick = async () => {
      if (!(await confirmBox('להפסיק לעדכן את המסכים? הם ימשיכו לנגן את מה שיש בהם עכשיו, גם תוכן שהתאריך שלו נגמר, עד שהרשימה תופעל שוב.'))) return;
      const { error } = await db.from('groups').update({ live: false }).eq('id', group.id);
      if (!fail(error, 'שמירה')) route();
    };
  };
  const loadCheck = async () => { check = await callFunction('vnnox-publish', { action: 'check', group_id: group.id }); drawPub(); return check; };
  const pollPub = async () => {
    clearTimeout(pubTimer);
    if (!$('#pubbar')) return; // another page
    const q = await db.from('screens').select(PUB_COLS).eq('group_id', group.id);
    if (!q.error) for (const x of q.data) Object.assign(screens.find((s) => s.id === x.id) || {}, x);
    if (group.live && check && check.stale.length) await loadCheck().catch(() => {}); // did the change go out?
    drawPub();
    const busy = screens.some((s) => (publishState(s) || {}).busy), late = group.live && check && !check.problems.length && check.stale.length;
    if ($('#pubbar') && (busy || late)) pubTimer = setTimeout(pollPub, busy ? 4000 : 15000);
  };
  async function syncNow(b, start) {
    b.disabled = true;
    try {
      if (start) {
        const c = await loadCheck();
        const why = c.empty && !c.problems.length ? ['אין ברשימה תוכן פעיל עכשיו'] : c.problems;
        if (why.length) { toast('אי אפשר להפעיל: ' + why.join('. '), 7000); return; }
        if (!(await liveDialog(group, screens, c))) return;
      }
      toast('שולח למסכים...', 60000);
      const out = await callFunction('vnnox-publish', { action: 'sync', group_id: group.id, start });
      toast([out.sent ? 'נשלח ל' + (out.sent === 1 ? 'מסך אחד' : '-' + out.sent + ' מסכים') : '', out.waiting ? out.waiting + ' מחכים לתקשורת' : '', out.failed ? out.failed + ' נכשלו' : ''].filter(Boolean).join(' · ') || 'כל המסכים המחוברים מעודכנים', 5000);
      route();
    } catch (e) { fail(e, 'שליחה למסכים'); } finally { b.disabled = false; }
  }
  if ($('#golive')) $('#golive').onclick = (e) => syncNow(e.currentTarget, true);
  drawPub();
  clearTimeout(pubTimer);
  if (group.live) loadCheck().catch((e) => console.warn('vnnox-publish check', e)).then(pollPub);

  // ---- events
  $('#delg').onclick = async () => { if (await deletePlaylist(group)) location.hash = client ? clientUrl(client.id) : '#/groups'; };
  $('#editg').onclick = async () => {
    const canAuto = 'auto_remove' in group; // the database has v10
    const f = await formDialog('הגדרות רשימת ניגון', [...playlistFields(group),
      ...(canAuto ? [{ name: 'auto_remove', label: 'הסרה אוטומטית של תוכן שלא מתנגן חודש (כבוי, או שהתאריך שלו עבר). הקובץ נשאר בבנק', type: 'select', value: group.auto_remove ? 'on' : 'off', options: [['off', 'כבויה'], ['on', 'פעילה']] }] : [])], 'שמירה',
      'שינוי הגודל משנה גם את המסכים של הרשימה. אחרי שינוי גודל או התאמה, הקבצים יסומנו "לא מותאם" עד ש"התאמת הכל".');
    if (!f) return;
    const row = playlistRow(f);
    if (canAuto) row.auto_remove = f.auto_remove === 'on';
    if (row.auto_remove && !group.auto_remove && slots.length) {
      // what has been off for a month already goes within the hour: say so first
      const q = await db.from('creatives').select('name, remove_at').in('slot_id', slots.map((s) => s.id));
      if (fail(q.error, 'בדיקת תוכן שלא מתנגן')) return;
      const due = q.data.filter((c) => c.remove_at && Date.parse(c.remove_at) <= Date.now());
      if (due.length && !(await confirmBox(`התכנים האלה כבר לא מתנגנים חודש, ויוסרו מהרשימה תוך שעה (${due.length}):\n${due.slice(0, 15).map((c) => '• ' + c.name).join('\n')}${due.length > 15 ? '\n...' : ''}\n\nהקבצים נשארים בבנק. להפעיל?`))) return;
    }
    const { error } = await db.from('groups').update(row).eq('id', group.id);
    if (!fail(error, 'שמירה')) { toast('נשמר. המסכים יתעדכנו תוך 2-3 דקות'); playlistChanged([group.id]); route(); }
  };

  $('#addslot').onclick = async () => {
    const pos = slots.length ? Math.max(...slots.map((s) => s.position)) + 1 : 1;
    const { error } = await db.from('slots').insert({ group_id: group.id, position: pos, label: '' });
    if (!fail(error, 'הוספת סלוט')) route();
  };

  // Every screen of a playlist has the playlist's size (PRD 4.1.2 ו): a screen of another size
  // needs another playlist. The server enforces it too.
  const screenForm = async (title, s) => {
    const fixed = sizeOf(group);
    const { players, error: plErr } = await vnnoxPlayers();
    const cur = s.vnnox_sn || '';
    const curPl = players.find((p) => p.sn.toLowerCase() === cur.toLowerCase());
    const snField = players.length
      ? { name: 'vnnox_sn', label: 'הנגן ב-Vnnox: ממנו נלקח מצב התקשורת', type: 'picker', placeholder: 'חיפוש לפי שם או מספר סידורי',
          value: curPl ? curPl.sn : cur,
          options: [['', '— בלי נגן —'], ...(cur && !curPl ? [[cur, cur + ' · לא נמצא ב-Vnnox']] : []),
            ...players.map((p) => [p.sn, p.name + ' · ' + p.product + ' · ' + p.sn + (p.online ? '' : ' · ללא תקשורת')])],
          note: players.length + ' נגנים בחשבון' }
      : { name: 'vnnox_sn', label: 'מספר סידורי (SN) של הנגן ב-Vnnox', value: cur, dir: 'ltr', placeholder: 'לא חובה',
          note: esc('לא ניתן לטעון את רשימת הנגנים: ' + plErr) };
    const f = await formDialog(title, [
      { name: 'name', label: 'שם המסך', value: s.name || '', required: true },
      snField,
      { name: 'vnnox_name', label: 'שם הנגן ב-Vnnox (לא חובה: נלקח מהנגן שנבחר)', value: s.vnnox_name || '' },
      ...(fixed ? [] : [
        { name: 'width', label: 'רוחב (פיקסלים)', type: 'number', value: s.width || '', min: 1, max: 20000 },
        { name: 'height', label: 'גובה (פיקסלים)', type: 'number', value: s.height || '', min: 1, max: 20000 }]),
      ...(s.id ? [{ name: 'newkey', label: 'כתובת נגן חדשה (אם הכתובת דלפה)', type: 'select', value: 'no', options: [['no', 'להשאיר'], ['yes', 'ליצור כתובת חדשה (צריך לעדכן ב-Vnnox)']] }] : []),
    ], 'שמירה', fixed ? 'גודל המסך: ' + dims(group.width, group.height) + ', כמו הרשימה. למסך בגודל אחר צריך רשימה אחרת.' : '');
    if (!f) return null;
    const sn = (f.vnnox_sn || '').trim();
    const pl = sn && players.find((p) => p.sn.toLowerCase() === sn.toLowerCase());
    const plChanged = pl && sn.toLowerCase() !== cur.toLowerCase();
    const row = { name: f.name, vnnox_name: (plChanged ? pl.name : f.vnnox_name) || (pl ? pl.name : null), vnnox_sn: pl ? pl.sn : sn || null,
      width: fixed ? group.width : +f.width || null, height: fixed ? group.height : +f.height || null };
    if (f.newkey === 'yes') row.player_key = uuid().replace(/-/g, '');
    return row;
  };
  const addOne = async () => {
    const row = await screenForm('מסך חדש', {});
    if (!row || (row.vnnox_sn && !(await joinLive(group, 1)))) return;
    const { error } = await db.from('screens').insert({ group_id: group.id, ...row });
    if (!fail(error && error.code === '23505' && /vnnox_sn/.test(error.message) ? new Error('המספר הסידורי הזה כבר שייך למסך אחר') : error, 'הוספת מסך')) { vnnoxAt = 0; route(); }
  };
  // several Vnnox players at once; with no player list (Vnnox not set up), the single form
  $('#addscreen').onclick = async () => {
    const r = await addScreensDialog(group);
    if (r === 'one') return addOne();
    if (r) route();
  };

  $$('[data-slot]').forEach((el) => {
    const s = slots.find((x) => x.id === el.dataset.slot);
    const idx = slots.indexOf(s);
    // slot fields
    $$('.slot-head [data-f]', el).forEach((inp) => {
      inp.onchange = async () => {
        const v = inp.type === 'checkbox' ? inp.checked : inp.value;
        const { error } = await db.from('slots').update({ [inp.dataset.f]: v }).eq('id', s.id);
        if (!fail(error, 'שמירה')) { toast('נשמר'); if (inp.dataset.f !== 'label') { playlistChanged([group.id]); route(); } }
      };
    });
    const swap = async (dir) => {
      const order = slots.slice();
      const j = idx + dir;
      if (j < 0 || j >= order.length) return;
      [order[idx], order[j]] = [order[j], order[idx]];
      const ups = order.map((x, k) => (x.position !== k + 1 ? db.from('slots').update({ position: k + 1 }).eq('id', x.id) : null)).filter(Boolean);
      const res = await Promise.all(ups);
      if (!fail(res.find((r) => r.error)?.error, 'הזזה')) { playlistChanged([group.id]); route(); }
    };
    $('[data-a=up]', el).onclick = () => swap(-1);
    $('[data-a=down]', el).onclick = () => swap(1);
    $('[data-a=delslot]', el).onclick = async () => {
      const list = creatives.filter((c) => c.slot_id === s.id);
      if (!(await confirmBox(`למחוק את הסלוט${list.length ? ' ואת ' + list.length + ' הקריאייטיבים שבו' : ''}? הגרפיקות עצמן נשארות בבנק.`))) return;
      const { error } = await db.from('slots').delete().eq('id', s.id);
      if (!fail(error, 'מחיקה')) { playlistChanged([group.id]); route(); }
    };
    // creatives
    $$('[data-cr]', el).forEach((row) => {
      const c = creatives.find((x) => x.id === row.dataset.cr);
      const on = $('.switch [data-f=enabled]', row);
      on.onchange = async () => {
        const { error } = await db.from('creatives').update({ enabled: on.checked }).eq('id', c.id);
        if (fail(error, 'שמירה')) { on.checked = c.enabled; return; }
        toast('נשמר. המסכים יתעדכנו תוך 2-3 דקות');
        playlistChanged([group.id]);
        route();
      };
      // Dates, hours, play time, weight and exclusive are saved together, with the button: a time
      // field reports a change after every digit, so saving on each change cut the typing short.
      const form = $('[data-when]', row), fld = (k) => $('[data-f=' + k + ']', form), save = $('[data-a=savewhen]', form), allDay = $('[data-a=allday]', form);
      const readWhen = () => {
        const v = { start_date: fld('start_date').value || null, start_time: fld('start_time').value || '00:00',
          end_date: fld('end_date').value || null, end_time: fld('end_time').value || '23:59', exclusive: fld('exclusive').checked };
        const secs = fld('play_seconds').value;
        v.play_seconds = secs === '' ? null : Math.max(1, Math.min(600, Math.round(parseFloat(secs) * 10) / 10 || 10));
        if (fld('weight')) v.weight = Math.max(1, Math.min(100, parseInt(fld('weight').value, 10) || 1));
        // an hour means nothing without its date
        if (!v.start_date) v.start_time = '00:00';
        if (!v.end_date) v.end_time = '23:59';
        return v;
      };
      const was = readWhen();
      const changes = () => { const v = readWhen(); return Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== was[k])); };
      const whenError = (v) => (v.start_date && v.end_date && endAt(v) < startAt(v) ? (v.end_date < v.start_date ? 'תאריך הסיום לפני תאריך ההתחלה' : 'שעת הסיום לפני שעת ההתחלה')
        // exclusive content needs an end date, so it can't take the screen for good
        : v.exclusive && !v.end_date ? 'לתוכן בלעדי צריך תאריך סיום. קבע "עד תאריך"' : '');
      const drawWhen = () => {
        save.disabled = !Object.keys(changes()).length;
        allDay.hidden = !hasHours(readWhen());
        $('[data-err]', form).textContent = '';
      };
      form.oninput = (e) => {
        // an hour with no date: today, or the start date when that is later
        const k = e.target.dataset.f;
        if (k === 'start_time' && e.target.value && !fld('start_date').value) fld('start_date').value = todayIL();
        if (k === 'end_time' && e.target.value && !fld('end_date').value) fld('end_date').value = [fld('start_date').value, todayIL()].sort().pop();
        drawWhen();
      };
      allDay.onclick = () => { fld('start_time').value = '00:00'; fld('end_time').value = '23:59'; drawWhen(); if (!save.disabled) form.requestSubmit(); };
      form.onsubmit = async (e) => {
        e.preventDefault();
        const v = changes();
        if (!Object.keys(v).length) return;
        const err = $$('input', form).some((x) => x.validity.badInput) ? 'יש תאריך או שעה שלא הושלמו' : whenError(readWhen());
        if (err) { $('[data-err]', form).textContent = err; return; }
        // a shared assignment: all of these change in all its playlists
        const sh = shared(c);
        if (sh && !(await confirmBox(`השינוי יחול על ${sh.length} המקומות של השיבוץ המשותף:\n${sh.map((x) => '• ' + placeName(x)).join('\n')}\n\nלהמשיך?`))) return;
        save.disabled = true;
        const { error } = await db.from('creatives').update(v).eq('id', c.id);
        if (fail(error, 'שמירה')) { save.disabled = false; return; }
        toast((sh ? `נשמר ב-${sh.length} מקומות` : 'נשמר') + '. המסכים יתעדכנו תוך 2-3 דקות');
        playlistChanged(sh ? sh.map((x) => x.slots && x.slots.group_id) : [group.id]);
        route();
      };
      const adapt = $('[data-a=adapt]', row);
      if (adapt) adapt.onclick = async () => {
        const prog = $('[data-progress]', el);
        adapt.disabled = true;
        try {
          await adaptCreative(c, group, (t) => { prog.textContent = t; });
          toast('הקובץ מוכן. המסכים יתעדכנו תוך 2-3 דקות', 4000);
          playlistChanged([group.id]);
          route();
        } catch (e) { fail(e, 'התאמה'); adapt.disabled = false; prog.textContent = ''; }
      };
      const lk = $('[data-a=link]', row);
      if (lk) lk.onclick = () => sharedDialog(c, shared(c), placeName);
      $('[data-a=delcr]', row).onclick = () => removeCreative(c, shared(c), placeName, screens);
      $('[data-a=trash]', row).onclick = () => removeCreative(c, shared(c), placeName, screens);
    });
    // upload (button or drag and drop), or pick from the bank: to this playlist and slot alone
    // (several playlists at once are assigned from the bank page)
    const input = $('[data-a=upload]', el), drop = $('.drop', el), prog = $('[data-progress]', el);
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
      if (picked) await assignFromBank(picked, (t) => { prog.textContent = t; }, { groupId: group.id, slotId: s.id });
    };
  });

  // One button for many files: makes the file of each creative in the list, one after the other.
  const adaptMany = (btn, prog, list) => {
    if (btn) btn.onclick = async () => {
      btn.disabled = true;
      let ok = 0;
      const errors = [];
      for (const c of list) {
        try { await adaptCreative(c, group, (t) => { prog.textContent = (ok + errors.length + 1) + '/' + list.length + ' · ' + t; }); ok++; } catch (e) { errors.push(c.name + ': ' + ((e && e.message) || e)); }
      }
      prog.textContent = '';
      if (errors.length) fail(new Error(errors.slice(0, 3).join(' · ')), errors.length + ' קבצים לא הוכנו');
      else toast(`${ok === 1 ? 'קובץ אחד מוכן' : ok + ' קבצים מוכנים'}. המסכים יתעדכנו תוך 2-3 דקות`, 4000);
      if (ok) playlistChanged([group.id]);
      route();
    };
  };
  adaptMany($('#adaptall'), $('#adaptprog'), unadapted);
  adaptMany($('#improveall'), $('#improveprog'), improvable);

  $$('[data-screen]').forEach((tr) => {
    const s = screens.find((x) => x.id === tr.dataset.screen);
    $('[data-a=copy]', tr).onclick = async () => {
      const url = playerUrl(s.player_key);
      try { await navigator.clipboard.writeText(url); toast('הכתובת הועתקה. הדבק אותה בווידג\'ט Webpage ב-Vnnox'); }
      catch (e) { window.prompt('העתק את הכתובת:', url); }
    };
    const shotBtn = $('[data-a=shot]', tr);
    if (shotBtn) shotBtn.onclick = async () => {
      shotBtn.disabled = true;
      const before = s.shot_at;
      try {
        await callFunction('vnnox-publish', { action: 'screenshot', screen_id: s.id });
        toast('ביקשנו צילום מהמסך. זה לוקח עד 2 דקות', 5000);
        const until = Date.now() + 150000;
        while (s.shot_at === before && Date.now() < until && document.body.contains(tr)) {
          await new Promise((res) => setTimeout(res, 4000));
          await pollPub();
        }
        if (s.shot_at === before && document.body.contains(tr)) toast('הצילום לא הגיע. נסה שוב', 5000);
      } catch (e) { fail(e, 'צילום מסך'); } finally { shotBtn.disabled = false; }
    };
    $('[data-a=editscreen]', tr).onclick = async () => {
      const row = await screenForm('עריכת מסך', s);
      if (!row || (row.vnnox_sn && row.vnnox_sn !== s.vnnox_sn && !(await joinLive(group, 1)))) return;
      // another player: it has nothing yet
      if (row.vnnox_sn !== (s.vnnox_sn || null)) Object.assign(row, { publish_id: null, publish_state: null, vnnox_player_id: null, shot_url: null });
      const { error } = await db.from('screens').update(row).eq('id', s.id);
      if (!fail(error && error.code === '23505' && /vnnox_sn/.test(error.message) ? new Error('המספר הסידורי הזה כבר שייך למסך אחר') : error, 'שמירה')) { vnnoxAt = 0; route(); }
    };
    $('[data-a=delscreen]', tr).onclick = async () => {
      if (!(await confirmBox(`למחוק את המסך "${s.name}"? הנגן יפסיק לקבל תוכן, וכל ההיסטוריה שלו (נפילות) תימחק.`))) return;
      const { error } = await db.from('screens').delete().eq('id', s.id);
      if (!fail(error, 'מחיקה')) route();
    };
  });
}

// Makes (or finds) the file for this creative's playlist and points the creative at it.
async function adaptCreative(c, group, onStep) {
  const v = await ensureVariant(c.media, group, onStep);
  const { error } = await db.from('creatives').update({ variant_id: v.id }).eq('id', c.id);
  if (error) throw error;
}

// A shared assignment: where it plays, and unlinking (PRD 4.1.2 א). "נתק את הרשימה הזו" makes
// this creative independent; "בטל את השיתוף" makes all of them independent. Settings stay.
async function sharedDialog(c, places, placeName) {
  const inner = h`<form method="dialog"><h2 style="margin:0">שיבוץ משותף: ${esc(c.name)}</h2>
    <div class="small muted">שינוי תאריכים, זמן ניגון או משקל, והסרה, חלים על כל המקומות האלה.</div>
    <div class="dlist">${places.map((x) => h`<div class="drow"><span>${esc(placeName(x))}${x.id === c.id ? ' <span class="tag">כאן</span>' : ''}</span></div>`).join('')}</div>
    <div class="row"><button value="this">נתק את הרשימה הזו</button><button value="all">בטל את השיתוף</button><button value="cancel" formnovalidate>סגירה</button></div></form>`;
  const act = await openDialog(inner, (d, done) => {
    $('form', d).onsubmit = (e) => { e.preventDefault(); done(e.submitter ? e.submitter.value : null); };
  }, 'wide');
  if (act !== 'this' && act !== 'all') return;
  let error;
  if (act === 'all') ({ error } = await db.from('creatives').update({ link_id: null }).eq('link_id', c.link_id));
  else {
    ({ error } = await db.from('creatives').update({ link_id: null }).eq('id', c.id));
    const rest = places.filter((x) => x.id !== c.id);
    if (!error && rest.length === 1) ({ error } = await db.from('creatives').update({ link_id: null }).eq('id', rest[0].id)); // one left alone is independent
  }
  if (!fail(error, 'ניתוק')) { toast(act === 'all' ? 'השיתוף בוטל. כל רשימה מנוהלת לבד' : 'הרשימה נותקה מהשיתוף'); route(); }
}

// Take a creative off (PRD 4.1.2 א). Independent: from this slot only. Shared: from every place
// of the shared assignment, listed with their screens (to keep it somewhere, unlink first).
// Screens with no connection keep playing it until they are back online. The file stays in the
// bank; deleting it for good is done in the bank.
async function removeCreative(c, places, placeName, screensHere) {
  let rows;
  if (places) {
    const groupIds = [...new Set(places.map((x) => x.slots && x.slots.group_id).filter(Boolean))];
    const scq = await db.from('screens').select(SCREEN_COLS).in('group_id', groupIds).order('name');
    if (fail(scq.error, 'טעינה')) return;
    rows = places.map((x) => {
      const scr = scq.data.filter((s) => s.group_id === (x.slots && x.slots.group_id));
      return { id: x.id, here: x.id === c.id, place: placeName(x), screens: scr.map((s) => s.name), offline: offlineScreens(scr) };
    }).sort((a, b) => b.here - a.here || a.place.localeCompare(b.place));
  } else {
    rows = [{ id: c.id, here: true, place: '', screens: screensHere.map((s) => s.name), offline: offlineScreens(screensHere) }];
  }
  const offN = rows.reduce((n, r) => n + r.offline.length, 0);
  const inner = h`<form method="dialog"><h2 style="margin:0">הסרת "${esc(c.name)}"</h2>
    <div class="small muted">${places ? `זה שיבוץ משותף: הגרפיקה תרד מכל ${rows.length} המקומות האלה, מהמסכים המחוברים תוך 2-3 דקות. כדי להשאיר אותה באחד מהם, קודם נתק אותו מהשיתוף. הקובץ נשאר בבנק.` : 'הגרפיקה תרד מהסלוט הזה, מהמסכים המחוברים תוך 2-3 דקות. רשימות אחרות לא משתנות. הקובץ נשאר בבנק.'}</div>
    ${places ? h`<div class="dlist">${rows.map((r) => h`<div class="drow"><span><b>${esc(r.place)}</b>${r.here ? ' <span class="tag">כאן</span>' : ''}
      <span class="meta" style="display:block">${r.screens.length ? 'מסכים: ' + esc(r.screens.join(', ')) : 'אין מסכים ברשימה'}</span>
      ${r.offline.length ? h`<span class="tag warn offline">${esc(r.offline.map(offlineText).join(', '))}</span>` : ''}</span></div>`).join('')}</div>`
      : rows[0].offline.length ? h`<div class="tag warn offline">${esc(rows[0].offline.map(offlineText).join(', '))}</div>` : ''}
    ${offN ? h`<div class="small warn-text"><b>שים לב:</b> ${OFFLINE_WARN}.</div>` : ''}
    <div class="row"><button class="primary danger-bg" value="ok">${places ? 'הסרה מכל ' + rows.length + ' המקומות' : 'הסרה מהסלוט'}</button><button value="cancel" formnovalidate>ביטול</button></div></form>`;
  const ok = await openDialog(inner, (d, done) => {
    $('form', d).onsubmit = (e) => { e.preventDefault(); done(e.submitter && e.submitter.value === 'ok'); };
  }, 'wide');
  if (!ok) return;
  const { error } = await db.from('creatives').delete().in('id', rows.map((r) => r.id));
  if (!error) playlistChanged(places ? places.map((x) => x.slots && x.slots.group_id) : [screensHere.length ? screensHere[0].group_id : c.group_id]);
  if (!fail(error, 'הסרה')) { toast(`הוסר${places ? ` מ-${rows.length} מקומות` : ' מהסלוט'}. המסכים המחוברים יתעדכנו תוך 2-3 דקות${offN ? `. ${offN} מסכים ללא תקשורת יתעדכנו כשיחזרו לרשת` : ''}`, offN ? 7000 : 4000); route(); }
}

// ------------------------------------------------------------------ graphics bank
let bankFilter = { q: '', kind: '', size: '', from: '', to: '', use: '' }, bankOf = '';

// ctx: a client's bank (clientBank): {client, folder, folders, noFolder, head}. Without it, all of the bank.
async function bankPage(ctx = null) {
  const client = ctx && ctx.client, folder = ctx && ctx.folder;
  const place = ctx ? client.id + (folder ? folder.id : '') : '';
  if (bankOf !== place) { bankOf = place; bankFilter = { q: '', kind: '', size: '', from: '', to: '', use: '' }; }
  let mine = db.from('media').select('*').order('created_at', { ascending: false });
  if (ctx) mine = mine.eq('client_id', client.id);
  if (folder) mine = mine.eq('folder_id', folder.id); else if (ctx && ctx.noFolder) mine = mine.is('folder_id', null);
  const [mq, cq, sq, gq] = await Promise.all([
    mine,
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
  const bstep = (t) => { const el = $('#bprog'); if (el) el.textContent = t; };

  const actions = h`<div class="row hero-actions"><label class="btn ${folder ? '' : 'primary'}">${ICON.upload}${folder ? 'העלאה לתיקייה' : 'העלאה לבנק'}<input type="file" accept="${ACCEPT}" multiple hidden id="bupbank"></label>
      <label class="btn">${ICON.upload}העלאה ושיבוץ לכמה רשימות<input type="file" accept="${ACCEPT}" multiple hidden id="bup"></label>${ctx ? '<button id="bfrom">מהבנק הכללי</button>' : ''}</div>`;
  app.innerHTML = h`${ctx ? ctx.head + h`<div class="row" style="margin-bottom:12px">${actions}</div>` : h`<div class="hero"><div><h1>בנק גרפיקות</h1>
      <div class="muted small">כל קובץ שעלה למערכת נמצא כאן פעם אחת, גם אם הוא משובץ בכמה סלוטים. משבצים מכאן בלי להעלות שוב. שיבוץ מכאן ליותר מרשימה אחת הוא שיבוץ משותף.</div></div>
      <span class="spacer"></span>
      ${actions}</div>`}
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

  const moveMedia = async (row, ids = [...selected]) => {
    for (let i = 0; i < ids.length; i += 100) if (fail((await db.from('media').update(row).in('id', ids.slice(i, i + 100))).error, 'העברה')) return;
    toast(ids.length === 1 ? 'הגרפיקה הועברה' : ids.length + ' גרפיקות הועברו'); route();
  };
  const drawBar = (list) => {
    $('#selbar').innerHTML = h`<span class="small muted">${list.length} מתוך ${media.length} גרפיקות</span>
      ${list.length ? h`<button id="selall" class="link">בחירת כל ${list.length} התוצאות</button>` : ''}
      ${selected.size ? h`<b class="small">נבחרו ${selected.size}</b><button id="selnone" class="link">ביטול בחירה</button>
        <span class="spacer"></span>${ctx ? '<button id="tofolder">העברה לתיקייה</button><button id="tobank">הוצאה מהלקוח</button>' : ''}<button class="primary" id="assign">שבץ לכמה רשימות</button><button class="danger" id="delsel">מחיקה...</button>` : ''}`;
    if ($('#selall')) $('#selall').onclick = () => { list.forEach((m) => selected.add(m.id)); draw(); };
    if ($('#selnone')) $('#selnone').onclick = () => { selected.clear(); draw(); };
    if ($('#assign')) $('#assign').onclick = () => assignFromBank(media.filter((m) => selected.has(m.id)), bstep, null, client);
    if ($('#tofolder')) $('#tofolder').onclick = async () => {
      const f = await formDialog('העברה לתיקייה', [{ name: 'f', label: 'תיקייה', type: 'select', value: '', options: [...ctx.folders.map((x) => [x.id, x.name]), ['', 'בלי תיקייה']] }], 'העברה', ctx.folders.length ? '' : 'עוד אין ללקוח תיקיות.');
      if (f) moveMedia({ folder_id: f.f || null });
    };
    if ($('#tobank')) $('#tobank').onclick = async () => { if (await confirmBox(`להוציא ${selected.size} גרפיקות מהבנק של "${client.name}"? הן נשארות בבנק הכללי, ומה שמתנגן ממשיך להתנגן.`)) moveMedia({ client_id: null, folder_id: null }); };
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
      : '<div class="empty"><b>עוד לא הועלו גרפיקות</b><br><label class="btn primary">העלאה<input type="file" accept="' + ACCEPT + '" multiple hidden data-up></label></div>');
    drawBar(list);
    if ($('[data-clear]')) $('[data-clear]').onclick = () => $('#fclear').click();
    if ($('[data-up]')) $('[data-up]').onchange = (e) => $('#bupbank').onchange(e);
    $$('[data-m]').forEach((el) => {
      const m = media.find((x) => x.id === el.dataset.m);
      $('[data-sel]', el).onchange = (e) => { e.target.checked ? selected.add(m.id) : selected.delete(m.id); el.classList.toggle('sel', e.target.checked); drawBar(list); };
      $('[data-a=assign]', el).onclick = () => assignFromBank([m], bstep, null, client);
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
  const upload = (bankOnly) => async (e) => {
    const n = await uploadToPlaylists(e.target.files, bstep, null, { bankOnly, client, owner: ctx ? { client_id: client.id, folder_id: folder ? folder.id : null } : {} });
    e.target.value = '';
    if (n) route();
  };
  $('#bupbank').onchange = upload(true);
  $('#bup').onchange = upload(false);
  if ($('#bfrom')) $('#bfrom').onclick = async () => {
    const q = await db.from('media').select('*').is('client_id', null).order('created_at', { ascending: false });
    if (fail(q.error, 'טעינת הבנק')) return;
    if (!q.data.length) { toast('אין בבנק הכללי גרפיקות בלי לקוח'); return; }
    const ids = await tickDialog('גרפיקות מהבנק הכללי', 'גרפיקות שעוד לא שייכות לאף לקוח. הן ייכנסו ' + (folder ? 'לתיקייה "' + esc(folder.name) + '"' : 'לבנק של "' + esc(client.name) + '"') + '.',
      q.data.map((m) => ({ id: m.id, text: m.name, html: h`<span class="tickpic"><img loading="lazy" src="${esc(thumbOf(m))}" alt=""><span><b>${esc(m.name)}</b><br><span class="meta">${dims(m.width, m.height)}</span></span></span>` })), 'הוספה');
    if (ids) moveMedia({ client_id: client.id, folder_id: folder ? folder.id : null }, ids);
  };
  draw();
}

// Assign bank graphics: a file is made for each playlist size (when it is not there yet), then
// the creatives. only: {groupId, slotId} = from a slot, to that playlist alone; otherwise 2 or
// more playlists make a shared assignment. A graphic whose file can't be made is not assigned.
async function assignFromBank(items, onStep, only = null, client = null) {
  if (!items.length) return;
  const res = await assignDialog(items, only ? 'הוספה מהבנק' : 'שיבוץ לכמה רשימות', { only, client });
  if (!res) return;
  const groups = res.targets.map((t) => t.group);
  let n = 0;
  const errors = [];
  const label = items.length === 1 ? items[0].name : '';
  for (const m of items) {
    try {
      const variants = await variantsFor([m], groups, onStep);
      n += await applyAssign([m], res, variants, { shared: !only, label });
    } catch (e) { errors.push(m.name + ': ' + ((e && e.message) || e)); }
  }
  onStep('');
  if (errors.length) fail(new Error(errors.slice(0, 3).join(' · ') + (errors.length > 3 ? '...' : '')), errors.length + ' גרפיקות לא שובצו');
  if (n) toast(`נוספו ${n} קריאייטיבים ב-${res.targets.length} רשימות ניגון${!only && res.targets.length > 1 ? ' (שיבוץ משותף)' : ''}. המסכים יתעדכנו תוך 2-3 דקות`, 4000);
  if (n || errors.length) route();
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
  const scq = await db.from('screens').select(SCREEN_COLS).in('group_id', [...new Set(sq.data.map((s) => s.group_id))]).order('name');
  if (fail(scq.error, 'טעינה')) return null;
  return offlineScreens(scq.data);
}
// The playlists where these bank graphics play now.
async function groupsOfMedia(mediaIds) {
  const cq = await db.from('creatives').select('slots(group_id)').in('media_id', mediaIds);
  return cq.error ? [] : [...new Set(cq.data.map((c) => c.slots && c.slots.group_id).filter(Boolean))];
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
    if (!(await confirmBox(`${inUse.length} מהגרפיקות משובצות עכשיו:\n${where}\n\nהן יירדו מכל הסלוטים ומהמסכים המחוברים (תוך 2-3 דקות), והקבצים יימחקו סופית.${offText}\n\nלהמשיך?`))) return;
  }
  const touched = inUse.length ? await groupsOfMedia(inUse.map((m) => m.id)) : [];
  try {
    for (let i = 0; i < chosen.length; i += 100) {
      const part = chosen.slice(i, i + 100);
      // the files made for each playlist size go too (their rows go with the graphic)
      const vq = await db.from('media_variants').select('file_path,poster_path').in('media_id', part.map((m) => m.id));
      if (vq.error) throw vq.error;
      const { error } = await db.from('media').delete().in('id', part.map((m) => m.id));
      if (error) throw error;
      const paths = [...new Set([...part, ...vq.data].flatMap((m) => [m.file_path, m.poster_path].filter(Boolean)))];
      const rm = await db.storage.from('media').remove(paths);
      if (rm.error) console.warn('storage remove', rm.error);
    }
    toast(`נמחקו ${chosen.length} גרפיקות`);
    playlistChanged(touched);
  } catch (e) { fail(e, 'מחיקה'); }
  route();
}

// ------------------------------------------------------------------ clients ("ניהול סניפים", PRD 4.1.5)
// A client has screens, playlists and a bank of its own with folders. Playlists open in the usual
// playlist page. Folders add two things: a smart upload, and taking a folder off all the screens.
const clientUrl = (id, tab = 'playlists') => '#/branches/' + id + '/' + tab;
const uniqueName = (error, what) => (error && error.code === '23505' ? new Error('כבר יש ' + what + ' בשם הזה') : error);
const nScreens = (n) => (n === 1 ? 'מסך אחד' : n + ' מסכים');
const nGraphics = (n) => (n === 1 ? 'גרפיקה אחת' : n + ' גרפיקות');
const nLists = (n) => (n === 1 ? 'רשימת ניגון אחת' : n + ' רשימות ניגון');
const inLists = (n) => (n === 1 ? 'ברשימת ניגון אחת' : 'ב-' + n + ' רשימות ניגון');

async function clientsPage() {
  const [cl, g, s, m] = await Promise.all([
    db.from('clients').select('*').order('name'),
    db.from('groups').select('id,client_id'),
    db.from('screens').select('*'),
    allRows((a, b) => db.from('media').select('id,client_id').not('client_id', 'is', null).order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error })),
  ]);
  if (fail(cl.error || g.error || s.error || m.error, 'טעינה')) return;
  const of = (rows, id) => rows.filter((x) => x.client_id === id);
  const free = g.data.filter((x) => !x.client_id).length;
  app.innerHTML = h`<div class="hero"><div><h1>ניהול סניפים</h1>
      <div class="muted small">לכל לקוח יש כאן המסכים, רשימות הניגון ובנק הגרפיקות שלו. לחיצה על לקוח פותחת אותם.</div></div>
      <span class="spacer"></span><button class="primary" id="addc">${ICON.plus}לקוח חדש</button></div>
    ${cl.data.length > 6 ? '<div class="card toolbar"><input type="search" id="cq" placeholder="חיפוש לקוח" aria-label="חיפוש לקוח" autocomplete="off"></div>' : ''}
    <div class="clients">${cl.data.map((c) => {
      const scr = of(s.data, c.id), on = scr.filter((x) => screenState(x).cls === 'ok').length;
      return h`<div class="card clientrow" data-c="${c.id}" data-name="${esc(c.name.toLowerCase())}">
        <a class="gname" href="${clientUrl(c.id)}">${esc(c.name)}</a>
        <span class="chips"><a class="chip link" href="${clientUrl(c.id, 'screens')}"><span class="dot ${scr.length ? (on === scr.length ? 'ok' : 'warn') : ''}"></span>${on}/${scr.length} מסכים מחוברים</a>
          <a class="chip link" href="${clientUrl(c.id)}">${of(g.data, c.id).length} רשימות ניגון</a><a class="chip link" href="${clientUrl(c.id, 'bank')}">${of(m.data, c.id).length} גרפיקות</a></span>
        <span class="spacer"></span><button data-a="rename">שם</button><button class="icon danger" data-a="del" title="מחיקת הלקוח" aria-label="מחיקת הלקוח ${esc(c.name)}">${ICON.trash}</button></div>`;
    }).join('') || '<div class="empty"><b>עוד אין לקוחות</b><br>מוסיפים לקוח, ואז משייכים לו רשימות ניגון, מסכים וגרפיקות.</div>'}</div>
    ${cl.data.length && free ? h`<p class="small muted">${nLists(free)} במערכת בלי לקוח. השיוך נעשה בתוך הלקוח, ב"רשימות ניגון".</p>` : ''}`;
  if ($('#cq')) $('#cq').oninput = (e) => { const q = e.target.value.trim().toLowerCase(); $$('[data-c]').forEach((el) => { el.hidden = !el.dataset.name.includes(q); }); };
  $('#addc').onclick = async () => {
    const f = await formDialog('לקוח חדש', [{ name: 'name', label: 'שם הלקוח', required: true }], 'יצירה');
    if (!f || !f.name.trim()) return;
    const { data, error } = await db.from('clients').insert({ name: f.name.trim() }).select().single();
    if (!fail(uniqueName(error, 'לקוח'), 'יצירת לקוח')) location.hash = clientUrl(data.id);
  };
  $$('[data-c]').forEach((el) => {
    const c = cl.data.find((x) => x.id === el.dataset.c);
    el.onclick = (e) => { if (!e.target.closest('a, button')) location.hash = clientUrl(c.id); };
    $('[data-a=rename]', el).onclick = async () => {
      const f = await formDialog('שינוי שם לקוח', [{ name: 'name', label: 'שם הלקוח', value: c.name, required: true }]);
      if (!f || !f.name.trim()) return;
      const { error } = await db.from('clients').update({ name: f.name.trim() }).eq('id', c.id);
      if (!fail(uniqueName(error, 'לקוח'), 'שמירה')) route();
    };
    $('[data-a=del]', el).onclick = async () => {
      if (!(await confirmBox(`למחוק את הלקוח "${c.name}"?\nהמסכים, רשימות הניגון והגרפיקות שלו נשארים במערכת בלי לקוח, והמסכים ממשיכים לנגן כרגיל. התיקיות שלו נמחקות.`))) return;
      const { error } = await db.from('clients').delete().eq('id', c.id);
      if (!fail(error, 'מחיקה')) { toast('הלקוח נמחק'); route(); }
    };
  });
}

// The top of a client's three pages.
const clientHead = (client, tab) => h`<div class="crumbs"><a href="#/branches">כל הלקוחות</a> ‹ ${esc(client.name)}</div>
  <h1>${esc(client.name)}</h1>
  <nav class="tabs linktabs" aria-label="${esc(client.name)}">${[['screens', 'מסכים'], ['playlists', 'רשימות ניגון'], ['bank', 'בנק גרפיקות']]
    .map(([k, t]) => h`<a href="${clientUrl(client.id, k)}" class="${k === tab ? 'on' : ''}" ${k === tab ? 'aria-current="page"' : ''}>${t}</a>`).join('')}</nav>`;

async function clientPage(id, tab, params) {
  const { data: client, error } = await db.from('clients').select('*').eq('id', id).maybeSingle();
  if (fail(error, 'טעינה')) return;
  if (!client) { app.innerHTML = '<div class="empty"><b>הלקוח לא נמצא</b><br><a class="btn" href="#/branches">לכל הלקוחות</a></div>'; return; }
  if (tab === 'screens') await clientScreens(client);
  else if (tab === 'bank') await clientBank(client, params);
  else await clientPlaylists(client);
}

// A list to tick from, with a search box. rows: [{id, text (searched), html}]. Resolves to the
// ticked ids, or null.
function tickDialog(title, intro, rows, okText) {
  return openDialog(h`<h2 style="margin:0">${esc(title)}</h2><p class="small muted">${intro}</p>
    <input type="search" data-q placeholder="חיפוש" aria-label="חיפוש" autocomplete="off" style="width:100%;margin-bottom:8px">
    <div class="picklist">${rows.map((r) => h`<label class="pick-row" data-t="${esc(r.text.toLowerCase())}"><input type="checkbox" value="${esc(r.id)}"><span>${r.html}</span></label>`).join('')}</div>
    <div class="row" style="margin-top:14px"><button class="primary" data-a="ok" disabled>${esc(okText)}</button><button data-a="cancel">ביטול</button></div>`, (d, done) => {
    const ticked = () => $$('.picklist input:checked', d).map((x) => x.value), ok = $('[data-a=ok]', d);
    $('[data-q]', d).oninput = (e) => { const q = e.target.value.trim().toLowerCase(); $$('[data-t]', d).forEach((el) => { el.hidden = !el.dataset.t.includes(q); }); };
    $('.picklist', d).onchange = () => { const n = ticked().length; ok.disabled = !n; ok.textContent = okText + (n ? ' (' + n + ')' : ''); };
    ok.onclick = () => done(ticked());
    $('[data-a=cancel]', d).onclick = () => done(null);
  }, 'wide');
}

// ---- a client's screens
async function clientScreens(client) {
  await refreshVnnox();
  const [s, g] = await Promise.all([db.from('screens').select('*').order('name'), db.from('groups').select('*').order('name')]);
  if (fail(s.error || g.error, 'טעינה')) return;
  const groups = Object.fromEntries(g.data.map((x) => [x.id, x])), lists = g.data.filter((x) => x.client_id === client.id);
  const mine = s.data.filter((x) => x.client_id === client.id);
  const okN = mine.filter((x) => screenState(x).cls === 'ok').length;
  app.innerHTML = h`${clientHead(client, 'screens')}
    <div class="row" style="margin-bottom:12px"><span class="chip"><span class="dot ${mine.length ? (okN === mine.length ? 'ok' : 'warn') : ''}"></span>${okN}/${mine.length} מחוברים</span>
      <span class="spacer"></span><button class="primary" id="adds">${ICON.plus}שיוך מסכים ללקוח</button></div>
    ${mine.length ? h`<div class="tablewrap"><table class="status players"><thead><tr><th>מסך</th><th>סניף</th><th>גודל</th><th>רשימת ניגון</th><th>מצב</th><th></th></tr></thead><tbody>
      ${mine.map((x) => { const st = screenState(x), grp = groups[x.group_id]; return h`<tr data-s="${x.id}">
        <td data-l="מסך"><b>${esc(x.name)}</b>${x.vnnox_name && x.vnnox_name !== x.name ? h`<div class="meta">${esc(x.vnnox_name)}</div>` : ''}</td>
        <td data-l="סניף" class="small">${esc((grp && [grp.branch, grp.region].filter(Boolean).join(' · ')) || '')}</td>
        <td data-l="גודל" class="small">${x.width ? dims(x.width, x.height) : ''}</td>
        <td data-l="רשימת ניגון">${grp ? h`<a href="#/group/${grp.id}">${esc(grp.name)}</a>` : '<span class="muted small">לא משויך</span>'}</td>
        <td data-l="מצב" class="small"><span class="dot ${st.cls}"></span>${esc(st.text)}${st.off ? h`<div class="meta">${fmtAgo(st.off)}</div>` : ''}</td>
        <td><div class="row"><button data-a="move">${grp ? 'העברה לרשימה' : 'שיוך לרשימה'}</button>${grp && grp.client_id ? '' : '<button data-a="out">הסרה מהלקוח</button>'}</div></td></tr>`; }).join('')}</tbody></table></div>`
      : '<div class="empty"><b>עוד אין מסכים ללקוח הזה</b><br>משייכים מסכים בכפתור למעלה. מסכים של רשימת ניגון ששייכת ללקוח מופיעים כאן לבד.</div>'}`;

  $('#adds').onclick = async () => {
    const { players } = await vnnoxPlayers();
    const known = new Set(s.data.filter((x) => x.vnnox_sn).map((x) => x.vnnox_sn.trim().toLowerCase()));
    // a screen in another client's playlist belongs there, so it is not offered
    const rows = [
      ...s.data.filter((x) => x.client_id !== client.id && !(groups[x.group_id] && groups[x.group_id].client_id)).map((x) => ({ id: 's:' + x.id, text: [x.name, x.vnnox_name, x.vnnox_sn].join(' '),
        html: h`<b>${esc(x.name)}</b> <span class="meta">${groups[x.group_id] ? 'ברשימה "' + esc(groups[x.group_id].name) + '"' : 'לא משויך לרשימה'}${x.client_id ? ' · עובר מלקוח אחר' : ''}</span>` })),
      ...players.filter((p) => !known.has(p.sn.toLowerCase())).map((p) => ({ id: 'p:' + p.sn, text: [p.name, p.product, p.sn].join(' '),
        html: h`<span class="dot ${p.online ? 'ok' : 'bad'}"></span><b>${esc(p.name)}</b> <span class="meta">${esc(p.product)} · <bdi dir="ltr">${esc(p.sn)}</bdi> · נגן Vnnox שעוד לא במערכת</span>` })),
    ];
    if (!rows.length) { toast('אין מסכים פנויים. מסך שנמצא ברשימה של לקוח אחר מעבירים מהרשימה שלו', 5000); return; }
    const ids = await tickDialog('שיוך מסכים ל"' + client.name + '"', 'השיוך ללקוח לא משנה את מה שמתנגן במסך.', rows, 'שיוך');
    if (!ids) return;
    const old = ids.filter((x) => x.startsWith('s:')).map((x) => x.slice(2)), sns = new Set(ids.filter((x) => x.startsWith('p:')).map((x) => x.slice(2)));
    if (old.length && fail((await db.from('screens').update({ client_id: client.id }).in('id', old)).error, 'שיוך')) return;
    if (sns.size) {
      const { error } = await db.from('screens').insert(players.filter((p) => sns.has(p.sn)).map((p) => ({ client_id: client.id, name: p.name || p.sn, vnnox_sn: p.sn, vnnox_name: p.name || null })));
      if (fail(error, 'הוספת מסכים')) return;
      vnnoxAt = 0;
    }
    toast('שויכו ' + nScreens(ids.length)); route();
  };
  $$('[data-s]').forEach((tr) => {
    const x = mine.find((y) => y.id === tr.dataset.s);
    $('[data-a=move]', tr).onclick = async () => {
      const to = lists.filter((y) => y.id !== x.group_id);
      if (!to.length) { toast('אין ללקוח רשימת ניגון אחרת. יוצרים אותה ב"רשימות ניגון"', 5000); return; }
      const f = await formDialog('רשימת ניגון ל"' + x.name + '"', [{ name: 'g', label: 'רשימת ניגון', type: 'select', value: '', options: to.map((y) => [y.id, y.name + (y.width ? ' · ' + dimsText(y.width, y.height) : '')]) }], 'שיוך', 'המסך יקבל את הגודל של הרשימה.');
      const grp = f && groups[f.g];
      if (!grp || (x.vnnox_sn && !(await joinLive(grp, 1)))) return;
      const { error } = await db.from('screens').update({ group_id: grp.id, width: null, height: null }).eq('id', x.id);
      if (!fail(error, 'שיוך')) { playlistChanged([grp.id]); route(); }
    };
    // a screen in one of the client's playlists belongs to the client through it: no button
    const out = $('[data-a=out]', tr);
    if (out) out.onclick = async () => {
      const { error } = await db.from('screens').update({ client_id: null }).eq('id', x.id);
      if (!fail(error, 'שמירה')) route();
    };
  });
}

// ---- a client's playlists, sorted under branch, size or region
const NO_VALUE = 'לא הוגדר';
const GROUP_BY = { branch: ['סניף', (g) => g.branch || NO_VALUE], size: ['רזולוציה', (g) => (sizeOf(g) ? dimsText(g.width, g.height) : NO_VALUE)], region: ['אזור', (g) => g.region || NO_VALUE] };
const branchFields = (g = {}) => [
  { name: 'branch', label: 'סניף (לא חובה)', value: g.branch || '' },
  { name: 'region', label: 'אזור בארץ (לא חובה)', value: g.region || '', placeholder: 'למשל צפון, מרכז, דרום' },
];
const branchRow = (f) => ({ branch: f.branch.trim() || null, region: f.region.trim() || null });
async function clientPlaylists(client) {
  const [g, s, c] = await Promise.all([db.from('groups').select('*').order('name'), db.from('screens').select('*'), clientContent(client.id)]);
  if (fail(g.error || s.error || c.error, 'טעינה')) return;
  const lists = g.data.filter((x) => x.client_id === client.id), nowAt = minIL();
  let by = sessionStorage.getItem('branch_by');
  if (!GROUP_BY[by]) by = 'branch';
  app.innerHTML = h`${clientHead(client, 'playlists')}
    <div class="row" style="margin-bottom:16px"><input type="search" id="lq" placeholder="חיפוש לפי שם, סניף או אזור" aria-label="חיפוש רשימת ניגון" autocomplete="off">
      <label class="row small">סידור לפי <select id="lby">${Object.entries(GROUP_BY).map(([k, [t]]) => h`<option value="${k}" ${k === by ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <span class="spacer"></span><button id="addold">שיוך רשימות קיימות</button><button class="primary" id="addl">${ICON.plus}רשימת ניגון חדשה</button></div>
    <div id="lists"></div>`;
  const card = (grp) => {
    const scr = s.data.filter((x) => x.group_id === grp.id), on = scr.filter((x) => screenState(x).cls === 'ok').length;
    const n = c.data.filter((x) => x.slots.group_id === grp.id && x.enabled && x.slots.enabled && !isOver(x, nowAt)).length;
    return h`<div class="card groupcard" data-href="#/group/${grp.id}">
      <div class="row nowrap"><a class="gname" href="#/group/${grp.id}">${esc(grp.name)}</a><span class="spacer"></span>${sizeChip(grp)}</div>
      <div class="shape">${frame(grp, '', 220, 70)}</div>
      <div class="chips"><span class="chip"><span class="dot ${scr.length ? (on === scr.length ? 'ok' : 'warn') : ''}"></span>${on}/${scr.length} מחוברים</span><span class="chip">${n} תכנים</span>
        ${grp.live ? '<span class="chip">פעילה במסכים</span>' : ''}${[grp.branch, grp.region].filter(Boolean).map((t) => h`<span class="chip">${esc(t)}</span>`).join('')}</div>
      <div class="row cardfoot"><button data-edit="${grp.id}">סניף ואזור</button><button class="link small" data-out="${grp.id}">הסרה מהלקוח</button></div></div>`;
  };
  const draw = () => {
    const q = $('#lq').value.trim().toLowerCase(), key = GROUP_BY[by][1], parts = new Map();
    for (const x of lists) if ([x.name, x.branch, x.region].some((t) => t && t.toLowerCase().includes(q))) parts.set(key(x), [...(parts.get(key(x)) || []), x]);
    const names = [...parts.keys()].sort((a, b) => (a === NO_VALUE) - (b === NO_VALUE) || a.localeCompare(b, 'he', { numeric: true }));
    const plain = names.length === 1 && names[0] === NO_VALUE; // nothing to sort by yet
    $('#lists').innerHTML = names.map((n) => h`${plain ? '' : h`<h2 class="parthead">${esc(n)} <span class="muted small">${parts.get(n).length}</span></h2>`}<div class="grid">${parts.get(n).map(card).join('')}</div>`).join('')
      || (lists.length ? '<div class="empty">אין רשימת ניגון שמתאימה לחיפוש.</div>' : '<div class="empty"><b>עוד אין רשימות ניגון ללקוח הזה</b><br>יוצרים רשימה חדשה, או משייכים רשימות שכבר קיימות במערכת.</div>');
    $$('#lists [data-href]').forEach((el) => { el.onclick = (e) => { if (!e.target.closest('a, button')) location.hash = el.dataset.href; }; });
    $$('#lists [data-edit]').forEach((b) => { b.onclick = async () => {
      const x = lists.find((y) => y.id === b.dataset.edit);
      const f = await formDialog('סניף ואזור: ' + x.name, branchFields(x));
      if (f && !fail((await db.from('groups').update(branchRow(f)).eq('id', x.id)).error, 'שמירה')) route();
    }; });
    $$('#lists [data-out]').forEach((b) => { b.onclick = async () => {
      const x = lists.find((y) => y.id === b.dataset.out);
      if (!(await confirmBox(`להוציא את "${x.name}" מהלקוח "${client.name}"? הרשימה ממשיכה להתנגן כרגיל, והמסכים והגרפיקות שלה נשארים אצל הלקוח.`))) return;
      if (!fail((await db.from('groups').update({ client_id: null }).eq('id', x.id)).error, 'שמירה')) route();
    }; });
  };
  $('#lq').oninput = draw;
  $('#lby').onchange = (e) => { by = e.target.value; sessionStorage.setItem('branch_by', by); draw(); };
  $('#addl').onclick = async () => {
    const f = await formDialog('רשימת ניגון חדשה ל"' + client.name + '"', [...playlistFields(), ...branchFields()], 'יצירה', 'כל המסכים ברשימה באותו גודל. לפי הגודל הזה ההעלאה החכמה מתאימה לה גרפיקות.');
    if (!f) return;
    const { data, error } = await db.from('groups').insert({ ...playlistRow(f), ...branchRow(f), client_id: client.id }).select().single();
    if (!fail(error, 'יצירת רשימת ניגון')) location.hash = '#/group/' + data.id;
  };
  $('#addold').onclick = async () => {
    const free = g.data.filter((x) => !x.client_id);
    if (!free.length) { toast('כל רשימות הניגון כבר שייכות ללקוחות'); return; }
    const ids = await tickDialog('שיוך רשימות ל"' + client.name + '"', 'המסכים של הרשימות, והגרפיקות שלהן שעוד אין להן לקוח, ישויכו ללקוח יחד איתן. מה שמתנגן לא משתנה.',
      free.map((x) => ({ id: x.id, text: x.name, html: h`<b>${esc(x.name)}</b> ${sizeChip(x)}` })), 'שיוך');
    if (ids && !fail((await db.from('groups').update({ client_id: client.id }).in('id', ids)).error, 'שיוך')) { toast('שויכו ' + nLists(ids.length)); route(); }
  };
  draw();
}
// Every creative in the client's playlists, with its slot.
const clientContent = (clientId) => allRows((a, b) => db.from('creatives').select('id,media_id,name,enabled,start_date,start_time,end_date,end_time,drop_after_end,slots!inner(group_id,enabled,groups!inner(client_id))')
  .eq('slots.groups.client_id', clientId).order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error }));

// ---- a client's bank: the usual bank page with folders above it
async function clientBank(client, params) {
  const [fq, mq] = await Promise.all([db.from('media_folders').select('*').eq('client_id', client.id).order('name'),
    allRows((a, b) => db.from('media').select('id,folder_id').eq('client_id', client.id).order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error }))]);
  if (fail(fq.error || mq.error, 'טעינת הבנק')) return;
  const folders = fq.data, want = params.get('f'), folder = folders.find((x) => x.id === want) || null;
  const cur = folder ? folder.id : want === 'none' ? 'none' : '';
  const count = (id) => mq.data.filter((m) => (m.folder_id || 'none') === id).length;
  const url = (f) => clientUrl(client.id, 'bank') + (f ? '?f=' + f : '');
  const tile = (f, name, n) => h`<a class="folder ${f === cur ? 'on' : ''}" href="${url(f)}" ${f === cur ? 'aria-current="true"' : ''}>${ICON.folder}<span class="name">${esc(name)}</span><span class="meta">${n}</span></a>`;
  const head = h`${clientHead(client, 'bank')}
    <div class="folders">${tile('', 'כל הגרפיקות', mq.data.length)}${folders.map((f) => tile(f.id, f.name, count(f.id))).join('')}
      ${folders.length && count('none') ? tile('none', 'בלי תיקייה', count('none')) : ''}<button id="newf">${ICON.plus}תיקייה חדשה</button></div>
    ${folder ? h`<div class="card row folderbar"><h2>${esc(folder.name)}</h2><span class="spacer"></span>
      <button class="primary" id="smart">${ICON.send}העלאה חכמה</button><button class="danger" id="foff">הסרה מכל המסכים</button>
      <button id="fname">שם</button><button class="icon danger" id="fdel" title="מחיקת התיקייה" aria-label="מחיקת התיקייה">${ICON.trash}</button></div>` : ''}`;
  await bankPage({ client, folder, folders, noFolder: cur === 'none', head });
  const folderForm = async (f) => {
    const r = await formDialog(f ? 'שינוי שם תיקייה' : 'תיקייה חדשה', [{ name: 'name', label: 'שם התיקייה', value: f ? f.name : '', required: true, placeholder: 'למשל קמפיין חורף' }], f ? 'שמירה' : 'יצירה');
    if (!r || !r.name.trim()) return;
    const q = f ? db.from('media_folders').update({ name: r.name.trim() }).eq('id', f.id) : db.from('media_folders').insert({ client_id: client.id, name: r.name.trim() });
    const { data, error } = await q.select().single();
    if (fail(uniqueName(error, 'תיקייה'), 'שמירה')) return;
    if (f) route(); else location.hash = url(data.id);
  };
  if (!$('#newf')) return; // the bank did not load
  $('#newf').onclick = () => folderForm(null);
  if (!folder) return;
  $('#fname').onclick = () => folderForm(folder);
  $('#fdel').onclick = async () => {
    if (!(await confirmBox(`למחוק את התיקייה "${folder.name}"? הגרפיקות שבה נשארות בבנק בלי תיקייה, ומה שמתנגן ממשיך להתנגן.`))) return;
    if (!fail((await db.from('media_folders').delete().eq('id', folder.id)).error, 'מחיקה')) location.hash = url('');
  };
  $('#smart').onclick = () => smartUpload(client, folder);
  $('#foff').onclick = () => removeFolder(folder);
}

// ---- lists of playlists to approve, shared by the smart upload and the removal
// A row for each playlist, all ticked. The search box hides rows; "סימון הכל" works on what is shown.
const listRow = (g, screens, body, on = true) => h`<div class="pl-row srow" data-g="${g.id}" data-t="${esc([g.name, g.branch, g.region, g.width + 'x' + g.height].filter(Boolean).join(' ').toLowerCase())}">
  <label class="row nowrap"><input type="checkbox" data-pick ${on ? 'checked' : ''}><b class="name">${esc(g.name)}</b>${sizeChip(g)}</label>
  <span class="meta">${[g.branch, g.region].filter(Boolean).map(esc).concat(screens.length ? nScreens(screens.length) : 'אין מסכים', g.live ? [] : 'הרשימה לא הופעלה במסכים').join(' · ')}</span>
  <div class="sbody">${body}</div></div>`;
const listTools = (n) => (n > 1 ? h`<div class="row small"><label class="row"><input type="checkbox" data-all> סימון הכל</label>
  ${n > 6 ? '<input type="search" data-q placeholder="חיפוש לפי שם, סניף, אזור או גודל" aria-label="חיפוש" autocomplete="off" style="flex:1">' : ''}</div>` : '');
function wireList(d, changed) {
  const rows = $$('.srow', d), all = $('[data-all]', d), q = $('[data-q]', d);
  const pick = (r) => $('[data-pick]', r);
  const sync = () => {
    const shown = rows.filter((r) => !r.hidden && !pick(r).disabled);
    if (all) { all.checked = shown.length > 0 && shown.every((r) => pick(r).checked); all.indeterminate = !all.checked && shown.some((r) => pick(r).checked); }
    changed(rows.filter((r) => pick(r).checked));
  };
  rows.forEach((r) => { pick(r).addEventListener('change', sync); });
  if (all) all.onchange = () => { const v = all.checked; rows.forEach((r) => { if (!r.hidden && !pick(r).disabled) pick(r).checked = v; }); sync(); };
  if (q) q.oninput = () => { const t = q.value.trim().toLowerCase().replace(/[×*]/g, 'x'); rows.forEach((r) => { r.hidden = !r.dataset.t.includes(t); }); sync(); };
  return sync;
}

// Smart upload (PRD 4.1.5): scans the sizes of the folder's graphics, offers the client's playlists
// they suit (all ticked), and publishes to the ones that stay ticked: next to what is there, or
// instead of it. The files for every playlist are made first; the server then publishes them all
// together (smart_publish), so a file that fails publishes nothing.
async function smartUpload(client, folder) {
  const [mq, gq, sq, cq] = await Promise.all([
    allRows((a, b) => db.from('media').select('*').eq('folder_id', folder.id).order('created_at').order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error })),
    db.from('groups').select('*').eq('client_id', client.id).order('name'),
    db.from('screens').select('*').not('group_id', 'is', null), clientContent(client.id)]);
  if (fail(mq.error || gq.error || sq.error || cq.error, 'טעינה')) return;
  if (!mq.data.length) { toast('התיקייה ריקה. קודם מעלים אליה גרפיקות'); return; }
  const { rows, lonely, rest } = scanFolder(mq.data, gq.data), nowAt = minIL();
  const byId = Object.fromEntries(gq.data.map((g) => [g.id, g]));
  const screensOf = (id) => sq.data.filter((x) => x.group_id === id);
  const content = (id) => cq.data.filter((c) => c.slots.group_id === id);
  const has = new Set(cq.data.filter((c) => !c.drop_after_end && !isOver(c, nowAt)).map((c) => c.slots.group_id + '|' + c.media_id));
  const note = (list, text) => (list.length ? h`<details class="small"><summary>${text}</summary><div class="meta">${list.join('<br>')}</div></details>` : '');
  const chip = (g, f) => h`<label class="schip"><input type="checkbox" data-m="${f.m.id}">${frame(g, thumbOf(f.m), 72, 44)}<span><span class="name">${esc(f.m.name)}</span>
    <span class="meta">${f.exact ? 'גודל מדויק' : dims(f.m.width, f.m.height) + ', יותאם'}${has.has(g.id + '|' + f.m.id) ? ' · <span class="warn">כבר ברשימה</span>' : ''}</span></span></label>`;
  const n = await openDialog(h`<form method="dialog"><h2 style="margin:0">העלאה חכמה: ${esc(folder.name)}</h2>
    <div class="small muted">${nGraphics(mq.data.length)} בתיקייה. ${rows.length ? 'לפי הגודל הן מתאימות ל' + (rows.length === 1 ? 'רשימת ניגון אחת' : '-' + rows.length + ' רשימות ניגון') + ':' : 'אף רשימת ניגון של הלקוח לא מתאימה לגדלים שלהן.'}</div>
    ${rows.length ? h`${listTools(rows.length)}<div class="pl-list">${rows.map((r) => listRow(r.group, screensOf(r.group.id), r.fits.map((f) => chip(r.group, f)).join(''))).join('')}</div>` : ''}
    ${note(lonely.map((m) => esc(m.name) + ' · ' + dims(m.width, m.height)), lonely.length === 1 ? 'לגרפיקה אחת אין רשימה מתאימה' : 'ל-' + lonely.length + ' גרפיקות אין רשימה מתאימה')}
    ${note(rest.map((g) => esc(g.name) + ' · ' + (sizeOf(g) ? dims(g.width, g.height) : 'אין גודל מסך')), rest.length === 1 ? 'לרשימת ניגון אחת אין גרפיקה מתאימה' : 'ל-' + rest.length + ' רשימות ניגון אין גרפיקה מתאימה')}
    ${rows.length ? h`<div class="fields two">
      <label>תאריך עלייה (לא חובה)<input type="date" name="start_date"></label><label>תאריך ירידה (לא חובה)<input type="date" name="end_date"></label>
      <label>משעה<input type="time" name="start_time" value="00:00" disabled></label><label>עד שעה<input type="time" name="end_time" value="23:59" disabled></label></div>
    <fieldset class="modes"><legend class="label">מה עושים עם התוכן שכבר ברשימות</legend>
      <label><input type="radio" name="mode" value="join" checked><span><b>מצטרף לרשימת הניגון</b><span class="meta">התוכן הקיים נשאר, והחדש מתנגן אחריו בכל סבב.</span></span></label>
      <label><input type="radio" name="mode" value="replace"><span><b>מחליף את רשימת הניגון</b><span class="meta">התוכן הקיים נמחק מהרשימות ונשאר רק בבנק.</span></span></label></fieldset>
    <div class="small" data-sum></div>` : ''}
    <div class="small bad" data-err role="alert"></div><div class="small progress" data-step role="status"></div>
    <div class="row"><button class="primary" value="ok" ${rows.length ? '' : 'hidden'}>פרסום</button><button type="button" data-a="cancel">${rows.length ? 'ביטול' : 'סגירה'}</button></div></form>`, (d, done) => {
    const form = $('form', d), ok = $('[value=ok]', d), cancel = $('[data-a=cancel]', d), err = (t) => { $('[data-err]', d).textContent = t; };
    let busy = false, stop = false;
    // closing in the middle of the preparation stops it before anything is published
    cancel.onclick = () => { stop = true; done(0); };
    d.addEventListener('cancel', () => { stop = true; });
    if (!rows.length) return;
    const rowEls = $$('.srow', d), chips = (el) => $$('[data-m]', el), touched = new Set();
    const replace = () => form.elements.mode.value === 'replace';
    const startsLater = () => { const v = form.elements; return !!v.start_date.value && v.start_date.value + ' ' + (v.start_time.value || '00:00') > minIL(); };
    let picked = [];
    const summary = () => {
      err('');
      const files = picked.reduce((x, el) => x + chips(el).filter((c) => c.checked).length, 0);
      const live = picked.filter((el) => byId[el.dataset.g].live), scr = live.reduce((x, el) => x + screensOf(el.dataset.g).length, 0);
      const old = replace() ? picked.reduce((x, el) => x + content(el.dataset.g).length, 0) : 0;
      ok.disabled = busy || !files;
      ok.textContent = files ? 'פרסום ' + inLists(picked.length) : 'פרסום';
      const lines = files ? [`${files} שיבוצים ${inLists(picked.length)}.` + (scr ? ` ${nScreens(scr)} ${scr === 1 ? 'יתעדכן' : 'יתעדכנו'} לבד ${startsLater() ? 'כשיגיע תאריך העלייה' : 'תוך 2-3 דקות'}.` : ' הרשימות האלה לא פעילות במסכים, ולכן אף מסך לא יתעדכן עד שתופעלנה.')] : ['לא נבחר מה לפרסם.'];
      if (old) lines.push(h`<b class="bad">${old === 1 ? 'תוכן אחד יימחק' : old + ' תכנים יימחקו'} מהרשימות, בלי אפשרות לשחזר</b>${startsLater() ? '. הם ממשיכים להתנגן עד תאריך העלייה.' : '.'}`);
      if (files && replace() && form.elements.end_date.value) lines.push('אחרי תאריך הירידה לא יישאר ברשימות תוכן, והמסכים יהיו שחורים עד שיעלה תוכן אחר.');
      $('[data-sum]', d).innerHTML = lines.join('<br>');
    };
    const sync = wireList(d, (els) => { picked = els; rowEls.forEach((el) => chips(el).forEach((c) => { c.closest('.schip').classList.toggle('off', !$('[data-pick]', el).checked); })); summary(); });
    // What is ticked at first: the best size. A graphic that is already in the playlist is not
    // added to it again; when the playlist is replaced it is wanted. A tick made by hand stays.
    const defaults = () => {
      rowEls.forEach((el, i) => {
        chips(el).forEach((c, k) => { const f = rows[i].fits[k], key = el.dataset.g + '|' + f.m.id; if (!touched.has(key)) c.checked = f.on && (replace() || !has.has(key)); });
        if (!touched.has(el.dataset.g)) $('[data-pick]', el).checked = chips(el).some((c) => c.checked);
      });
      sync();
    };
    rowEls.forEach((el, i) => {
      const p = $('[data-pick]', el);
      // ticking a playlist with nothing ticked in it ticks its suggestions
      p.addEventListener('change', () => { touched.add(el.dataset.g); if (p.checked && !chips(el).some((c) => c.checked)) { chips(el).forEach((c, k) => { c.checked = rows[i].fits[k].on; }); summary(); } });
      chips(el).forEach((c) => { c.onchange = () => { touched.add(el.dataset.g + '|' + c.dataset.m); touched.add(el.dataset.g); p.checked = chips(el).some((x) => x.checked); sync(); }; });
    });
    if ($('[data-all]', d)) $('[data-all]', d).addEventListener('change', () => { rowEls.forEach((el, i) => { if (el.hidden) return; touched.add(el.dataset.g); if ($('[data-pick]', el).checked && !chips(el).some((c) => c.checked)) chips(el).forEach((c, k) => { c.checked = rows[i].fits[k].on; }); }); summary(); });
    $$('[name=mode]', d).forEach((r) => { r.onchange = defaults; });
    for (const k of ['start', 'end']) form.elements[k + '_date'].onchange = (e) => { form.elements[k + '_time'].disabled = !e.target.value; summary(); };
    form.elements.start_time.onchange = summary;
    defaults();
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      const v = form.elements, sd = v.start_date.value || null, ed = v.end_date.value || null, st = v.start_time.value || '00:00', et = v.end_time.value || '23:59';
      if (sd && ed && ed + ' ' + et < sd + ' ' + st) return err('תאריך הירידה לפני תאריך העלייה');
      if (ed && ed + ' ' + et < minIL()) return err('תאריך הירידה כבר עבר');
      const plan = picked.map((el) => ({ group: byId[el.dataset.g], items: rows.find((r) => r.group.id === el.dataset.g).fits.map((f) => f.m).filter((m) => chips(el).some((c) => c.dataset.m === m.id && c.checked)) })).filter((x) => x.items.length);
      if (!plan.length) return;
      const isReplace = replace();
      err(''); busy = true;
      const inputs = $$('input, select', d).filter((x) => !x.disabled);
      inputs.forEach((x) => { x.disabled = true; }); ok.disabled = true;
      const step = (t) => { $('[data-step]', d).textContent = t; };
      try {
        const targets = [], total = plan.reduce((x, p) => x + p.items.length, 0);
        let k = 0;
        for (const p of plan) {
          const items = [];
          for (const m of p.items) {
            k++;
            const w = await ensureVariant(m, p.group, (t) => step(k + '/' + total + ' · ' + t));
            if (stop) return;
            items.push({ media_id: m.id, variant_id: w.id });
          }
          targets.push({ group_id: p.group.id, items });
        }
        step('מפרסם...'); cancel.disabled = true;
        const { error } = await db.rpc('smart_publish', { p_targets: targets, p_replace: isReplace, p_start_date: sd, p_start_time: st, p_end_date: ed, p_end_time: et });
        if (error) throw error;
        playlistChanged(plan.map((p) => p.group.id));
        const files = new Set(plan.flatMap((p) => p.items.map((m) => m.id))).size;
        toast(`${nGraphics(files)} ${files === 1 ? 'פורסמה' : 'פורסמו'} ${inLists(plan.length)}`, 5000);
        done(total);
      } catch (e2) {
        if (stop) return;
        console.error(e2);
        step(''); busy = false; cancel.disabled = false; inputs.forEach((x) => { x.disabled = false; }); summary();
        err('לא פורסם כלום: ' + ((e2 && e2.message) || e2) + '. אפשר לנסות שוב.');
      }
    };
  }, 'wide');
  if (n) route();
}

// Takes a folder's graphics off playlists: the playlists they are in, all ticked, to approve or
// change. The graphics stay in the folder.
async function removeFolder(folder) {
  const cq = await allRows((a, b) => db.from('creatives').select('id,name,media_id,poster_path,file_path,kind,media!creatives_media_id_fkey!inner(folder_id),slots!inner(group_id)')
    .eq('media.folder_id', folder.id).order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error }));
  if (fail(cq.error, 'טעינה')) return;
  if (!cq.data.length) { toast('שום גרפיקה מהתיקייה לא נמצאת עכשיו ברשימת ניגון'); return; }
  const ids = [...new Set(cq.data.map((c) => c.slots.group_id))];
  const [gq, sq, aq] = await Promise.all([db.from('groups').select('*').in('id', ids).order('name'), db.from('screens').select('*').in('group_id', ids),
    allRows((a, b) => db.from('creatives').select('id,enabled,start_date,start_time,end_date,end_time,slots!inner(group_id,enabled)').in('slots.group_id', ids).order('id').range(a, b)).then((data) => ({ data }), (error) => ({ error }))]);
  if (fail(gq.error || sq.error || aq.error, 'טעינה')) return;
  const mine = new Set(cq.data.map((c) => c.id)), nowAt = minIL();
  const row = (g) => {
    const scr = sq.data.filter((s) => s.group_id === g.id), off = offlineScreens(scr);
    const left = aq.data.some((c) => c.slots.group_id === g.id && !mine.has(c.id) && c.enabled && c.slots.enabled && isOn(c, nowAt));
    return listRow(g, scr, h`${cq.data.filter((c) => c.slots.group_id === g.id).map((c) => h`<span class="schip">${frame(g, thumbOf(c), 72, 44)}<span class="name">${esc(c.name)}</span></span>`).join('')}
      ${left ? '' : '<span class="tag warn">לא יישאר ברשימה תוכן פעיל, והמסכים יהיו שחורים</span>'}
      ${off.length ? h`<span class="tag warn">${esc(off.map(offlineText).join(', '))}</span>` : ''}`);
  };
  const chosen = await openDialog(h`<form method="dialog"><h2 style="margin:0">הסרת "${esc(folder.name)}" מכל המסכים</h2>
    <div class="small muted">הגרפיקות של התיקייה יורדות מהרשימות המסומנות, ומהמסכים המחוברים תוך 2-3 דקות. הן נשארות בתיקייה שבבנק.</div>
    ${listTools(gq.data.length)}<div class="pl-list">${gq.data.map(row).join('')}</div>
    <div class="small warn-text" data-off hidden><b>שים לב:</b> ${OFFLINE_WARN}.</div>
    <div class="row"><button class="primary danger-bg" value="ok"></button><button type="button" data-a="cancel">ביטול</button></div></form>`, (d, done) => {
    const ok = $('[value=ok]', d);
    let picked = [];
    wireList(d, (els) => {
      picked = els.map((el) => el.dataset.g);
      ok.disabled = !picked.length;
      ok.textContent = picked.length ? 'הסרה מ' + (picked.length === 1 ? 'רשימת ניגון אחת' : '-' + picked.length + ' רשימות ניגון') : 'הסרה';
      $('[data-off]', d).hidden = !offlineScreens(sq.data.filter((s) => picked.includes(s.group_id))).length;
    })();
    $('[data-a=cancel]', d).onclick = () => done(null);
    $('form', d).onsubmit = (e) => { e.preventDefault(); done(picked); };
  }, 'wide');
  if (!chosen || !chosen.length) return;
  const { error } = await db.rpc('remove_creatives', { p_ids: cq.data.filter((c) => chosen.includes(c.slots.group_id)).map((c) => c.id) });
  if (fail(error, 'הסרה')) return;
  playlistChanged(chosen);
  toast('התיקייה הוסרה מ' + (chosen.length === 1 ? 'רשימת ניגון אחת' : '-' + chosen.length + ' רשימות ניגון') + '. המסכים המחוברים יתעדכנו תוך 2-3 דקות', 5000);
  route();
}

// ------------------------------------------------------------------ screen status
async function statusPage(params) {
  await refreshVnnox();
  const [g, s] = await Promise.all([db.from('groups').select('id,name,width,height').order('name'), db.from('screens').select('*').order('name')]);
  if (fail(g.error || s.error, 'טעינה')) return;
  const groups = Object.fromEntries(g.data.map((x) => [x.id, x]));
  const gf = params.get('g') || '';
  const order = { bad: 0, warn: 1, '': 2, ok: 3 };
  const rows = s.data.filter((x) => !gf || x.group_id === gf).map((x) => ({ ...x, st: screenState(x), pub: publishState(x) }))
    .sort((a, b) => order[a.st.cls] - order[b.st.cls] || (b.st.off || 0) - (a.st.off || 0));
  const okN = rows.filter((x) => x.st.cls === 'ok').length;
  app.innerHTML = h`<div class="row"><h1>מצב מסכים</h1><span class="spacer"></span>
      <select id="gf"><option value="">כל רשימות הניגון</option>${g.data.map((x) => h`<option value="${x.id}" ${x.id === gf ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <span class="chip"><span class="dot ${rows.length ? (okN === rows.length ? 'ok' : 'warn') : ''}"></span>${okN}/${rows.length} מחוברים</span><button id="refresh">${ICON.refresh}רענון</button></div>
    <p class="small muted">מסך עם מספר סידורי של Vnnox מקבל את מצב התקשורת מ-Vnnox. מסך בלי מספר סידורי: לפי הדיווח של הנגן שלנו כל דקה. "ללא תקשורת" = המסך לא דיווח. ייתכן שהוא עדיין מנגן מהזיכרון המקומי, אבל אין לנו דרך לדעת.</p>
    <div class="tablewrap"><table class="status"><thead><tr><th>מסך</th><th>רשימת ניגון</th><th>מצב</th><th>תוכן במסך</th><th>דיווח אחרון</th><th>מציג עכשיו</th><th>סרטון</th><th>גרסה</th><th>שגיאה אחרונה</th></tr></thead><tbody>
    ${rows.map((x) => {
      const ls = x.last_status || {};
      const grp = groups[x.group_id];
      const lastErr = ls.recent_errors && ls.recent_errors.length ? ls.recent_errors[ls.recent_errors.length - 1] : '';
      return h`<tr><td data-l="מסך"><b>${esc(x.name)}</b>${x.vnnox_name || x.vnnox_sn ? h`<div class="meta">${esc([x.vnnox_name, x.vnnox_sn].filter(Boolean).join(' · '))}</div>` : ''}</td>
        <td data-l="רשימת ניגון">${grp ? h`<a href="#/group/${grp.id}">${esc(grp.name)}</a>` : '<span class="muted small">לא משויך</span>'}</td>
        <td data-l="מצב"><span class="dot ${x.st.cls}"></span>${esc(x.st.text)}${x.st.src ? h` <span class="meta">(${x.st.src})</span>` : ''}${x.st.off ? h`<div class="meta">${fmtAgo(x.st.off)} ללא תקשורת</div>` : ''}</td>
        <td data-l="תוכן במסך" class="small">${x.pub ? h`<span class="dot ${x.pub.cls}"></span>${esc(x.pub.text)}` : '—'}</td>
        <td data-l="דיווח אחרון" class="small">${x.last_seen ? fmtDateTime(x.last_seen) : '—'}</td>
        <td data-l="מציג עכשיו" class="small">${ls.showing ? esc((ls.showing.slot || '') + ': ' + ls.showing.creative) : ''}</td>
        <td data-l="סרטון" class="small">${ls.video_fps != null ? esc(ls.video_fps + ' פריימים לשנייה') : ''}</td>
        <td data-l="גרסה" class="small muted">${esc(ls.v || '')}${ls.media ? h`<div>קבצים ${ls.media.ready}/${ls.media.total}</div>` : ''}</td>
        <td data-l="שגיאה אחרונה" class="small">${lastErr ? h`<span class="bad">${esc(lastErr)}</span>` : ''}${ls.errors ? h`<div class="meta">סה"כ ${ls.errors}</div>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="9" class="muted">אין מסכים.</td></tr>'}</tbody></table></div>`;
  $('#refresh').onclick = route;
  $('#gf').onchange = (e) => { location.hash = '#/status' + (e.target.value ? '?g=' + e.target.value : ''); };
}

// ------------------------------------------------------------------ Vnnox players (admins)
// Every player of the Vnnox account, and the playlist each one plays. Picking players and a
// playlist makes them screens of that playlist (or moves them there); a player is a screen of
// one playlist at a time. After that, its player URL goes into its Webpage widget in Vnnox.
async function playersPage() {
  app.innerHTML = '<p class="muted">טוען את הנגנים מ-Vnnox...</p>';
  const [pl, g, s] = await Promise.all([vnnoxPlayers(),
    db.from('groups').select('id,name,width,height,live').order('name'),
    db.from('screens').select('id,name,group_id,vnnox_sn,vnnox_name,player_key').order('name')]);
  if (fail(g.error || s.error, 'טעינה')) return;
  const players = pl.players;
  const groups = Object.fromEntries(g.data.map((x) => [x.id, x]));
  const bySn = new Map(s.data.filter((x) => x.vnnox_sn).map((x) => [x.vnnox_sn.trim().toLowerCase(), x]));
  const screenOf = (p) => bySn.get(p.sn.toLowerCase()) || null;
  // a screen keeps its row, with no playlist, when its playlist is deleted
  const inList = (p) => { const sc = screenOf(p); return !!(sc && sc.group_id); };
  const noSn = s.data.filter((x) => !x.vnnox_sn && x.group_id);
  const loose = s.data.filter((x) => !x.vnnox_sn && !x.group_id);
  const assignedN = players.filter(inList).length;
  const onN = players.filter((p) => p.online).length;
  const picked = new Set();
  const f = { q: '', show: 'all', g: '', on: '' };

  app.innerHTML = h`<div class="row"><h1>נגנים ב-Vnnox</h1><span class="spacer"></span>
      <span class="chip"><span class="dot ${onN === players.length ? 'ok' : 'warn'}"></span>${onN}/${players.length} מחוברים</span>
      <span class="chip">${assignedN} משויכים לרשימות</span><button id="refresh">${ICON.refresh}רענון</button></div>
    <p class="small muted">כל הנגנים בחשבון Vnnox. מסמנים נגנים, בוחרים רשימת ניגון ולוחצים "שיוך לרשימה": כל נגן נהיה מסך ברשימה (או עובר אליה, אם כבר היה ברשימה אחרת). אחרי השיוך מעתיקים את כתובת הנגן לווידג'ט Webpage שלו ב-Vnnox.</p>
    ${pl.error && !players.length ? h`<div class="card"><b>לא ניתן לטעון את הנגנים מ-Vnnox.</b><div class="small muted">${esc(pl.error)}</div></div>` : h`
    <div class="row filters">
      <input type="search" id="pq" placeholder="חיפוש לפי שם, דגם או מספר סידורי" autocomplete="off">
      <select id="pshow"><option value="all">כל הנגנים</option><option value="free">לא משויכים</option><option value="used">משויכים</option></select>
      <select id="pg"><option value="">כל הרשימות</option>${g.data.map((x) => h`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>
      <select id="pon"><option value="">כל המצבים</option><option value="on">מחוברים</option><option value="off">ללא תקשורת</option></select>
    </div>
    <div class="row bulk" id="bulk">
      <b id="pn">לא נבחרו נגנים</b><span class="spacer"></span>
      <select id="ptarget"><option value="">בחר רשימת ניגון...</option>${g.data.map((x) => h`<option value="${x.id}">${esc(x.name)}${x.width ? ' · ' + dimsText(x.width, x.height) : ''}</option>`).join('')}</select>
      <button class="primary" id="passign" disabled>שיוך לרשימה</button>
      <button id="pcopy" disabled>העתקת כתובות נגן</button>
      <button id="punassign" disabled>ביטול שיוך</button>
    </div>
    <div class="tablewrap"><table class="status players"><thead><tr><th><input type="checkbox" id="pall" aria-label="סימון הכול"></th><th>נגן</th><th>דגם</th><th>מספר סידורי</th><th>מצב</th><th>רשימת ניגון</th><th>כתובת נגן</th></tr></thead>
    <tbody id="prows"></tbody></table></div>
    ${noSn.length ? h`<p class="small muted">מסכים במערכת שלא משויכים לנגן Vnnox: ${noSn.map((x) => h`<a href="#/group/${x.group_id}">${esc(x.name)}</a>`).join(', ')}. אפשר לשייך אותם בעריכת המסך ברשימה שלו.</p>` : ''}`}
    ${loose.length ? h`<div class="card"><h2>מסכים בלי רשימה ובלי נגן Vnnox</h2><div class="dlist">${loose.map((x) => h`<div class="drow" data-loose="${x.id}"><b style="flex:1">${esc(x.name)}</b>
      <button data-a="assign">שיוך לרשימה</button><button class="icon danger" data-a="del" title="מחיקת המסך" aria-label="מחיקת המסך">${ICON.trash}</button></div>`).join('')}</div></div>` : ''}`;
  $('#refresh').onclick = route;
  $$('[data-loose]').forEach((el) => {
    const x = loose.find((y) => y.id === el.dataset.loose);
    $('[data-a=assign]', el).onclick = async () => {
      if (!g.data.length) { toast('אין רשימות ניגון'); return; }
      const r = await formDialog('שיוך "' + x.name + '" לרשימה', [{ name: 'g', label: 'רשימת ניגון', type: 'select', value: '', options: g.data.map((y) => [y.id, y.name + (y.width ? ' · ' + dimsText(y.width, y.height) : '')]) }], 'שיוך');
      if (!r) return;
      const { error } = await db.from('screens').update({ group_id: r.g, width: null, height: null }).eq('id', x.id);
      if (!fail(error, 'שיוך')) { toast('המסך שויך'); route(); }
    };
    $('[data-a=del]', el).onclick = async () => {
      if (!(await confirmBox(`למחוק את המסך "${x.name}"? כל ההיסטוריה שלו (נפילות) תימחק.`))) return;
      const { error } = await db.from('screens').delete().eq('id', x.id);
      if (!fail(error, 'מחיקה')) route();
    };
  });
  if (!players.length) return;

  const visible = () => players.filter((p) => {
    const sc = screenOf(p);
    if (f.show === 'free' && inList(p)) return false;
    if (f.show === 'used' && !inList(p)) return false;
    if (f.g && (!sc || sc.group_id !== f.g)) return false;
    if (f.on === 'on' && !p.online) return false;
    if (f.on === 'off' && p.online) return false;
    if (!f.q) return true;
    return [p.name, p.product, p.sn, sc && sc.name, sc && groups[sc.group_id] && groups[sc.group_id].name]
      .some((t) => t && String(t).toLowerCase().includes(f.q));
  });
  const state = (p) => (p.online ? h`<span class="dot ok"></span>מחובר`
    : h`<span class="dot bad"></span>ללא תקשורת${p.lastOnline ? h`<div class="meta">${fmtAgo(Date.now() - new Date(p.lastOnline).getTime())} · מאז ${fmtDateTime(p.lastOnline)}</div>` : ''}`);
  const draw = () => {
    const list = visible();
    $('#prows').innerHTML = list.map((p) => {
      const sc = screenOf(p), grp = sc && groups[sc.group_id];
      return h`<tr data-sn="${esc(p.sn)}"><td><input type="checkbox" data-pick-sn ${picked.has(p.sn) ? 'checked' : ''} aria-label="${esc(p.name)}"></td>
        <td data-l="נגן"><b>${esc(p.name)}</b>${sc && sc.name !== p.name ? h`<div class="meta">במערכת: ${esc(sc.name)}</div>` : ''}</td>
        <td data-l="דגם" class="small">${esc(p.product)}</td>
        <td data-l="מספר סידורי" class="small" dir="ltr">${esc(p.sn)}</td>
        <td data-l="מצב" class="small">${state(p)}</td>
        <td data-l="רשימת ניגון">${grp ? h`<a href="#/group/${grp.id}">${esc(grp.name)}</a>` : h`<span class="muted small">לא משויך</span>`}</td>
        <td data-l="כתובת נגן">${sc ? h`<button class="link small" data-copy="${esc(sc.player_key)}">${ICON.copy || ''}העתקה</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">אין נגנים שמתאימים לסינון.</td></tr>';
    $$('[data-pick-sn]').forEach((cb) => {
      cb.onchange = () => { const sn = cb.closest('tr').dataset.sn; if (cb.checked) picked.add(sn); else picked.delete(sn); bar(); };
    });
    $$('[data-copy]').forEach((b) => {
      b.onclick = async () => {
        const url = playerUrl(b.dataset.copy);
        try { await navigator.clipboard.writeText(url); toast('הכתובת הועתקה. הדבק אותה בווידג\'ט Webpage של הנגן ב-Vnnox'); }
        catch (e) { window.prompt('העתק את הכתובת:', url); }
      };
    });
    const all = $('#pall');
    all.checked = list.length > 0 && list.every((p) => picked.has(p.sn));
    all.indeterminate = !all.checked && list.some((p) => picked.has(p.sn));
    all.onchange = () => { list.forEach((p) => (all.checked ? picked.add(p.sn) : picked.delete(p.sn))); draw(); bar(); };
  };
  const sel = () => players.filter((p) => picked.has(p.sn));
  const bar = () => {
    const n = picked.size, used = sel().filter(inList).length;
    $('#pn').textContent = n ? 'נבחרו ' + n + ' נגנים' + (used ? ' (' + used + ' כבר משויכים)' : '') : 'לא נבחרו נגנים';
    $('#passign').disabled = !n || !$('#ptarget').value;
    $('#pcopy').disabled = !sel().some(screenOf);
    $('#punassign').disabled = !used;
  };
  $('#pq').oninput = (e) => { f.q = e.target.value.trim().toLowerCase(); draw(); };
  $('#pshow').onchange = (e) => { f.show = e.target.value; draw(); };
  $('#pg').onchange = (e) => { f.g = e.target.value; draw(); };
  $('#pon').onchange = (e) => { f.on = e.target.value; draw(); };
  $('#ptarget').onchange = bar;

  $('#passign').onclick = async () => {
    const grp = groups[$('#ptarget').value];
    const list = sel();
    if (!grp || !list.length) return;
    const moving = list.filter((p) => inList(p) && screenOf(p).group_id !== grp.id);
    const back = list.filter((p) => screenOf(p) && !inList(p)); // screens with no playlist
    const fresh = list.filter((p) => !screenOf(p));
    const same = list.length - moving.length - back.length - fresh.length;
    if (!fresh.length && !moving.length && !back.length) { toast('כל הנגנים שנבחרו כבר ברשימה "' + grp.name + '"'); return; }
    const msg = ['לשייך לרשימה "' + grp.name + '"' + (grp.width ? ' (' + dimsText(grp.width, grp.height) + ')' : '') + '?'];
    const nPl = (n) => (n === 1 ? 'נגן אחד' : n + ' נגנים');
    if (fresh.length) msg.push(nPl(fresh.length) + (fresh.length === 1 ? ' יתווסף כמסך חדש.' : ' יתווספו כמסכים חדשים.'));
    if (back.length) msg.push(nPl(back.length) + (back.length === 1 ? ' שלא משויך ישויך, עם ההיסטוריה שלו.' : ' שלא משויכים ישויכו, עם ההיסטוריה שלהם.'));
    if (moving.length) msg.push(nPl(moving.length) + (moving.length === 1 ? ' יעבור' : ' יעברו') + ' מרשימה אחרת: ' + moving.slice(0, 5).map((p) => p.name + ' (מ-' + ((groups[screenOf(p).group_id] || {}).name || '') + ')').join(', ') + (moving.length > 5 ? ' ועוד ' + (moving.length - 5) : '') + '. הרשימה הקודמת תפסיק להתנגן עליהם.');
    if (same) msg.push(same + ' כבר ברשימה הזו, ונשארים כמו שהם.');
    if (grp.live) msg.push('הרשימה פעילה: תוך 2-3 דקות היא תחליף את מה שמתנגן עכשיו בנגנים האלה, גם תוכנית שהוגדרה ידנית ב-Vnnox.');
    if (!(await confirmBox(msg.join('\n')))) return;
    const b = $('#passign'); b.disabled = true; b.textContent = 'משייך...';
    const errors = [];
    const created = [];
    for (let i = 0; i < fresh.length; i += 100) {
      const rows = fresh.slice(i, i + 100).map((p) => ({ group_id: grp.id, name: p.name || p.sn, vnnox_sn: p.sn, vnnox_name: p.name || null }));
      const { data, error } = await db.from('screens').insert(rows).select('id,name,group_id,vnnox_sn,vnnox_name,player_key');
      if (error) errors.push(error.code === '23505' ? 'אחד הנגנים כבר שייך למסך אחר. רענן את הדף ונסה שוב' : error.message);
      else created.push(...data);
    }
    // a screen takes its new playlist's size (null = the playlist's, in screens_check_size)
    for (const p of [...moving, ...back]) {
      const { error } = await db.from('screens').update({ group_id: grp.id, width: null, height: null }).eq('id', screenOf(p).id);
      if (error) errors.push(p.name + ': ' + error.message);
    }
    b.textContent = 'שיוך לרשימה';
    if (errors.length) fail(new Error(errors.slice(0, 3).join(' · ')), 'שיוך');
    else toast('שויכו ' + (created.length + moving.length + back.length) + ' נגנים לרשימה "' + grp.name + '"', 4000);
    vnnoxAt = 0;
    if (created.length || moving.length || back.length) playlistChanged([grp.id]);
    if (created.length && !grp.live) await urlsDialog(created, 'מסכים חדשים ברשימה "' + grp.name + '"');
    route();
  };
  $('#pcopy').onclick = () => {
    const list = sel().map(screenOf).filter(Boolean);
    if (list.length) urlsDialog(list, 'כתובות נגן');
  };
  $('#punassign').onclick = async () => {
    const list = sel().filter(inList);
    if (!list.length) return;
    if (!(await confirmBox('לבטל את השיוך של ' + list.length + ' נגנים? המסכים שלהם יימחקו מהמערכת, והנגנים יפסיקו לקבל תוכן ממנה (גם ההיסטוריה שלהם, כמו נפילות, תימחק).'))) return;
    const ids = list.map((p) => screenOf(p).id);
    const { error } = await db.from('screens').delete().in('id', ids);
    if (!fail(error, 'ביטול שיוך')) { toast('השיוך בוטל'); route(); }
  };
  draw(); bar();
}

// Adding screens to a playlist: pick one or more Vnnox players (search, check boxes). A player
// that is a screen of another playlist moves here, after a confirm. Answers true when screens
// were added, 'one' for the single-screen form (no Vnnox list, or a screen with no player).
async function addScreensDialog(group) {
  const [pl, sc, gs] = await Promise.all([vnnoxPlayers(),
    db.from('screens').select('id,name,group_id,vnnox_sn').not('vnnox_sn', 'is', null),
    db.from('groups').select('id,name')]);
  if (!pl.players.length) return 'one';
  if (fail(sc.error || gs.error, 'טעינה')) return false;
  const gName = Object.fromEntries(gs.data.map((x) => [x.id, x.name]));
  const bySn = new Map(sc.data.filter((x) => x.vnnox_sn).map((x) => [x.vnnox_sn.trim().toLowerCase(), x]));
  const players = pl.players.map((p) => ({ ...p, screen: bySn.get(p.sn.toLowerCase()) || null }))
    .filter((p) => !p.screen || p.screen.group_id !== group.id);
  const picked = new Set();
  const res = await openDialog(h`<h2 style="margin:0">הוספת מסכים לרשימה "${esc(group.name)}"</h2>
    <p class="small muted">מסמנים נגן אחד או יותר מ-Vnnox. כל נגן נהיה מסך ברשימה, עם השם שלו ב-Vnnox${group.width ? ' ובגודל ' + dims(group.width, group.height) : ''}.</p>
    <div class="row"><input type="search" data-a="q" placeholder="חיפוש לפי שם, דגם או מספר סידורי" autocomplete="off" style="flex:1">
      <label class="row small" style="gap:6px;flex:none"><input type="checkbox" data-a="free" checked>רק לא משויכים</label></div>
    <div class="row small"><label class="row" style="gap:6px"><input type="checkbox" data-a="all">סימון כל המוצגים</label><span class="spacer"></span><span class="muted" data-a="n"></span></div>
    <div class="picklist" data-a="list"></div>
    <div class="row"><button class="primary" data-a="ok" disabled>הוספה</button><button data-a="cancel">ביטול</button><span class="spacer"></span><button class="link small" data-a="one">מסך בלי נגן Vnnox</button></div>`, (d, done) => {
    const q = $('[data-a=q]', d), free = $('[data-a=free]', d), list = $('[data-a=list]', d), all = $('[data-a=all]', d), ok = $('[data-a=ok]', d), n = $('[data-a=n]', d);
    let shown = [];
    const count = () => {
      const k = picked.size;
      n.textContent = (k ? 'נבחרו ' + k + ' · ' : '') + shown.length + ' מוצגים';
      ok.disabled = !k;
      ok.textContent = k > 1 ? 'הוספת ' + k + ' מסכים' : 'הוספה';
      all.checked = shown.length > 0 && shown.every((p) => picked.has(p.sn));
      all.indeterminate = !all.checked && shown.some((p) => picked.has(p.sn));
    };
    const draw = () => {
      const t = q.value.trim().toLowerCase();
      shown = players.filter((p) => (!free.checked || !p.screen || !p.screen.group_id)
        && (!t || [p.name, p.product, p.sn].some((x) => x && x.toLowerCase().includes(t))));
      list.innerHTML = shown.slice(0, 400).map((p) => h`<label class="pick-row"><input type="checkbox" data-sn="${esc(p.sn)}" ${picked.has(p.sn) ? 'checked' : ''}>
        <span class="dot ${p.online ? 'ok' : 'bad'}" title="${p.online ? 'מחובר' : 'ללא תקשורת'}"></span>
        <span><b>${esc(p.name)}</b> <span class="meta">${esc(p.product)} · <bdi dir="ltr">${esc(p.sn)}</bdi>${p.screen && p.screen.group_id ? ' · ברשימה "' + esc(gName[p.screen.group_id] || '') + '"' : ''}</span></span></label>`).join('')
        || '<p class="muted small">אין נגנים שמתאימים לחיפוש.</p>';
      $$('[data-sn]', list).forEach((cb) => { cb.onchange = () => { if (cb.checked) picked.add(cb.dataset.sn); else picked.delete(cb.dataset.sn); count(); }; });
      count();
    };
    q.oninput = draw; free.onchange = draw;
    q.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
    all.onchange = () => { shown.forEach((p) => (all.checked ? picked.add(p.sn) : picked.delete(p.sn))); draw(); };
    ok.onclick = () => done('add');
    $('[data-a=cancel]', d).onclick = () => done(null);
    $('[data-a=one]', d).onclick = () => done('one');
    draw(); q.focus();
  }, 'wide');
  if (res !== 'add') return res;
  const list = players.filter((p) => picked.has(p.sn));
  const moving = list.filter((p) => p.screen && p.screen.group_id), fresh = list.filter((p) => !p.screen);
  const back = list.filter((p) => p.screen && !p.screen.group_id); // screens with no playlist
  if (moving.length && !(await confirmBox((moving.length === 1 ? 'נגן אחד כבר משויך לרשימה אחרת ויעבור' : moving.length + ' נגנים כבר משויכים לרשימות אחרות ויעברו') + ' לרשימה "' + group.name + '": '
    + moving.slice(0, 5).map((p) => p.name + ' (מ-' + (gName[p.screen.group_id] || '') + ')').join(', ') + (moving.length > 5 ? ' ועוד ' + (moving.length - 5) : '') + '. הרשימה הקודמת תפסיק להתנגן עליהם.'))) return false;
  if (!(await joinLive(group, list.length))) return false;
  const errors = [], created = [];
  for (let i = 0; i < fresh.length; i += 100) {
    const rows = fresh.slice(i, i + 100).map((p) => ({ group_id: group.id, name: p.name || p.sn, vnnox_sn: p.sn, vnnox_name: p.name || null }));
    const { data, error } = await db.from('screens').insert(rows).select('id,name,group_id,vnnox_sn,vnnox_name,player_key');
    if (error) errors.push(error.code === '23505' ? 'אחד הנגנים כבר שייך למסך אחר. רענן את הדף ונסה שוב' : error.message);
    else created.push(...data);
  }
  for (const p of [...moving, ...back]) {
    const { error } = await db.from('screens').update({ group_id: group.id, width: null, height: null }).eq('id', p.screen.id);
    if (error) errors.push(p.name + ': ' + error.message);
  }
  if (errors.length) fail(new Error(errors.slice(0, 3).join(' · ')), 'הוספת מסכים');
  else toast('נוספו ' + (created.length + moving.length + back.length) + ' מסכים לרשימה', 4000);
  vnnoxAt = 0;
  if (created.length || moving.length || back.length) playlistChanged([group.id]);
  if (created.length && !group.live) await urlsDialog(created, 'מסכים חדשים ברשימה "' + group.name + '"');
  return created.length + moving.length + back.length > 0;
}

// The player URLs of screens, to paste into each player's Webpage widget in Vnnox.
function urlsDialog(screens, title) {
  const rows = screens.map((x) => [x.vnnox_name || x.name, x.vnnox_sn || '', playerUrl(x.player_key)]);
  const tsv = rows.map((r) => r.join('\t')).join('\n');
  return openDialog(h`<h2 style="margin:0">${esc(title)}</h2>
    <p class="small muted">את הכתובת של כל נגן מדביקים בווידג'ט Webpage שלו ב-Vnnox. "העתקת הכול" מעתיקה טבלה (שם, מספר סידורי, כתובת) שאפשר להדביק ב-Excel.</p>
    <div class="tablewrap urls"><table><thead><tr><th>נגן</th><th>מספר סידורי</th><th>כתובת נגן</th></tr></thead><tbody>
    ${rows.map((r) => h`<tr><td>${esc(r[0])}</td><td class="small" dir="ltr">${esc(r[1])}</td><td class="small" dir="ltr"><code>${esc(r[2])}</code></td></tr>`).join('')}</tbody></table></div>
    <div class="row"><button class="primary" data-a="all">העתקת הכול</button><button data-a="close">סגירה</button></div>`, (d, done) => {
    $('[data-a=all]', d).onclick = async () => {
      try { await navigator.clipboard.writeText(tsv); toast('הועתקו ' + rows.length + ' כתובות'); }
      catch (e) { window.prompt('העתק:', tsv); }
    };
    $('[data-a=close]', d).onclick = () => done(null);
  }, 'wide');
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
      <td data-l="רשימת ניגון">${s.group_id ? esc(gName[s.group_id] || '') : '<span class="muted">לא משויך</span>'}</td>
      <td data-l="דיווח אחרון" class="small">${fmtDateTime(o.since)}</td>
      <td data-l="משך" class="small">${fmtAgo(end - new Date(o.since).getTime())}${o.closed_at ? '' : ' (עדיין)'}</td>
      <td data-l="חזר" class="small">${o.closed_at ? fmtDateTime(o.closed_at) : '<span class="bad">עדיין ללא תקשורת</span>'}</td>
      <td data-l="וואטסאפ" class="small">${o.whatsapp_sent_at ? 'נשלח ' + fmtDateTime(o.whatsapp_sent_at) : '<span class="muted">לא נשלח</span>'}</td></tr>`;
  };
  const table = (rows, empty) => h`<div class="tablewrap"><table class="status"><thead><tr><th>מסך</th><th>רשימת ניגון</th><th>דיווח אחרון</th><th>משך</th><th>חזר</th><th>וואטסאפ</th></tr></thead>
    <tbody>${rows.map(row).join('') || h`<tr><td colspan="6" class="muted">${empty}</td></tr>`}</tbody></table></div>`;

  app.innerHTML = h`<div class="hero"><div><h1>התראות</h1>
      <div class="muted small">השרת בודק כל 5 דקות. מסך שלא דיווח יותר מהזמן שנקבע נרשם כנפילה, פעם אחת לכל נפילה. המסכים דולקים 24/7, אז גם לילה נספר. כשמסך חוזר לפעול לא נשלחת הודעה.</div></div></div>
    <div class="warn-text small">הוואטסאפ נשלח מהחלון שנפתח אחרי שינוי ברשימת ניגון שיש בה מסכים ללא תקשורת. שליחה אוטומטית לפי הנפילות למטה, והמייל היומי, עוד לא מחוברים.</div>
    <form class="card" id="af">
      <div class="fields two">
        <label class="f">התראה אחרי (שעות בלי דיווח)<input name="offline_hours" type="number" min="0.5" max="720" step="0.5" required value="${esc(a.offline_hours)}"></label>
        <label class="f">שעת המייל היומי (שעון ישראל)<input name="email_time" type="time" required value="${esc(String(a.email_time || '08:00').slice(0, 5))}"></label>
        <label class="f">מספרי וואטסאפ (אחד בכל שורה, למשל ‎+972501234567)<textarea name="numbers" rows="3" dir="ltr">${esc((a.whatsapp_numbers || []).join('\n'))}</textarea></label>
        <label class="f">כתובת למייל היומי<input name="email" type="email" dir="ltr" value="${esc(a.email || '')}"></label>
      </div>
      <label class="f">טקסט ההודעה<textarea name="text" rows="2">${esc(a.whatsapp_text || '')}</textarea></label>
      <div class="small muted">אפשר לשלב: <bdi dir="ltr">{screen}</bdi> שם המסך, <bdi dir="ltr">{playlist}</bdi> רשימת הניגון, <bdi dir="ltr">{last_seen}</bdi> מתי דיווח לאחרונה.</div>
      <div class="fields two">
        <label class="f">שם התבנית ב-WhatsApp Manager<input name="template" dir="ltr" value="${esc(a.whatsapp_template || '')}" placeholder="screen_offline"></label>
        <label class="f">שפת התבנית<input name="lang" dir="ltr" value="${esc(a.whatsapp_lang || 'he')}"></label>
      </div>
      <div class="small muted">הודעה שהעסק שולח ראשון צריכה תבנית שאושרה ב-Meta. בגוף התבנית: <bdi dir="ltr">{{1}}</bdi> שם המסך, <bdi dir="ltr">{{2}}</bdi> רשימת הניגון, <bdi dir="ltr">{{3}}</bdi> ממתי ללא תקשורת. בלי תבנית נשלח הטקסט שלמעלה, ו-Meta מוסרת אותו רק למי שכתב למספר ב-24 השעות האחרונות.</div>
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
    const tpl = String(f.get('template') || '').trim();
    if (tpl && !/^[a-z0-9_]+$/.test(tpl)) return err('שם התבנית: אותיות קטנות באנגלית, ספרות ו-_ בלבד, כמו ב-WhatsApp Manager.');
    const { error } = await db.rpc('save_alert_settings', {
      p_offline_hours: +f.get('offline_hours'), p_whatsapp_numbers: numbers, p_whatsapp_text: f.get('text'),
      p_email: f.get('email'), p_email_time: f.get('email_time'),
    });
    if (fail(error, 'שמירה')) return;
    const r2 = await db.rpc('save_whatsapp_template', { p_template: tpl, p_lang: f.get('lang') });
    if (!fail(r2.error, 'שמירת התבנית')) toast('ההגדרות נשמרו');
  };
}

// ------------------------------------------------------------------ "מה מתנגן" (admins and sales managers)
// A row for every playlist, with a thumbnail of every creative that is on its screens at this time and its dates.
// Not a live view: what has ended, has not started or is switched off is left out.
const datesText = (c) => {
  const from = c.start_date ? whenText(c.start_date, c.start_time, '00:00') : '', to = c.end_date ? whenText(c.end_date, c.end_time, '23:59') : '';
  if (from && to) return `מ-${from} עד ${to}`;
  if (from) return `מ-${from}, ללא תאריך סיום`;
  return to ? `עד ${to}` : 'ללא הגבלת תאריכים';
};
const PLAY_MARK = '<span class="playmark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg></span>';
// The graphic itself, large and in the shape the screens show it: an image, or the video playing.
// Closes with the X, Esc, a click outside, or the browser's back button.
function viewCreative(c, group) {
  const s = sizeOf(group) || sizeOf(c) || { width: 16, height: 9 }, url = esc(mediaUrl(c.file_path)), fit = `style="object-fit:${fitCss(group)}"`;
  return openDialog(h`<div class="viewhead"><b class="name" title="${esc(c.name)}">${esc(c.name)}</b><button class="icon" data-a="close" aria-label="סגירה" title="סגירה">${ICON.close}</button></div>
    <div class="viewbox" style="aspect-ratio:${s.width}/${s.height};--ar:${s.width / s.height}">${c.kind === 'video'
      ? h`<video src="${url}" poster="${esc(thumbOf(c))}" ${fit} controls loop playsinline></video>`
      : h`<img src="${url}" alt="${esc(c.name)}" ${fit}>`}</div>
    <p class="small bad" data-err hidden>הקובץ לא נטען. בדוק את החיבור לאינטרנט ונסה שוב.</p>`, (d, done) => {
    const close = () => done(null), v = $('video', d), media = v || $('img', d);
    $('[data-a=close]', d).onclick = close;
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); }); // the dialog has no padding: only its backdrop is "d" itself
    window.addEventListener('hashchange', close);
    d.addEventListener('close', () => { window.removeEventListener('hashchange', close); if (v) v.pause(); });
    media.onerror = () => { $('[data-err]', d).hidden = false; };
    // a browser that blocks sound still plays it muted
    if (v) v.play().catch((e) => { if (e.name === 'NotAllowedError') { v.muted = true; v.play().catch(() => {}); } });
  }, 'view');
}
// Every row of a query, also past the 1000 rows the server returns at a time. page(from, to) builds the query.
async function allRows(page) {
  const rows = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}
async function nowPage(params) {
  app.innerHTML = '<p class="muted">טוען...</p>';
  let groups, slots, creatives;
  try {
    [groups, slots, creatives] = await Promise.all([
      allRows((a, b) => db.from('groups').select('id,name,width,height,fit,slot_seconds').order('name').order('id').range(a, b)),
      allRows((a, b) => db.from('slots').select('*').order('position').order('id').range(a, b)),
      // without what is switched off or ended before today: it can not come on while the page is open
      allRows((a, b) => db.from('creatives').select('id,slot_id,name,kind,file_path,poster_path,width,height,duration,play_seconds,start_date,end_date,start_time,end_time,weight,enabled,exclusive,created_at')
        .eq('enabled', true).or('end_date.is.null,end_date.gte.' + todayIL()).order('id').range(a, b)),
    ]);
  } catch (e) {
    app.innerHTML = h`<div class="card"><h1>מה מתנגן</h1><p class="bad">שגיאה בטעינה${e.message ? ': ' + esc(e.message) : ''}</p><button class="primary" id="retry">נסה שוב</button></div>`;
    $('#retry').onclick = route;
    return;
  }
  if (!groups.length) {
    app.innerHTML = h`<div class="card"><h1>מה מתנגן</h1><p>${me.role === 'admin' ? 'עוד אין רשימות ניגון.' : 'לא הוקצו לך רשימות ניגון. פנה למנהל המערכת.'}</p></div>`;
    return;
  }
  app.innerHTML = h`<div class="hero"><div><h1>מה מתנגן</h1><div class="small muted">כל התכנים שבשידור עכשיו בכל רשימת ניגון, עם תאריכי השידור שלהם.</div></div></div>
    <div class="card toolbar nowsearch"><input type="search" id="nq" placeholder="חיפוש רשימת ניגון" aria-label="חיפוש רשימת ניגון" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="nqlist">
      <div class="nqlist" id="nqlist" role="listbox" aria-label="רשימות ניגון" hidden></div></div>
    <div id="nowrows">${groups.map((g) => h`<section class="card nowrow" data-g="${g.id}">
      <div class="row nowhead"><h2><button class="link name" data-only title="הצגת הרשימה הזו בלבד">${esc(g.name)}</button></h2>${sizeChip(g)}<span class="small muted" data-count></span></div>
      <div class="nowstrip" data-strip></div></section>`).join('')}</div>
    <div class="empty" id="nownone" hidden>לא נמצאה רשימת ניגון בשם הזה.<br><button id="nqclear">הצגת כל הרשימות</button></div>`;

  // ---- the rows
  const rows = groups.map((group, i) => {
    const own = slots.filter((s) => s.group_id === group.id), ids = new Set(own.map((s) => s.id));
    const wide = group.width && group.height && group.width / group.height > 2.5;
    return { group, el: $$('.nowrow')[i], own, plan: planner(group, own, creatives.filter((c) => ids.has(c.slot_id))),
      box: [Math.min(wide ? 380 : 230, window.innerWidth - 90), 130], key: null };
  });
  const draw = () => {
    if (!rows[0].el.isConnected) { clearInterval(groupTimer); return; }
    for (const r of rows) {
      const p = r.plan(Date.now());
      const items = p ? p.loopSlots.flatMap((x) => x.list.map((c) => ({ c, slot: x.slot }))) : [];
      const key = items.map((x) => x.c.id).join();
      if (key === r.key) continue;
      r.key = key;
      $('[data-count]', r.el).textContent = !items.length ? '' : items.length === 1 ? 'תוכן אחד בשידור' : `${items.length} תכנים בשידור`;
      $('[data-strip]', r.el).innerHTML = items.map(({ c, slot }) => h`<button class="nowitem" data-c="${c.id}" aria-label="${c.kind === 'video' ? 'הפעלת' : 'הגדלת'} ${esc(c.name)}">
          <span class="nowpic">${frame(r.group, thumbOf(c), r.box[0], r.box[1], c.kind === 'video' ? PLAY_MARK : '')}</span>
          <b class="name" title="${esc(c.name)}">${esc(c.name)}</b>
          <span class="small">${datesText(c)}</span>
          <span class="meta">${esc(slot.label || 'סלוט ' + (r.own.indexOf(slot) + 1))} · ${c.kind === 'video' ? 'סרטון' : 'תמונה'}</span>
        </button>`).join('') || '<div class="muted small">אין תכנים בשידור כרגע.</div>';
    }
  };
  // once a minute, so a page left open drops what has ended and adds what has started
  draw(); clearInterval(groupTimer); groupTimer = setInterval(draw, 60000);

  $('#nowrows').onclick = (e) => {
    const b = e.target.closest('[data-c]');
    if (b) viewCreative(creatives.find((c) => String(c.id) === b.dataset.c), rows.find((r) => r.el.contains(b)).group);
  };

  // ---- search: typing filters the rows and offers matching names; picking a name leaves only that playlist
  const inp = $('#nq'), list = $('#nqlist');
  let found = groups, active = -1;
  const matches = (q) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return groups.filter((g) => words.every((w) => g.name.toLowerCase().includes(w)));
  };
  const show = (gs) => {
    const ids = new Set(gs.map((g) => g.id));
    rows.forEach((r) => { r.el.hidden = !ids.has(r.group.id); });
    $('#nowrows').classList.toggle('one', gs.length === 1);
    $('#nownone').hidden = gs.length > 0;
  };
  const close = () => { list.hidden = true; active = -1; inp.setAttribute('aria-expanded', 'false'); inp.removeAttribute('aria-activedescendant'); };
  const mark = (i) => {
    active = i;
    $$('[role=option]', list).forEach((o, k) => { o.setAttribute('aria-selected', k === i); if (k === i) o.scrollIntoView({ block: 'nearest' }); });
    if (i < 0) inp.removeAttribute('aria-activedescendant'); else inp.setAttribute('aria-activedescendant', 'nqo' + i);
  };
  const open = () => {
    found = matches(inp.value);
    if (!found.length) return close();
    list.innerHTML = found.map((g, i) => h`<div role="option" id="nqo${i}" data-i="${i}" aria-selected="false"><span class="name">${esc(g.name)}</span>${sizeChip(g)}</div>`).join('');
    list.hidden = false; inp.setAttribute('aria-expanded', 'true');
    mark(-1);
  };
  // the choice stays in the address, so a refresh or a saved link opens the same playlist
  const pick = (g) => {
    inp.value = g ? g.name : '';
    history.replaceState(null, '', g ? '#/now?g=' + g.id : '#/now');
    show(g ? [g] : groups); close();
  };
  inp.oninput = () => { history.replaceState(null, '', '#/now'); show(matches(inp.value)); open(); };
  inp.onclick = () => { if (list.hidden) open(); };
  inp.onblur = close;
  inp.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) open();
      if (!list.hidden) mark(e.key === 'ArrowDown' ? (active + 1) % found.length : (active <= 0 ? found.length : active) - 1);
    } else if (e.key === 'Enter' && !list.hidden) {
      if (active >= 0) pick(found[active]);
      else if (found.length === 1) pick(found[0]);
      else close();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!list.hidden) close(); else pick(null);
    }
  };
  list.onmousedown = (e) => e.preventDefault(); // keeps the focus in the box
  list.onclick = (e) => { const o = e.target.closest('[data-i]'); if (o) pick(found[+o.dataset.i]); };
  $('#nqclear').onclick = () => pick(null);
  rows.forEach((r) => { $('[data-only]', r.el).onclick = () => { pick(r.group); window.scrollTo(0, 0); }; });
  const want = groups.find((g) => g.id === params.get('g'));
  if (want) pick(want);
}

// ------------------------------------------------------------------ users (admins only)
async function callUsers(body) { return callFunction('admin-users', body); }
async function callFunction(name, body) {
  // without a session the call would go out with the public key only and come back as "no permission"
  const { data: s } = await db.auth.getSession();
  if ((s.session ? s.session.user.id : null) !== shownFor) {
    signInChanged();
    throw new Error(s.session ? 'נכנסת בינתיים עם משתמש אחר. הפעולה לא בוצעה.' : 'ההתחברות הסתיימה. צריך להיכנס שוב ולנסות שוב.');
  }
  const { data, error } = await db.functions.invoke(name, { body });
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
  shownFor = data.session ? data.session.user.id : null;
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
  const m = /^#\/group\/([\w-]+)/.exec(path), br = /^#\/branches\/([\w-]+)(?:\/(\w+))?/.exec(path);
  try {
    if (path.startsWith('#/now')) await nowPage(params);
    else if (m) await groupPage(m[1]);
    else if (br) await clientPage(br[1], br[2], params);
    else if (path.startsWith('#/branches')) await clientsPage();
    else if (path.startsWith('#/bank')) await bankPage();
    else if (path.startsWith('#/users')) await usersPage();
    else if (path.startsWith('#/alerts')) await alertsPage();
    else if (path.startsWith('#/players')) await playersPage();
    else if (path.startsWith('#/status')) {
      await statusPage(params);
      statusTimer = setInterval(() => { if (!document.querySelector('dialog[open]')) statusPage(params); }, 60000);
    }
    else await groupsPage();
  } catch (e) { fail(e); }
}

if (CFG.supabaseUrl && CFG.anonKey) {
  db = createClient(CFG.supabaseUrl, CFG.anonKey, { auth: { persistSession: true } });
  followSignIn();
}
document.getElementById('logout').onclick = async () => {
  await db.auth.signOut({ scope: 'local' }); // this browser only, not the user's other computers
  me = null; shownFor = null; location.hash = ''; route();
};
window.addEventListener('hashchange', route);
route();
