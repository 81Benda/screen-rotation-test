// Admin pages for the screen rotation system (Hebrew, right to left).
// Runs in a modern browser (PC or phone) and talks to Supabase directly.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const CFG = window.ROTATION_CONFIG || {};
const app = document.getElementById('app');
const nav = document.getElementById('nav');
let db = null;

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? vals[i] : ''), '');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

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
const ilDate = (d) => (d ? d.split('-').reverse().join('.') : '');
const todayIL = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
const fmtTime = (ms) => new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(ms));
const fmtDateTime = (iso) => (iso ? new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '');
const mediaUrl = (path) => (path ? db.storage.from('media').getPublicUrl(path).data.publicUrl : '');
const playerUrl = (key) => new URL('../player/?s=' + key, location.href).href;
const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + 'MB' : Math.round((b || 0) / 1024) + 'KB');
const dims = (w, hh) => `<bdi dir="ltr">${w || '?'}×${hh || '?'}</bdi>`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(16) + Math.random().toString(16).slice(2));

function screenState(s) {
  if (!s.last_seen) return { cls: '', text: 'לא התחבר עדיין' };
  const ago = (Date.now() - new Date(s.last_seen).getTime()) / 1000;
  if (ago < 180) return { cls: 'ok', text: 'מחובר' };
  if (ago < 900) return { cls: 'warn', text: 'לא דיווח ' + Math.round(ago / 60) + ' דקות' };
  return { cls: 'bad', text: 'לא מחובר מאז ' + fmtDateTime(s.last_seen) };
}

async function confirmBox(text) { return window.confirm(text); }

// A small form dialog. fields: [{name,label,type,value,options,min,max,required}]
function formDialog(title, fields, okText = 'שמירה') {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = h`<form method="dialog"><h2 style="margin:0">${esc(title)}</h2>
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
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(t));
    const cyc = cycle(day);
    if (!cyc.act.length) return null;
    const g = Math.floor(t / cyc.D), r = t - g * cyc.D;
    let lo = 0, hi = cyc.P - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cyc.starts[mid] <= r) lo = mid; else hi = mid - 1; }
    let st = g * cyc.D + cyc.starts[lo];
    for (let pos = 0; pos < cyc.act.length; pos++) {
      const a = cyc.act[pos], c = a.list[choice(a, lo)], d = ms(c);
      if (t < st + d || pos === cyc.act.length - 1) return { start: st, end: st + d, n: cyc.act.length, pos, loopMs: cyc.starts[lo + 1] - cyc.starts[lo], slot: a.slot, creative: c };
      st += d;
    }
    return null;
  };
}

// ------------------------------------------------------------------ media upload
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

async function uploadCreative(file, group, slot, onStep) {
  const isVideo = /^video\//.test(file.type) || /\.(mp4|m4v|mov|webm)$/i.test(file.name);
  const isImage = /^image\//.test(file.type) || /\.(jpe?g|png|gif|webp)$/i.test(file.name);
  if (!isVideo && !isImage) throw new Error('סוג קובץ לא נתמך: ' + file.name);
  onStep('בודק ' + file.name);
  const info = isVideo ? await probeVideo(file) : await probeImage(file);
  const id = uuid();
  const ext = (file.name.split('.').pop() || (isVideo ? 'mp4' : 'jpg')).toLowerCase();
  const path = `${group.id}/${id}.${ext}`;
  onStep('מעלה ' + file.name + ' (' + fmtSize(file.size) + ')');
  let { error } = await db.storage.from('media').upload(path, file, { contentType: file.type || undefined, upsert: false, cacheControl: '31536000' });
  if (error) throw error;
  let posterPath = null;
  if (isVideo && info.poster) {
    posterPath = `${group.id}/${id}-poster.jpg`;
    ({ error } = await db.storage.from('media').upload(posterPath, info.poster, { contentType: 'image/jpeg', upsert: false, cacheControl: '31536000' }));
    if (error) posterPath = null;
  }
  const row = {
    slot_id: slot.id, name: file.name.replace(/\.[^.]+$/, ''), kind: isVideo ? 'video' : 'image',
    file_path: path, poster_path: posterPath, width: info.width, height: info.height,
    duration: isVideo ? info.duration : null, size_bytes: file.size,
  };
  ({ error } = await db.from('creatives').insert(row));
  if (error) throw error;
}

// ------------------------------------------------------------------ pages
async function loginPage() {
  nav.hidden = true;
  app.innerHTML = h`<div class="card login"><h1>כניסה</h1>
    <form id="lf"><label class="f">מייל<input name="email" type="email" required autocomplete="username"></label>
    <label class="f">סיסמה<input name="password" type="password" required autocomplete="current-password"></label>
    <button class="primary">כניסה</button><div id="lerr" class="bad small"></div></form></div>`;
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const { error } = await db.auth.signInWithPassword({ email: f.email, password: f.password });
    if (error) $('#lerr').textContent = 'הכניסה נכשלה: ' + error.message;
    else route();
  };
}

function setupPage() {
  app.innerHTML = h`<div class="card"><h1>המערכת עוד לא מחוברת לשרת</h1>
    <p>צריך למלא את כתובת השרת והמפתח בקובץ <b>config.js</b> שבתיקייה הראשית. ההוראות נמצאות בקובץ SETUP.md.</p></div>`;
}

async function groupsPage() {
  const [g, s, sl, c] = await Promise.all([
    db.from('groups').select('*').order('name'),
    db.from('screens').select('id,group_id,last_seen'),
    db.from('slots').select('id,group_id,enabled'),
    db.from('creatives').select('id,slot_id,enabled,end_date'),
  ]);
  if (fail(g.error || s.error || sl.error || c.error, 'טעינה')) return;
  const today = todayIL();
  app.innerHTML = h`<div class="row"><h1>קבוצות</h1><span class="spacer"></span><button class="primary" id="addg">+ קבוצה חדשה</button></div>
    <p class="muted small">קבוצה = מסכים שמנגנים את אותו סבב באותו רגע (למשל כל הטוטמים במתחם אחד באותה רזולוציה).</p>
    <div class="grid">${g.data.map((grp) => {
      const scr = s.data.filter((x) => x.group_id === grp.id);
      const online = scr.filter((x) => screenState(x).cls === 'ok').length;
      const slots = sl.data.filter((x) => x.group_id === grp.id && x.enabled);
      const slotIds = new Set(slots.map((x) => x.id));
      const live = c.data.filter((x) => slotIds.has(x.slot_id) && x.enabled && !(x.end_date && x.end_date < today)).length;
      return h`<a class="card" style="text-decoration:none;color:inherit" href="#/group/${grp.id}">
        <div style="font-weight:700;font-size:17px">${esc(grp.name)}</div>
        <div class="small muted">${slots.length} סלוטים · ${live} קריאייטיבים · תמונה ${grp.slot_seconds} שניות</div>
        <div class="small"><span class="dot ${scr.length ? (online === scr.length ? 'ok' : 'warn') : ''}"></span>${online}/${scr.length} מסכים מחוברים</div></a>`;
    }).join('') || '<p class="muted">אין עדיין קבוצות. התחל ב"קבוצה חדשה".</p>'}</div>`;
  $('#addg').onclick = async () => {
    const f = await formDialog('קבוצה חדשה', [
      { name: 'name', label: 'שם (למשל מלחה טוטמים)', required: true },
      { name: 'slot_seconds', label: 'זמן ברירת מחדל לתמונה (שניות)', type: 'number', value: 10, min: 2, max: 300 },
      { name: 'fit', label: 'התאמת תמונה למסך', type: 'select', value: 'contain', options: [['contain', 'התאמה עם שוליים'], ['cover', 'מילוי (חיתוך שוליים)'], ['fill', 'מתיחה']] },
    ]);
    if (!f) return;
    const { data, error } = await db.from('groups').insert({ name: f.name, slot_seconds: +f.slot_seconds || 10, fit: f.fit }).select().single();
    if (!fail(error, 'יצירת קבוצה')) location.hash = '#/group/' + data.id;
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
  const resolutions = [...new Set(screens.filter((s) => s.width && s.height).map((s) => '\u2066' + s.width + '×' + s.height + '\u2069'))];

  function creativeWarnings(c) {
    const w = [];
    if (c.width && c.height && screens.length) {
      const fits = screens.some((s) => s.width && s.height && Math.abs(c.width / c.height - s.width / s.height) < 0.02);
      if (!fits && screens.some((s) => s.width)) w.push(['warn', 'יחס מידות שונה מהמסכים (' + resolutions.join(', ') + ')']);
    }
    if (c.kind === 'video' && c.play_seconds && c.duration && Number(c.play_seconds) < c.duration - 0.2) w.push(['warn', 'הסרטון ייחתך אחרי ' + c.play_seconds + ' שנ\'']);
    if (c.end_date && c.end_date < today) w.push(['', 'הסתיים']);
    else if (c.start_date && c.start_date > today) w.push(['', 'מתחיל ב-' + ilDate(c.start_date)]);
    return w;
  }

  const slotHtml = (s, i) => {
    const list = creatives.filter((c) => c.slot_id === s.id);
    return h`<div class="card slot ${s.enabled ? '' : 'off'}" data-slot="${s.id}">
      <div class="slot-head">
        <span class="pos">${i + 1}</span>
        <input data-f="label" value="${esc(s.label || '')}" placeholder="שם הסלוט / מפרסם" style="flex:1;min-width:140px">
        <select data-f="rotation"><option value="equal" ${s.rotation === 'equal' ? 'selected' : ''}>לסירוגין</option><option value="weighted" ${s.rotation === 'weighted' ? 'selected' : ''}>לפי משקלים</option></select>
        <label class="small"><input type="checkbox" data-f="enabled" ${s.enabled ? 'checked' : ''}> פעיל</label>
        <button data-a="up" title="למעלה" ${i === 0 ? 'disabled' : ''}>▲</button>
        <button data-a="down" title="למטה" ${i === slots.length - 1 ? 'disabled' : ''}>▼</button>
        <button data-a="delslot" class="danger" title="מחיקת סלוט">מחיקה</button>
      </div>
      ${list.map((c) => {
        const w = creativeWarnings(c);
        return h`<div class="cr ${c.enabled ? '' : 'off'}" data-cr="${c.id}">
          <img class="thumb" loading="lazy" src="${esc(mediaUrl(c.kind === 'video' ? c.poster_path || '' : c.file_path))}" alt="">
          <div class="body">
            <div class="name">${esc(c.name)}</div>
            <div class="small muted">${c.kind === 'video' ? 'סרטון ' + (c.duration ?? '?') + ' שנ\'' : 'תמונה'} · ${dims(c.width, c.height)} · ${fmtSize(c.size_bytes)}</div>
            <div>${w.map(([cls, t]) => h`<span class="tag ${cls}">${esc(t)}</span>`).join('')}</div>
            <div class="row small" style="margin-top:4px">
              <label>זמן ניגון <input type="number" step="0.5" min="1" max="600" data-f="play_seconds" value="${c.play_seconds ?? ''}" placeholder="${playSecs({ ...c, play_seconds: null }, group)}"> שנ'</label>
              <label>מ- <input type="date" data-f="start_date" value="${c.start_date || ''}"></label>
              <label>עד <input type="date" data-f="end_date" value="${c.end_date || ''}"></label>
              ${s.rotation === 'weighted' ? h`<label>משקל <input type="number" min="1" max="100" data-f="weight" value="${c.weight}"></label>` : ''}
              <label><input type="checkbox" data-f="enabled" ${c.enabled ? 'checked' : ''}> פעיל</label>
              <a class="btn" href="${esc(mediaUrl(c.file_path))}" target="_blank" rel="noopener">צפייה</a>
              <button data-a="delcr" class="danger">מחיקה</button>
            </div>
          </div></div>`;
      }).join('') || '<p class="muted small">אין קריאייטיבים בסלוט.</p>'}
      <label class="drop">גרור לכאן תמונות או סרטונים, או <u>בחר קבצים</u>
        <input type="file" accept="image/*,video/mp4,video/*" multiple hidden data-a="upload"></label>
      <div class="small muted" data-progress></div>
    </div>`;
  };

  app.innerHTML = h`
    <div class="row"><a href="#/groups" class="btn">→ קבוצות</a><h1 style="margin:0 8px">${esc(group.name)}</h1><span class="spacer"></span>
      <button id="editg">הגדרות קבוצה</button></div>
    <p class="small muted">תמונה ${group.slot_seconds} שניות, סרטון לפי האורך שלו (אפשר לשנות לכל קריאייטיב) · ${{ contain: 'התאמה עם שוליים', cover: 'מילוי', fill: 'מתיחה' }[group.fit]} · הסבב כולל רק סלוטים שיש בהם תוכן פעיל היום.</p>

    <h2>מה המסכים מציגים עכשיו ובהמשך</h2>
    <div class="card"><div class="preview" id="preview"></div><div class="small muted" id="pvinfo"></div></div>

    <div class="row"><h2>סלוטים</h2><span class="spacer"></span><button class="primary" id="addslot">+ סלוט</button></div>
    <div id="slots">${slots.map(slotHtml).join('') || '<p class="muted">אין סלוטים. הוסף סלוט והעלה אליו קריאייטיבים.</p>'}</div>

    <div class="row"><h2>מסכים בקבוצה</h2><span class="spacer"></span><button class="primary" id="addscreen">+ מסך</button></div>
    <div class="tablewrap"><table><tr><th>מסך</th><th>רזולוציה</th><th>מצב</th><th>מציג עכשיו</th><th></th></tr>
    ${screens.map((s) => {
      const st = screenState(s), ls = s.last_status || {};
      return h`<tr data-screen="${s.id}"><td><b>${esc(s.name)}</b><div class="small muted">${esc(s.vnnox_name || '')}</div></td>
        <td>${dims(s.width, s.height)}</td>
        <td><span class="dot ${st.cls}"></span>${esc(st.text)}${ls.media ? h`<div class="small muted">קבצים ${ls.media.ready}/${ls.media.total}${ls.errors ? ' · שגיאות ' + ls.errors : ''}</div>` : ''}</td>
        <td class="small">${ls.showing ? esc((ls.showing.slot || '') + ': ' + ls.showing.creative) : ''}</td>
        <td class="row"><button data-a="copy">העתק כתובת נגן</button><button data-a="editscreen">עריכה</button><button data-a="delscreen" class="danger">מחיקה</button></td></tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">אין מסכים. הוסף מסך כדי לקבל כתובת נגן ל-Vnnox.</td></tr>'}
    </table></div>`;

  // live preview of the coming slots, same rules as the player
  const plan = planner(group, slots, creatives);
  const drawPreview = () => {
    const el = $('#preview');
    if (!el) { clearInterval(groupTimer); return; }
    const p0 = plan(Date.now());
    if (!p0) { el.innerHTML = '<p class="muted">אין תוכן פעיל היום. המסכים יציגו מסך שחור.</p>'; $('#pvinfo').textContent = ''; return; }
    const items = [];
    let prevEnd = 0;
    for (let k = 0; k < Math.max(8, p0.n * 2); k++) {
      const p = k === 0 ? p0 : plan(prevEnd);
      if (!p) break;
      prevEnd = p.end;
      const c = p.creative;
      items.push(h`<div class="pv" ${k === 0 ? 'style="font-weight:700"' : ''}><img src="${esc(mediaUrl(c.kind === 'video' ? c.poster_path || '' : c.file_path))}" alt="">
        <div>${esc(p.slot.label || 'סלוט ' + (p.pos + 1))}</div><div class="t">${k === 0 ? 'עכשיו' : fmtTime(p.start)} · ${Math.round((p.end - p.start) / 100) / 10} שנ'</div></div>`);
    }
    el.innerHTML = items.join('');
    $('#pvinfo').textContent = `הסבב הנוכחי: ${p0.n} סלוטים, ${Math.round(p0.loopMs / 1000)} שניות`;
  };
  drawPreview(); clearInterval(groupTimer); groupTimer = setInterval(drawPreview, 1000);

  // ---- events
  $('#editg').onclick = async () => {
    const f = await formDialog('הגדרות קבוצה', [
      { name: 'name', label: 'שם', value: group.name, required: true },
      { name: 'slot_seconds', label: 'זמן ברירת מחדל לתמונה (שניות)', type: 'number', value: group.slot_seconds, min: 2, max: 300 },
      { name: 'fit', label: 'התאמת תמונה למסך', type: 'select', value: group.fit, options: [['contain', 'התאמה עם שוליים'], ['cover', 'מילוי (חיתוך שוליים)'], ['fill', 'מתיחה']] },
      { name: 'delete', label: 'למחיקת הקבוצה וכל התוכן שלה הקלד: מחק', placeholder: '' },
    ]);
    if (!f) return;
    if (f.delete === 'מחק') {
      const paths = creatives.flatMap((c) => [c.file_path, c.poster_path].filter(Boolean));
      const { error } = await db.from('groups').delete().eq('id', group.id);
      if (fail(error, 'מחיקה')) return;
      if (paths.length) await db.storage.from('media').remove(paths);
      location.hash = '#/groups'; return;
    }
    const { error } = await db.from('groups').update({ name: f.name, slot_seconds: +f.slot_seconds || 10, fit: f.fit }).eq('id', group.id);
    if (!fail(error, 'שמירה')) { toast('נשמר. המסכים יתעדכנו תוך כ-2 דקות'); route(); }
  };

  $('#addslot').onclick = async () => {
    const pos = slots.length ? Math.max(...slots.map((s) => s.position)) + 1 : 1;
    const { error } = await db.from('slots').insert({ group_id: group.id, position: pos, label: '' });
    if (!fail(error, 'הוספת סלוט')) route();
  };

  $('#addscreen').onclick = async () => {
    const f = await formDialog('מסך חדש', [
      { name: 'name', label: 'שם המסך', required: true },
      { name: 'vnnox_name', label: 'שם הנגן ב-Vnnox (לא חובה)' },
      { name: 'width', label: 'רוחב (פיקסלים)', type: 'number', value: screens[0]?.width || '', min: 1, max: 10000 },
      { name: 'height', label: 'גובה (פיקסלים)', type: 'number', value: screens[0]?.height || '', min: 1, max: 10000 },
    ]);
    if (!f) return;
    const { error } = await db.from('screens').insert({ group_id: group.id, name: f.name, vnnox_name: f.vnnox_name || null, width: +f.width || null, height: +f.height || null });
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
        if (!fail(error, 'שמירה')) { toast('נשמר'); if (inp.dataset.f !== 'label') route(); }
      };
    });
    const swap = async (dir) => {
      const order = slots.slice();
      const j = idx + dir;
      if (j < 0 || j >= order.length) return;
      [order[idx], order[j]] = [order[j], order[idx]];
      const ups = order.map((x, k) => (x.position !== k + 1 ? db.from('slots').update({ position: k + 1 }).eq('id', x.id) : null)).filter(Boolean);
      const res = await Promise.all(ups);
      if (!fail(res.find((r) => r.error)?.error, 'הזזה')) route();
    };
    $('[data-a=up]', el).onclick = () => swap(-1);
    $('[data-a=down]', el).onclick = () => swap(1);
    $('[data-a=delslot]', el).onclick = async () => {
      const list = creatives.filter((c) => c.slot_id === s.id);
      if (!(await confirmBox(`למחוק את הסלוט${list.length ? ' ואת ' + list.length + ' הקריאייטיבים שבו' : ''}?`))) return;
      const { error } = await db.from('slots').delete().eq('id', s.id);
      if (fail(error, 'מחיקה')) return;
      const paths = list.flatMap((c) => [c.file_path, c.poster_path].filter(Boolean));
      if (paths.length) await db.storage.from('media').remove(paths);
      route();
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
          if (!fail(error, 'שמירה')) { toast('נשמר. המסכים יתעדכנו תוך כ-2 דקות'); route(); }
        };
      });
      $('[data-a=delcr]', row).onclick = async () => {
        if (!(await confirmBox(`למחוק את "${c.name}"?`))) return;
        const { error } = await db.from('creatives').delete().eq('id', c.id);
        if (fail(error, 'מחיקה')) return;
        await db.storage.from('media').remove([c.file_path, c.poster_path].filter(Boolean));
        route();
      };
    });
    // upload (button or drag and drop)
    const input = $('[data-a=upload]', el), drop = $('.drop', el), prog = $('[data-progress]', el);
    const doUpload = async (files) => {
      files = Array.from(files || []);
      if (!files.length) return;
      let ok = 0;
      for (const file of files) {
        try { await uploadCreative(file, group, s, (t) => { prog.textContent = t; }); ok++; }
        catch (e) { fail(e, file.name); }
      }
      prog.textContent = '';
      if (ok) { toast(`הועלו ${ok} קבצים`); route(); }
    };
    input.onchange = () => doUpload(input.files);
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('hover'); };
    drop.ondragleave = () => drop.classList.remove('hover');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('hover'); doUpload(e.dataTransfer.files); };
  });

  $$('[data-screen]').forEach((tr) => {
    const s = screens.find((x) => x.id === tr.dataset.screen);
    $('[data-a=copy]', tr).onclick = async () => {
      const url = playerUrl(s.player_key);
      try { await navigator.clipboard.writeText(url); toast('הכתובת הועתקה. הדבק אותה בווידג\'ט Webpage ב-Vnnox'); }
      catch (e) { window.prompt('העתק את הכתובת:', url); }
    };
    $('[data-a=editscreen]', tr).onclick = async () => {
      const f = await formDialog('עריכת מסך', [
        { name: 'name', label: 'שם המסך', value: s.name, required: true },
        { name: 'vnnox_name', label: 'שם הנגן ב-Vnnox', value: s.vnnox_name || '' },
        { name: 'width', label: 'רוחב', type: 'number', value: s.width || '', min: 1, max: 10000 },
        { name: 'height', label: 'גובה', type: 'number', value: s.height || '', min: 1, max: 10000 },
        { name: 'newkey', label: 'כתובת נגן חדשה (אם הכתובת דלפה)', type: 'select', value: 'no', options: [['no', 'להשאיר'], ['yes', 'ליצור כתובת חדשה (צריך לעדכן ב-Vnnox)']] },
      ]);
      if (!f) return;
      const upd = { name: f.name, vnnox_name: f.vnnox_name || null, width: +f.width || null, height: +f.height || null };
      if (f.newkey === 'yes') upd.player_key = uuid().replace(/-/g, '');
      const { error } = await db.from('screens').update(upd).eq('id', s.id);
      if (!fail(error, 'שמירה')) route();
    };
    $('[data-a=delscreen]', tr).onclick = async () => {
      if (!(await confirmBox(`למחוק את המסך "${s.name}"? הנגן יפסיק לקבל תוכן.`))) return;
      const { error } = await db.from('screens').delete().eq('id', s.id);
      if (!fail(error, 'מחיקה')) route();
    };
  });
}

async function statusPage() {
  const [g, s] = await Promise.all([db.from('groups').select('id,name').order('name'), db.from('screens').select('*').order('name')]);
  if (fail(g.error || s.error, 'טעינה')) return;
  const groups = Object.fromEntries(g.data.map((x) => [x.id, x.name]));
  const rows = s.data.map((x) => ({ ...x, st: screenState(x) }))
    .sort((a, b) => ({ bad: 0, warn: 1, '': 2, ok: 3 }[a.st.cls] - { bad: 0, warn: 1, '': 2, ok: 3 }[b.st.cls]));
  const okN = rows.filter((x) => x.st.cls === 'ok').length;
  app.innerHTML = h`<div class="row"><h1>מצב מסכים</h1><span class="spacer"></span><span>${okN}/${rows.length} מחוברים</span><button id="refresh">רענון</button></div>
    <div class="tablewrap"><table><tr><th>מסך</th><th>קבוצה</th><th>מצב</th><th>מציג עכשיו</th><th>פרטים</th></tr>
    ${rows.map((x) => {
      const ls = x.last_status || {};
      return h`<tr><td><b>${esc(x.name)}</b></td><td><a href="#/group/${x.group_id}">${esc(groups[x.group_id] || '')}</a></td>
        <td><span class="dot ${x.st.cls}"></span>${esc(x.st.text)}</td>
        <td class="small">${ls.showing ? esc((ls.showing.slot || '') + ': ' + ls.showing.creative) : ''}</td>
        <td class="small muted">${ls.v ? esc(`גרסה ${ls.v} · קבצים ${ls.media ? ls.media.ready + '/' + ls.media.total : '?'} · שגיאות ${ls.errors ?? 0} · טעינות דף ${ls.page_loads ?? '?'} · ${ls.window || ''}`) : ''}
          ${ls.recent_errors && ls.recent_errors.length ? h`<div class="bad">${esc(ls.recent_errors[ls.recent_errors.length - 1])}</div>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">אין מסכים.</td></tr>'}</table></div>`;
  $('#refresh').onclick = route;
}

// ------------------------------------------------------------------ router
async function route() {
  clearInterval(groupTimer);
  if (!db) return setupPage();
  const { data } = await db.auth.getSession();
  if (!data.session) return loginPage();
  nav.hidden = false;
  const hash = location.hash || '#/groups';
  $$('#nav a').forEach((a) => a.classList.toggle('on', hash.startsWith(a.getAttribute('href'))));
  const m = /^#\/group\/([\w-]+)/.exec(hash);
  try {
    if (m) await groupPage(m[1]);
    else if (hash.startsWith('#/status')) await statusPage();
    else await groupsPage();
  } catch (e) { fail(e); }
}

if (CFG.supabaseUrl && CFG.anonKey) {
  db = createClient(CFG.supabaseUrl, CFG.anonKey, { auth: { persistSession: true } });
}
document.getElementById('logout').onclick = async () => { await db.auth.signOut(); route(); };
window.addEventListener('hashchange', route);
route();
