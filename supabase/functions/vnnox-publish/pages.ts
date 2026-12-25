// Turns a playlist into the pages of a native Vnnox program. No Deno or network here, so it is
// tested with Node (tools/vnnox-pages.test.mjs).
//
// Vnnox plays a program's pages one after the other, forever. Our rotation (every loop goes over
// the slots in order, and a slot with several creatives plays the next one each loop) is written
// out in full: one page for each showing, for as many loops as it takes until everything is back
// at its start. Same rules as buildCycle in player/player.js and planner in admin/admin.js.

import { createHash } from 'node:crypto';

export type Creative = {
  id: string; kind: 'image' | 'video'; file_path: string; ms: number; bytes: number; weight: number; exclusive: boolean;
  start: string | null; end: string | null; // "2026-12-24 08:30", Israel time
};
export type Content = { slots: { id: string; rotation: string; creatives: Creative[] }[] };
export type Part = { type: 'VIDEO' | 'PICTURE'; ms: number; path: string };
// parts: the contents of a joined file (joinPages), in order
export type Page = Part & { name: string; parts?: Part[] };
export type Built = { pages: Page[]; loops: number; slots: number; seconds: number; shortened: boolean };

// The page limit of Vnnox is not documented; an LCB2K took and played one of 300.
// Longer rotations are cut to fewer loops.
export const MAX_PAGES = 200;

const hm = (t: unknown, dflt: string) => (t ? String(t).slice(0, 5) : dflt);

// What the screens need from the database rows: slots and creatives that are switched on, in
// playing order.
// deno-lint-ignore no-explicit-any
export function contentOf(group: any, slots: any[], creatives: any[]): Content {
  const byAge = (a: any, b: any) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1);
  return {
    slots: slots.filter((s) => s.enabled).sort((a, b) => a.position - b.position || byAge(a, b)).map((s) => ({
      id: s.id, rotation: s.rotation,
      creatives: creatives.filter((c) => c.slot_id === s.id && c.enabled).sort(byAge).map((c) => ({
        id: c.id, kind: c.kind, file_path: c.file_path, weight: c.weight || 1, exclusive: !!c.exclusive, bytes: Number(c.size_bytes) || 0,
        ms: Math.max(1000, Math.round(1000 * (Number(c.play_seconds) || (c.kind === 'video' && Number(c.duration) > 0 ? Number(c.duration) : group.slot_seconds || 10)))),
        start: c.start_date ? c.start_date + ' ' + hm(c.start_time, '00:00') : null,
        end: c.end_date ? c.end_date + ' ' + hm(c.end_time, '23:59') : null,
      })),
    })).filter((s) => s.creatives.length),
  };
}

// Israel date and time to the minute: "2026-12-24 08:30".
export function minIL(ms: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// Smooth weighted round robin: indexes into the list, each as many times as its weight.
export function weightedSeq(weights: number[]): number[] {
  const w = weights.map((x) => Math.max(1, Math.min(100, x || 1)));
  const total = w.reduce((a, b) => a + b, 0), cur = w.map(() => 0), seq: number[] = [];
  for (let k = 0; k < total; k++) {
    let best = 0;
    for (let i = 0; i < w.length; i++) { cur[i] += w[i]; if (cur[i] > cur[best]) best = i; }
    cur[best] -= total; seq.push(best);
  }
  return seq;
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

// The pages for what is on air at this Israel minute. No pages = nothing is on air.
export function buildPages(content: Content, at: string, max = MAX_PAGES): Built {
  const on = (c: Creative) => !(c.start && c.start > at) && !(c.end && c.end < at);
  // while exclusive creatives are on, in any slot, only they play
  const only = content.slots.some((s) => s.creatives.some((c) => c.exclusive && on(c)));
  const act = content.slots.map((s) => {
    const list = s.creatives.filter((c) => on(c) && (c.exclusive || !only));
    const seq = s.rotation === 'weighted' ? weightedSeq(list.map((c) => c.weight)) : list.map((_, i) => i);
    return { list, seq };
  }).filter((a) => a.list.length);
  if (!act.length) return { pages: [], loops: 0, slots: 0, seconds: 0, shortened: false };

  // back at the start after the least common multiple of the slots' rotations
  let loops = act.reduce((p, a) => (p / gcd(p, a.seq.length)) * a.seq.length, 1);
  const cap = Math.max(1, Math.floor(max / act.length));
  const shortened = loops > cap;
  if (shortened) {
    // the number of loops, near the limit, that leaves the fewest slots in the middle of a rotation
    const off = (n: number) => act.reduce((x, a) => x + (n % a.seq.length ? 1 : 0), 0);
    loops = cap;
    for (let n = cap; n > cap / 2; n--) if (off(n) < off(loops)) loops = n;
  }
  const pages: Page[] = [];
  for (let k = 0; k < loops; k++) {
    act.forEach((a, i) => {
      const c = a.list[a.seq[k % a.seq.length]];
      pages.push({ name: `loop${k + 1}-slot${i + 1}`, type: c.kind === 'video' ? 'VIDEO' : 'PICTURE', ms: c.ms, path: c.file_path });
    });
  }
  // creatives that a shortened rotation never reaches
  const seen = new Set(pages.map((p) => p.path));
  if (shortened && act.some((a) => a.list.some((c) => !seen.has(c.file_path)))) {
    throw new Error('יש ברשימה יותר מדי תכנים לתוכנית אחת ב-Vnnox (עד ' + max + ' הצגות). צריך לפצל אותה או להקטין משקלים');
  }
  return { pages, loops, slots: act.length, seconds: Math.round(pages.reduce((x, p) => x + p.ms, 0) / 1000), shortened };
}

// ---------- the changes ahead ----------
// A program also holds what comes next: the pages of each change that is already scheduled (an
// ad that starts, an ad that ends) are sent in advance, each with the time it is on, so the
// change happens on time also when the player has no connection. The player goes by its own
// clock, which may be set to another country, so every time is written in the player's clock.

// What plays from one change to the next. from: null = already on.
export type Segment = { from: number | null; h: string; pages: Page[]; bytes: number };
// What a screen got (vnnox_publications.plan). clock: the player clock its times were written in
export type Plan = { clock: string | null; segs: { from: number | null; h: string }[] };

const MIN = 60000;
// How far ahead changes are sent, and how much one program may hold.
export const AHEAD_MS = 30 * 24 * 60 * MIN;
const MAX_SEGMENTS = 40;
export const MAX_PROGRAM_PAGES = 300;
const MAX_AHEAD_BYTES = 300e6;

const wallMs = (minute: string) => Date.parse(minute.replace(' ', 'T') + ':00Z');
// Minutes that Israel is ahead of UTC at that moment.
export const israelOffset = (ms: number) => Math.round((wallMs(minIL(ms)) - Math.floor(ms / MIN) * MIN) / MIN);

// The moment of an Israel date and time.
export function fromIL(minute: string): number {
  const w = wallMs(minute), first = w - israelOffset(w) * MIN, second = w - israelOffset(first) * MIN;
  return minIL(second) === minute ? second : first;
}

// The moments after now, in order, when something in the playlist starts or ends.
export function changeTimes(content: Content, now: number): number[] {
  const all = content.slots.flatMap((s) => s.creatives.flatMap((c) => [
    ...(c.start ? [fromIL(c.start)] : []),
    ...(c.end ? [fromIL(c.end) + MIN] : []), // on air to the end of its last minute
  ]));
  return [...new Set(all)].filter((t) => t > now && t <= now + AHEAD_MS).sort((a, b) => a - b);
}

// What plays now and after each change ahead. make(at) gives the pages of an Israel minute.
// It throws when what plays now can't be built; a later change that can't be ends the list.
export function timeline(content: Content, now: number, make: (at: string) => Omit<Segment, 'from'>): Segment[] {
  const out: Segment[] = [{ from: null, ...make(minIL(now)) }];
  for (const t of changeTimes(content, now)) {
    if (out.length >= MAX_SEGMENTS) break;
    let next;
    try { next = make(minIL(t)); } catch { break; }
    if (next.h !== out[out.length - 1].h) out.push({ from: t, ...next });
  }
  return out;
}

// How many of them go into one program: as many as fit, and only the first when the player's
// clock is not known yet.
export function fits(list: Segment[], clock: string | null): number {
  if (!clock) return 1;
  let pages = list[0].pages.length, bytes = 0, n = 1;
  for (; n < list.length; n++) {
    pages += list[n].pages.length; bytes += list[n].bytes;
    if (pages > MAX_PROGRAM_PAGES || bytes > MAX_AHEAD_BYTES) break;
  }
  return n;
}

export const planOf = (list: Segment[], clock: string | null): Plan => ({ clock: list.length > 1 ? clock : null, segs: list.map(({ from, h }) => ({ from, h })) });

// Does a screen with this plan already play what it should, now and in the changes ahead?
export function covers(plan: Plan | null, list: Segment[], clock: string | null, now: number): boolean {
  if (!plan) return false;
  // the times were written for a clock that has changed since
  if (plan.segs.length > 1 && clock && plan.clock !== clock) return false;
  const past = plan.segs.filter((s) => s.from !== null && s.from <= now).length;
  const left = plan.segs.slice(past);
  return left.length >= fits(list, clock) && left.length <= list.length
    && left.every((s, i) => s.h === list[i].h && (i === 0 || s.from === list[i].from));
}

// A player's clock: 'IL' = Israel time, summer and winter; '+480' = always 480 minutes ahead of
// UTC. ahead: how far the player's clock was ahead of UTC (ms) when it was asked, at that moment.
// A few seconds pass until it answers, so small differences are not a change.
export function readClock(old: string | null, ahead: number, at: number): string {
  const il = israelOffset(at), was = old === null ? null : old === 'IL' ? il : Number(old);
  if (was !== null && Math.abs(ahead - was * MIN) <= 2 * MIN) return old!;
  const zone = Math.round(ahead / (15 * MIN)) * 15;
  const min = Math.abs(ahead - zone * MIN) <= 1.5 * MIN ? zone : Math.round(ahead / MIN);
  return min === il ? 'IL' : (min < 0 ? '' : '+') + min;
}

// A moment as the player's clock shows it: "2026-12-24 19:00:00".
export const playerWall = (ms: number, clock: string) =>
  new Date(ms + (clock === 'IL' ? israelOffset(ms) : Number(clock)) * MIN).toISOString().slice(0, 19).replace('T', ' ');

// When a page plays, as Vnnox takes it: dates, and hours within each of them. A stretch of a few
// days becomes its first day, the whole days, and its last day. It starts long ago and ends far
// ahead where there is no change, so that a player whose clock was reset still plays something.
export function schedules(from: number | null, to: number | null, clock: string) {
  const [d1, t1] = (from === null ? '2000-01-01 00:00:00' : playerWall(from, clock)).split(' ');
  const [d2, t2] = (to === null ? '2099-12-31 23:59:59' : playerWall(to - 1000, clock)).split(' ');
  const day = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 24 * 60 * MIN).toISOString().slice(0, 10);
  const row = (startDate: string, endDate: string, startTime: string, endTime: string) =>
    ({ startDate, endDate, plans: [{ weekDays: [0, 1, 2, 3, 4, 5, 6], startTime, endTime }] });
  if (d1 === d2) return [row(d1, d2, t1, t2)];
  const out = [], head = t1 !== '00:00:00', tail = t2 !== '23:59:59';
  if (head) out.push(row(d1, d1, t1, '23:59:59'));
  const a = head ? day(d1, 1) : d1, b = tail ? day(d2, -1) : d2;
  if (a <= b) out.push(row(a, b, '00:00:00', '23:59:59'));
  if (tail) out.push(row(d2, d2, '00:00:00', t2));
  return out;
}

// The pages of the whole program. With nothing ahead they have no times at all.
export type TimedPage = Page & { schedules?: ReturnType<typeof schedules> };
export function programPages(list: Segment[], clock: string | null): TimedPage[] {
  if (list.length === 1 || !clock) return list[0].pages;
  return list.flatMap((s, i) => {
    const on = schedules(s.from, list[i + 1]?.from ?? null, clock);
    return s.pages.map((p) => ({ ...p, name: `t${i + 1}-${p.name}`, schedules: on }));
  });
}

// ---------- joined files ----------
// A player freezes the last frame of a video for 0.4-1 second whenever the next page is another
// file. So videos that play one after the other, with the image that comes after them, go to the
// screens as one file (join.ts), and the only file changes left are while an image is shown,
// where nobody sees them. A playlist with no image at all keeps one freeze, at the end of its file.

export const JOINED = 'joined/';
// The storage takes files of up to 50 MB.
const MAX_JOINED = 45e6;
// A rotation makes other combinations in every loop, and each one is another file to store and to
// download. Up to this much for a playlist (or 3 times its own files, if that is more); beyond it
// fewer contents are joined in each file.
const MAX_ALL = 150e6;
const STILL_BYTES = 1e6;

// The name of a joined file says what is in it, so the same contents always give the same file.
// The number at the start changes when join.ts makes files differently.
export const joinedPath = (parts: Part[]) =>
  JOINED + createHash('sha256').update(JSON.stringify([1, parts.map((p) => (p.type === 'VIDEO' ? [p.path] : [p.path, p.ms]))])).digest('hex').slice(0, 40) + '.mp4';

// The pages with the videos joined. bytes = the size of each content's file; bad = joined files
// that could not be made, whose contents stay on pages of their own.
export function joinPages(pages: Page[], bytes: Map<string, number>, bad: Set<string> = new Set()): Page[] {
  if (pages.length < 2 || !pages.some((p) => p.type === 'VIDEO')) return pages;
  // the pages go around forever: start after an image, so that no video is last
  const cut = pages.findLastIndex((p) => p.type === 'PICTURE') + 1;
  const list = cut ? [...pages.slice(cut), ...pages.slice(0, cut)] : pages;
  // an unknown size is taken as 10 Mbps, the most our videos have
  const size = (p: Page) => (p.type === 'PICTURE' ? STILL_BYTES : bytes.get(p.path) || p.ms * 1250);

  const plan = (most: number) => {
    const out: Page[] = [], sizes = new Map<string, number>();
    let run: Page[] = [], sum = 0;
    const flush = () => {
      const parts = run.map(({ type, ms, path }) => ({ type, ms, path }));
      const path = run.length > 1 ? joinedPath(parts) : '';
      if (!path || bad.has(path)) out.push(...run);
      else { sizes.set(path, sum); out.push({ name: run[0].name, type: 'VIDEO', ms: parts.reduce((x, p) => x + p.ms, 0), path, parts }); }
      run = []; sum = 0;
    };
    for (const p of list) {
      if (run.length && (sum + size(p) > MAX_JOINED || run.length >= most)) flush();
      run.push(p); sum += size(p);
      if (p.type === 'PICTURE') flush();
    }
    flush();
    return { out, total: [...sizes.values()].reduce((a, b) => a + b, 0) };
  };
  const own = [...new Map(list.map((p) => [p.path, size(p)])).values()].reduce((a, b) => a + b, 0);
  for (const most of [Infinity, 6, 4, 3, 2]) {
    const { out, total } = plan(most);
    if (total <= Math.max(MAX_ALL, own * 3)) return out;
  }
  return pages;
}

// What the screens play when nothing is on air: Vnnox has no empty program, and the last ad must
// not stay on the screen.
export const BLACK = 'system/black.png';
export const BLACK_PAGE: Page = { name: 'black', type: 'PICTURE', ms: 60000, path: BLACK };

// The body of POST /v2/player/program/normal.
export function programBody(playerIds: string[], pages: TimedPage[], files: Map<string, { url: string; md5: string; size: number }>, noticeUrl: string) {
  return {
    playerIds, noticeUrl,
    pages: pages.map((p) => ({
      name: p.name, repeatCount: 1, ...(p.schedules ? { schedules: p.schedules } : {}),
      widgets: [{ name: p.name, type: p.type, zIndex: 1, duration: p.ms, ...files.get(p.path)!, layout: { x: '0%', y: '0%', width: '100%', height: '100%' } }],
    })),
  };
}

// A download report from Vnnox: {playerId, precess: "0.5", status, errmsg}. ("precess" is their
// spelling.) status 0 = fine, 1001 = download failed, 1002 = the file is over the player's spec.
// deno-lint-ignore no-explicit-any
export function readProgress(b: any): { playerId: string; progress: number; error: string | null } | null {
  if (!b || typeof b !== 'object' || !b.playerId) return null;
  const raw = Number(b.precess ?? b.process ?? b.progress);
  const progress = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
  const st = Number(b.status ?? 0);
  const error = !st ? null : st === 1001 ? 'הורדת הקבצים נכשלה' : st === 1002 ? 'קובץ כבד מדי לנגן הזה' : String(b.errmsg || 'שגיאה ' + st).slice(0, 200);
  return { playerId: String(b.playerId), progress, error };
}
