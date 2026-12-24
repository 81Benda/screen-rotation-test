// Turns a playlist into the pages of a native Vnnox program. No Deno or network here, so it is
// tested with Node (tools/vnnox-pages.test.mjs).
//
// Vnnox plays a program's pages one after the other, forever. Our rotation (every loop goes over
// the slots in order, and a slot with several creatives plays the next one each loop) is written
// out in full: one page for each showing, for as many loops as it takes until everything is back
// at its start. Same rules as buildCycle in player/player.js and planner in admin/admin.js.

export type Creative = {
  id: string; kind: 'image' | 'video'; file_path: string; ms: number; weight: number; exclusive: boolean;
  start: string | null; end: string | null; // "2026-12-24 08:30", Israel time
};
export type Content = { slots: { id: string; rotation: string; creatives: Creative[] }[] };
export type Page = { name: string; type: 'VIDEO' | 'PICTURE'; ms: number; path: string };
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
        id: c.id, kind: c.kind, file_path: c.file_path, weight: c.weight || 1, exclusive: !!c.exclusive,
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

// What the screens play when nothing is on air: Vnnox has no empty program, and the last ad must
// not stay on the screen.
export const BLACK = 'system/black.png';
export const BLACK_PAGE: Page = { name: 'black', type: 'PICTURE', ms: 60000, path: BLACK };

// The body of POST /v2/player/program/normal.
export function programBody(playerIds: string[], pages: Page[], files: Map<string, { url: string; md5: string; size: number }>, noticeUrl: string) {
  return {
    playerIds, noticeUrl,
    pages: pages.map((p) => ({
      name: p.name, repeatCount: 1,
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
