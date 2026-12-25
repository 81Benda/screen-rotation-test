// vnnox-publish: keeps the screens of live playlists (groups.live) up to date. A live playlist
// plays on its screens as a native Vnnox program (pages.ts builds it), and any change in it, by
// anyone and from any page, reaches all its screens: every minute pg_cron asks this function to
// compare what the playlist should play with what each screen got (screens.publish_*). A program
// also holds the changes that are already scheduled (timeline in pages.ts), so that they happen
// on time also on a screen with no connection.
//
// Secrets: the same VNNOX_* as vnnox-status. Deploy with JWT checking off (--no-verify-jwt):
// Vnnox reports back with no Supabase login, so this function checks every caller by itself.
//
// POST {action: "tick"} with x-cron-key (pg_cron, SETUP.md; the key is in Vault): all live playlists.
// POST, signed in as a system admin, or with x-cron-key:
//   {action: "check", group_id}        what the playlist plays now: {live, pages, seconds, loops,
//                                      shortened, problems, stale: [screens that don't have it yet],
//                                      changes: scheduled changes in the next 30 days,
//                                      ahead: {screen: how many of them it already has}}
//   {action: "sync", group_id, start}  sends it now to the screens that don't have it, and tries
//                                      again where it failed. start: true makes the playlist live
//   {action: "join", path, parts}      (x-cron-key only; this function calls itself) makes one file
//                                      out of contents that play one after the other
//   {action: "screenshot", screen_id}  asks the player for a picture of its screen
// POST ?pub=<publication>&t=<token>, ?shot=<screen>&t=<token> or ?clock=<when asked>&t=<token>:
// reports from Vnnox.
//
// A program that is sent replaces the one the player has, whatever it is.
import { createHash } from 'node:crypto';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { listPlayers, type Player, request, snKey, wallMs } from '../vnnox-status/vnnox.ts';
import { JoinError, joinTracks, readMp4, stillTrack } from './join.ts';
import { decodeImage, encodeStill } from './still.ts';
import {
  BLACK, BLACK_PAGE, buildPages, type Built, contentOf, covers, fits, joinedPath, joinPages, minIL, type Page, type Part, type Plan,
  planOf, programBody, programPages, readClock, readProgress, type Segment, timeline,
} from './pages.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const UUID = /^[0-9a-f-]{36}$/i;
const base = Deno.env.get('SUPABASE_URL')!;
const db = createClient(base, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
// A black 16x16 PNG, put in the media bucket the first time it is needed.
const BLACK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQAQAAAAA3iMLMAAAADElEQVR42mNgIA0AAAAwAAEodEl9AAAAAElFTkSuQmCC';
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
// A problem the person can fix; shown as it is.
class Problem extends Error {}
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

// The data of a query, or its error thrown.
async function ok<T>(q: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
}

function vnnox() {
  const host = (Deno.env.get('VNNOX_HOST') ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const key = Deno.env.get('VNNOX_APP_KEY') ?? '', secret = Deno.env.get('VNNOX_APP_SECRET') ?? '';
  if (!host || !key || !secret) throw new Problem('חסרים פרטי VNNOX (VNNOX_HOST, VNNOX_APP_KEY, VNNOX_APP_SECRET)');
  return {
    players: () => listPlayers(host, key, secret),
    post: (path: string, body: unknown) => request(host, key, secret, path, body),
  };
}

// What a playlist should play, now and in the changes ahead. problems = why it can't be sent as it is.
async function loadPlaylist(groupId: string) {
  const group = await ok(db.from('groups').select('*').eq('id', groupId).maybeSingle()) as Row | null;
  if (!group) throw new Problem('רשימת הניגון לא נמצאה');
  const slots = await ok(db.from('slots').select('*').eq('group_id', groupId)) as Row[];
  const creatives = slots.length
    ? await ok(db.from('creatives').select('*, variant:media_variants!creatives_variant_id_fkey(width,height,fit)').in('slot_id', slots.map((s) => s.id))) as Row[]
    : [];
  const problems: string[] = [];
  // Files that were not made for this playlist's size would be stretched, and may have sound.
  const live = new Set(slots.filter((s) => s.enabled).map((s) => s.id));
  const wrong = creatives.filter((c) => live.has(c.slot_id) && c.enabled
    && !(c.variant && c.variant.width === group.width && c.variant.height === group.height && c.variant.fit === group.fit));
  if (wrong.length) problems.push((wrong.length === 1 ? 'קובץ אחד לא מותאם' : wrong.length + ' קבצים לא מותאמים') + ' לגודל הרשימה. צריך ללחוץ "התאמת הכל"');
  const content = contentOf(group, slots, creatives), now = Date.now();
  const bytes = new Map(content.slots.flatMap((s) => s.creatives.map((c) => [c.file_path, c.bytes] as const)));
  const bad = new Set((await ok(db.from('vnnox_joined').select('file_path').not('error', 'is', null)) as Row[]).map((x) => x.file_path as string));
  // the pages as they are sent: videos joined, or black when nothing is on air
  const make = (at: string) => {
    const b = buildPages(content, at);
    const pages = b.pages.length ? joinPages(b.pages, bytes, bad) : [BLACK_PAGE];
    const size = [...new Map(pages.map((p) => [p.path, (p.parts ?? [p]).reduce((n, x) => n + (bytes.get(x.path) ?? 0), 0)])).values()];
    return { pages, h: sha(pages), bytes: size.reduce((x, y) => x + y, 0) };
  };
  const keyOf = (l: Segment[]) => sha(l.map((s) => [s.from, s.h]));
  let built: Built = { pages: [], loops: 0, slots: 0, seconds: 0, shortened: false }, list: Segment[] = [];
  try { built = buildPages(content, minIL(now)); list = timeline(content, now, make); } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); }
  // The key this same content had a minute ago: when it is the one of the last check, nobody
  // edited anything, and only the clock changed what is on air.
  const keyBefore = () => { try { return keyOf(timeline(content, now - 60000, make)); } catch { return null; } };
  return { group, built, list, now, key: keyOf(list), keyBefore, empty: !built.pages.length, problems };
}

// What a screen has: the plan of its last publication. One from before v16 has only a key, of a
// program with nothing ahead.
const SCREEN = 'id,vnnox_sn,publish_state,publish_at,player_clock,vnnox_publications(pages_key,plan)';
const planIn = (s: Row): Plan | null => {
  const p = s.vnnox_publications;
  return p ? p.plan ?? { clock: null, segs: [{ from: null, h: p.pages_key }] } : null;
};

// url, md5 and size of every file in the program. Each file is read once, in a stream.
async function filesOf(paths: string[]) {
  const url = (p: string) => `${base}/storage/v1/object/public/media/${p.split('/').map(encodeURIComponent).join('/')}`;
  const files = new Map<string, { url: string; md5: string; size: number }>();
  for (let i = 0; i < paths.length; i += 100) {
    for (const f of await ok(db.from('vnnox_files').select('*').in('file_path', paths.slice(i, i + 100))) as Row[]) {
      files.set(f.file_path, { url: url(f.file_path), md5: f.md5, size: Number(f.size_bytes) });
    }
  }
  const todo = paths.filter((p) => !files.has(p));
  if (todo.includes(BLACK)) {
    await ok(db.storage.from('media').upload(BLACK, Uint8Array.from(atob(BLACK_PNG), (c) => c.charCodeAt(0)), { contentType: 'image/png', upsert: true }));
  }
  const work = async () => {
    for (let p = todo.pop(); p; p = todo.pop()) {
      const res = await fetch(url(p));
      if (!res.ok || !res.body) throw new Error(`קובץ לא נמצא באחסון (${res.status}): ${p}`);
      const md5 = createHash('md5');
      let size = 0;
      for await (const chunk of res.body) { md5.update(chunk); size += chunk.length; }
      const f = { url: url(p), md5: md5.digest('hex'), size };
      files.set(p, f);
      await ok(db.from('vnnox_files').upsert({ file_path: p, md5: f.md5, size_bytes: size }));
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return files;
}

// ---------- joined files (joinPages in pages.ts) ----------

const HOUR = 3600000;
const MAKE_MS = 100000; // the function may run 150 seconds

// Makes one joined file. It runs in a call of its own, because every call may use 2 seconds of
// processor time and 256 MB. A JoinError is written down, and those contents are not joined.
async function join(path: string, parts: Part[]) {
  try {
    const tracks = [];
    for (const p of parts) {
      const res = await fetch(`${base}/storage/v1/object/public/media/${p.path.split('/').map(encodeURIComponent).join('/')}`);
      if (!res.ok) throw new Error(`קובץ לא נמצא באחסון (${res.status}): ${p.path}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (p.type === 'VIDEO') { tracks.push(readMp4(buf)); continue; }
      const im = decodeImage(buf);
      tracks.push(await stillTrack(im.rgba, im.width, im.height, p.ms, encodeStill));
    }
    const { chunks, size } = joinTracks(tracks);
    const md5 = createHash('md5');
    for (const c of chunks) md5.update(c);
    await ok(db.storage.from('media').upload(path, new Blob(chunks as BlobPart[], { type: 'video/mp4' }), { contentType: 'video/mp4', cacheControl: '31536000', upsert: true }));
    await ok(db.from('vnnox_files').upsert({ file_path: path, md5: md5.digest('hex'), size_bytes: size }));
    await ok(db.from('vnnox_joined').upsert({ file_path: path, error: null, used_at: new Date().toISOString() }));
    return { ok: true, size };
  } catch (e) {
    if (!(e instanceof JoinError)) throw e;
    await ok(db.from('vnnox_joined').upsert({ file_path: path, error: e.message, used_at: new Date().toISOString() }));
    return { ok: false, error: e.message };
  }
}

// Makes the joined files of a program that don't exist yet. false = some can't be made, and the
// pages must be built again without them.
async function makeJoined(pages: Page[]) {
  const all = new Map(pages.filter((p) => p.parts).map((p) => [p.path, p.parts!]));
  if (!all.size) return true;
  const have = new Set<string>();
  const names = [...all.keys()], started = Date.now();
  for (let i = 0; i < names.length; i += 100) {
    for (const f of await ok(db.from('vnnox_files').select('file_path').in('file_path', names.slice(i, i + 100))) as Row[]) have.add(f.file_path);
  }
  const cronKey = await ok(db.rpc('vnnox_cron_key')) as string;
  let good = true;
  for (const [path, parts] of all) {
    if (have.has(path)) continue;
    // the ones that are ready stay, and the next minute goes on from here
    if (Date.now() - started > MAKE_MS) throw new Error('הכנת הקבצים למסכים עוד לא הסתיימה. היא תמשיך לבד בדקה הבאה');
    const res = await fetch(`${base}/functions/v1/vnnox-publish`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-key': cronKey }, body: JSON.stringify({ action: 'join', path, parts }),
    });
    const out = await res.json().catch(() => null);
    if (out?.ok) continue;
    // 546 = the call went over its processor time or memory, and would again
    if (res.status === 546) await ok(db.from('vnnox_joined').upsert({ file_path: path, error: 'הקובץ המחובר כבד מדי להכנה', used_at: new Date().toISOString() }));
    else if (!res.ok) throw new Error('הכנת קובץ למסכים נכשלה: ' + (out?.error ?? res.status));
    good = false;
  }
  return good;
}

// Notes which joined files are in use, and deletes those that no playlist used for a day. (If one
// is needed again, it is made again.) A failure is remembered for a month: the files don't change.
async function keepJoined(pages: Page[]) {
  const names = [...new Set(pages.filter((p) => p.parts).map((p) => p.path))];
  for (let i = 0; i < names.length; i += 100) {
    await ok(db.from('vnnox_joined').update({ used_at: new Date().toISOString() }).in('file_path', names.slice(i, i + 100)).lt('used_at', new Date(Date.now() - HOUR).toISOString()));
  }
}
async function dropJoined() {
  const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString();
  await ok(db.from('vnnox_joined').delete().not('error', 'is', null).lt('used_at', ago(24 * 30)));
  const old = (await ok(db.from('vnnox_joined').select('file_path').is('error', null).lt('used_at', ago(24)).limit(50)) as Row[]).map((x) => x.file_path as string);
  if (!old.length) return;
  await ok(db.storage.from('media').remove(old));
  await ok(db.from('vnnox_files').delete().in('file_path', old));
  await ok(db.from('vnnox_joined').delete().in('file_path', old));
}

const setScreens = (ids: string[], row: Row) => (ids.length ? ok(db.from('screens').update(row).in('id', ids)) : Promise.resolve(null));

// Sends a program to screens whose clocks are the same, and writes on each one how it went.
async function send(groupId: string, list: Segment[], clock: string | null, screens: Row[], players: Player[]) {
  const pages = programPages(list, clock), plan = planOf(list, clock);
  const key = list.length > 1 ? sha(plan) : list[0].h;
  const files = await filesOf([...new Set(pages.map((x) => x.path))]);
  // the same version sent again (a new screen, or a screen that was offline) keeps its row
  let pub = await ok(db.from('vnnox_publications').select('id,token').eq('group_id', groupId).eq('pages_key', key)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()) as Row | null;
  pub ??= await ok(db.from('vnnox_publications').insert({ group_id: groupId, pages_key: key, pages: pages.length, plan }).select('id,token').single()) as Row;
  const noticeUrl = `${base}/functions/v1/vnnox-publish?pub=${pub!.id}&t=${pub!.token}`;
  const bySn = new Map(players.map((x) => [snKey(x.sn), x]));
  const fresh = { publish_id: pub!.id, publish_progress: 0, publish_error: null, publish_at: new Date().toISOString() };

  const found = screens.map((s) => ({ s, pl: bySn.get(snKey(s.vnnox_sn)) }));
  const missing = found.filter((x) => !x.pl).map((x) => x.s.id);
  await setScreens(missing, { ...fresh, publish_state: 'failed', publish_error: 'הנגן לא נמצא בחשבון Vnnox' });
  const off = found.filter((x) => x.pl && !x.pl.online);
  const on = found.filter((x) => x.pl?.online);
  for (const { s, pl } of [...off, ...on]) {
    await setScreens([s.id], { ...fresh, vnnox_player_id: pl!.id, publish_state: pl!.online ? 'sent' : 'waiting' });
  }
  const sum = { sent: 0, waiting: off.length, failed: missing.length };
  for (let i = 0; i < on.length; i += 100) {
    const part = on.slice(i, i + 100);
    try {
      const out = await vnnox().post('/v2/player/program/normal', programBody(part.map((x) => x.pl!.id), pages, files, noticeUrl));
      const okIds = new Set<string>((out?.success ?? []).map(String));
      // Vnnox gives no reason. A player that just lost its connection is the usual one, so it is
      // tried again like the ones that are known to be offline.
      const no = part.filter((x) => !okIds.has(x.pl!.id)).map((x) => x.s.id);
      await setScreens(no, { publish_state: 'waiting' });
      sum.sent += part.length - no.length; sum.waiting += no.length;
    } catch (e) {
      await setScreens(part.map((x) => x.s.id), { publish_state: 'failed', publish_error: String(e instanceof Error ? e.message : e).slice(0, 300) });
      sum.failed += part.length;
    }
  }
  return sum;
}

const RETRY_MS = 30 * 60000;

// Brings the screens of a live playlist up to date. now = someone pressed a button: don't wait
// for edits to settle, and try failed screens again. all = also screens that already got it (when
// a playlist goes live, they may play something else meanwhile).
async function sync(groupId: string, now: boolean, all: boolean, getPlayers: () => Promise<Player[]>) {
  const none = { sent: 0, waiting: 0, failed: 0 };
  // one check at a time for each playlist, or a slow one would send twice
  const free = new Date(Date.now() - 3 * 60000).toISOString();
  const mine = await ok(db.from('groups').update({ live_lock: new Date().toISOString() }).eq('id', groupId).eq('live', true)
    .or(`live_lock.is.null,live_lock.lt.${free}`).select('id')) as Row[];
  if (!mine.length) { if (now) throw new Problem('עדכון של הרשימה הזו כבר רץ. נסה שוב בעוד דקה'); return none; }
  const done: Row = { live_lock: null };
  try {
    let { group, list, now: at, key, keyBefore, problems } = await loadPlaylist(groupId);
    done.live_problem = problems.length ? problems.join('. ') : null;
    if (problems.length) { if (now) throw new Problem(done.live_problem); return none; }
    // Every program starts over from its first page, so a change is sent only when a minute
    // passed with no other change. A start or end time that arrived is sent at once, to screens
    // that don't have it already.
    done.live_key = key;
    await keepJoined(list.flatMap((s) => s.pages));
    if (!now && group.live_key !== key && group.live_key !== keyBefore()) return none;
    const screens = await ok(db.from('screens').select(SCREEN)
      .eq('group_id', groupId).not('vnnox_sn', 'is', null)) as Row[];
    let due = screens.filter((s) => all || !covers(planIn(s), list, s.player_clock, at) || s.publish_state === 'waiting'
      || (s.publish_state === 'failed' && (now || Date.now() - Date.parse(s.publish_at) > RETRY_MS)));
    if (!due.length) return none;
    const players = await getPlayers();
    // offline screens that already wait keep waiting
    const online = new Set(players.filter((x) => x.online).map((x) => snKey(x.sn)));
    due = due.filter((s) => all || s.publish_state !== 'waiting' || online.has(snKey(s.vnnox_sn)));
    if (!due.length) return none;
    const most = () => list.slice(0, Math.max(...due.map((s) => fits(list, s.player_clock)))).flatMap((s) => s.pages);
    if (!await makeJoined(most())) {
      ({ list, key } = await loadPlaylist(groupId));
      if (!list.length) return none; // edited meanwhile into something that can't be sent
      done.live_key = key;
      // what fails here too is left out the next minute
      if (!await makeJoined(most())) throw new Error('הכנת הקבצים למסכים נכשלה');
    }
    const sum = { ...none };
    for (const clock of new Set(due.map((s) => s.player_clock as string | null))) {
      const out = await send(groupId, list.slice(0, fits(list, clock)), clock, due.filter((s) => s.player_clock === clock), players);
      sum.sent += out.sent; sum.waiting += out.waiting; sum.failed += out.failed;
    }
    return sum;
  } finally {
    await ok(db.from('groups').update(done).eq('id', groupId));
  }
}

// ---------- the players' clocks ----------
// The changes ahead are written in the player's own clock (pages.ts). The only place where Vnnox
// tells it is the report of a screenshot, so every screen of a live playlist is asked for one
// every few hours: a clock can be set again, by a person or by the network.

const CLOCK_MS = 6 * HOUR, ASK_AGAIN_MS = 10 * 60000;
const clockToken = async (at: string) => sha(['clock', at, await ok(db.rpc('vnnox_cron_key'))]);

async function askClocks(getPlayers: () => Promise<Player[]>) {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const due = await ok(db.from('screens').select('id,vnnox_sn,groups!inner(live)').eq('groups.live', true).not('vnnox_sn', 'is', null)
    .or(`player_clock_at.is.null,player_clock_at.lt.${ago(CLOCK_MS)}`).or(`player_clock_asked.is.null,player_clock_asked.lt.${ago(ASK_AGAIN_MS)}`)) as Row[];
  if (!due.length) return;
  await setScreens(due.map((s) => s.id), { player_clock_asked: new Date().toISOString() });
  const bySn = new Map((await getPlayers()).filter((x) => x.online).map((x) => [snKey(x.sn), x]));
  const ids: string[] = [];
  for (const s of due) {
    const pl = bySn.get(snKey(s.vnnox_sn));
    if (!pl) continue;
    await setScreens([s.id], { vnnox_player_id: pl.id });
    ids.push(pl.id);
  }
  for (let i = 0; i < ids.length; i += 100) {
    const at = String(Date.now());
    await vnnox().post('/v2/player/real-time-control/screen-capture',
      { playerIds: ids.slice(i, i + 100), noticeUrl: `${base}/functions/v1/vnnox-publish?clock=${at}&t=${await clockToken(at)}` });
  }
}

// The answer: {playerId, playerTime: "2026-12-24 16:22:32"}. It is the time of the screenshot, a
// few seconds after it was asked for. An answer that took long says too little about the clock.
async function clockReport(at: string, body: Row) {
  const asked = Number(at), wall = wallMs(body.playerTime);
  if (wall === null || !body.playerId || Date.now() - asked > 5 * 60000) return;
  for (const s of await ok(db.from('screens').select('id,player_clock').eq('vnnox_player_id', String(body.playerId))) as Row[]) {
    await setScreens([s.id], { player_clock: readClock(s.player_clock, wall - asked, asked), player_clock_at: new Date().toISOString() });
  }
}

async function tick() {
  let list: Promise<Player[]> | null = null;
  const players = () => (list ??= vnnox().players());
  const out: Row = {};
  for (const g of await ok(db.from('groups').select('id').eq('live', true)) as Row[]) {
    try { out[g.id] = await sync(g.id, false, false, players); } catch (e) { out[g.id] = e instanceof Error ? e.message : String(e); console.error('tick', g.id, e); }
  }
  try { await askClocks(players); } catch (e) { console.error('askClocks', e); }
  try { await dropJoined(); } catch (e) { console.error('dropJoined', e); }
  await ok(db.rpc('vnnox_prune')); // versions that no screen has any more, older than a month
  return { ok: true, playlists: out };
}

// A report from Vnnox. They come late and out of order, so progress only goes up.
async function report(q: URLSearchParams, body: Row) {
  const t = q.get('t') ?? '', clock = q.get('clock');
  if (clock) {
    if (!/^\d{13}$/.test(clock) || t !== await clockToken(clock)) return false;
    await clockReport(clock, body);
    return true;
  }
  const shot = q.get('shot') ?? '', pub = q.get('pub') ?? '';
  if (!t || !UUID.test(shot || pub)) return false;
  if (shot) {
    if (typeof body.screenShotUrl !== 'string' || !/^https:\/\//.test(body.screenShotUrl)) return true;
    await ok(db.from('screens').update({ shot_url: body.screenShotUrl.slice(0, 2000), shot_at: new Date().toISOString() }).eq('id', shot).eq('shot_token', t));
    return true;
  }
  if (!await ok(db.from('vnnox_publications').select('id').eq('id', pub).eq('token', t).maybeSingle())) return false;
  const r = readProgress(body);
  if (!r) return true;
  const upd = (row: Row) => db.from('screens').update(row).eq('publish_id', pub).eq('vnnox_player_id', r.playerId);
  if (r.error) await ok(upd({ publish_state: 'failed', publish_error: r.error }).in('publish_state', ['sent', 'waiting', 'downloading']));
  else if (r.progress >= 1) await ok(upd({ publish_state: 'done', publish_progress: 1, publish_error: null }));
  else await ok(upd({ publish_state: 'downloading', publish_progress: r.progress }).in('publish_state', ['sent', 'waiting', 'downloading']).lte('publish_progress', r.progress));
  return true;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  try {
    const q = new URL(req.url).searchParams;
    const b = await req.json().catch(() => ({})) ?? {};
    if (q.has('pub') || q.has('shot') || q.has('clock')) return await report(q, b) ? new Response('ok') : json({ error: 'forbidden' }, 403);

    const cronKey = req.headers.get('x-cron-key');
    const server = !!cronKey && cronKey === await ok(db.rpc('vnnox_cron_key'));
    if (b.action === 'tick') return server ? json(await tick()) : json({ error: 'forbidden' }, 403);

    if (b.action === 'join') {
      if (!server) return json({ error: 'forbidden' }, 403);
      if (!Array.isArray(b.parts) || b.path !== joinedPath(b.parts)) return json({ error: 'bad path' }, 400);
      return json(await join(b.path, b.parts));
    }

    if (!server) {
      const caller = createClient(base, Deno.env.get('SUPABASE_ANON_KEY')!, {
        global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } }, auth: { persistSession: false },
      });
      const { data: me } = await caller.auth.getUser();
      const { data: isAdmin, error: adminErr } = await caller.rpc('is_admin');
      if (!me?.user || adminErr || !isAdmin) return json({ error: 'אין הרשאה' }, 403);
    }

    if (b.action === 'screenshot') {
      if (!UUID.test(String(b.screen_id))) return json({ error: 'חסר מסך' }, 400);
      const s = await ok(db.from('screens').select('id,vnnox_sn').eq('id', b.screen_id).maybeSingle()) as Row | null;
      const vx = vnnox();
      const pl = s?.vnnox_sn && (await vx.players()).find((x) => snKey(x.sn) === snKey(s.vnnox_sn));
      if (!s || !pl) throw new Problem('המסך לא מקושר לנגן ב-Vnnox');
      const token = crypto.randomUUID().replace(/-/g, '');
      await ok(db.from('screens').update({ shot_token: token }).eq('id', s.id));
      const out = await vx.post('/v2/player/real-time-control/screen-capture',
        { playerIds: [pl.id], noticeUrl: `${base}/functions/v1/vnnox-publish?shot=${s.id}&t=${token}` });
      if (!(out?.success ?? []).map(String).includes(pl.id)) throw new Problem('המסך לא ענה. כנראה אין לו תקשורת');
      return json({ ok: true });
    }

    if (!UUID.test(String(b.group_id))) return json({ error: 'חסרה רשימת ניגון' }, 400);
    if (b.action === 'check') {
      const { group, built, list, now, empty, problems } = await loadPlaylist(b.group_id);
      const screens = await ok(db.from('screens').select(SCREEN).eq('group_id', group.id).not('vnnox_sn', 'is', null)) as Row[];
      const good = list.length ? screens.filter((s) => covers(planIn(s), list, s.player_clock, now)) : [];
      const ahead = Object.fromEntries(good.map((s) => [s.id, planIn(s)!.segs.filter((x) => x.from !== null && x.from > now).length]));
      return json({ ok: true, live: group.live, empty, pages: built.pages.length, seconds: built.seconds, loops: built.loops, shortened: built.shortened,
        problems, stale: screens.filter((s) => !good.includes(s)).map((s) => s.id), changes: Math.max(0, list.length - 1), ahead });
    }
    if (b.action === 'sync') {
      if (b.start) {
        const { empty, problems } = await loadPlaylist(b.group_id);
        if (empty) problems.push('אין ברשימה תוכן פעיל עכשיו');
        if (problems.length) throw new Problem(problems.join('. '));
        await ok(db.from('groups').update({ live: true }).eq('id', b.group_id));
      }
      return json({ ok: true, ...await sync(b.group_id, true, !!b.start, () => vnnox().players()) });
    }
    return json({ error: 'פעולה לא מוכרת' }, 400);
  } catch (e) {
    if (!(e instanceof Problem)) console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof Problem ? 400 : 502);
  }
});
