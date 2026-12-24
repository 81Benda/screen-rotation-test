// Joins contents that play one after the other into one MP4 file. The players freeze the last
// frame of a video for 0.4-1 second whenever the next thing is another file, but not between
// pictures of the same file (measured on an LCB2K, 24.12.2026).
//
// The videos are not encoded again: their H.264 frames are copied as they are, each with its own
// decoder settings (SPS and PPS) before its key frames. A still image becomes one encoded frame,
// followed by frames that say "nothing changed", for as long as the image is shown.
// No Deno or network here, so it is tested with Node (tools/vnnox-join.test.mjs).

// A problem in the files themselves: trying again won't help.
export class JoinError extends Error {}

type Sample = { data: Uint8Array[]; size: number; dur: number; pts: number; sync: boolean }; // dur and pts in 1/90000 s
export type Track = { width: number; height: number; avcC: Uint8Array; samples: Sample[]; start: number };
export type StillEncoder = (i420: Uint8Array, width: number, height: number) => Promise<Uint8Array>; // -> an MP4 whose first frame is the image

const SCALE = 90000;
export const STILL_FPS = 30;

// ---------- reading ----------

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const name4 = (b: Uint8Array, p: number) => String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);

function* boxes(b: Uint8Array, start = 0, end = b.length) {
  const dv = view(b);
  for (let p = start; p + 8 <= end;) {
    let size = dv.getUint32(p), head = 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); head = 16; } else if (size === 0) size = end - p;
    if (size < head || p + size > end) throw new JoinError('קובץ וידאו לא תקין');
    yield { type: name4(b, p + 4), start: p + head, end: p + size };
    p += size;
  }
}
function box(b: Uint8Array, path: string, from = { start: 0, end: b.length }) {
  let at = from;
  for (const t of path.split('/')) {
    const next = [...boxes(b, at.start, at.end)].find((x) => x.type === t);
    if (!next) return null;
    at = next;
  }
  return at;
}

// The decoder settings inside an avcC box.
export function readAvcC(c: Uint8Array) {
  const sets: Uint8Array[] = [];
  let p = 6, sps = 0;
  const take = (n: number) => {
    for (; n > 0; n--) { const len = (c[p] << 8) | c[p + 1]; sets.push(c.subarray(p + 2, p + 2 + len)); p += 2 + len; }
  };
  sps = c[5] & 31; take(sps);
  const pps = c[p++]; take(pps);
  if (!sps || !pps) throw new JoinError('חסרות הגדרות פענוח בסרטון');
  return { lengthSize: (c[4] & 3) + 1, sps: sets.slice(0, sps), pps: sets.slice(sps, sps + pps) };
}

const withLength = (nal: Uint8Array) => {
  const out = new Uint8Array(4 + nal.length);
  view(out).setUint32(0, nal.length); out.set(nal, 4);
  return out;
};

// The video track of an MP4 file, ready to be joined.
export function readMp4(b: Uint8Array): Track {
  const moov = box(b, 'moov');
  if (!moov) throw new JoinError('הסרטון לא בפורמט MP4');
  const dv = view(b);
  const trak = [...boxes(b, moov.start, moov.end)].filter((x) => x.type === 'trak')
    .find((t) => { const h = box(b, 'mdia/hdlr', t); return h && name4(b, h.start + 8) === 'vide'; });
  const mdhd = trak && box(b, 'mdia/mdhd', trak), stbl = trak && box(b, 'mdia/minf/stbl', trak);
  if (!mdhd || !stbl) throw new JoinError('אין תמונה בסרטון');
  const table = (t: string) => { const x = box(b, t, stbl); return x ? { p: x.start + 8, n: dv.getUint32(x.start + 4), at: x.start } : null; };
  const stsd = table('stsd'), stts = table('stts'), stsc = table('stsc'), stsz = box(b, 'stsz', stbl), stco = table('stco') ?? table('co64');
  if (!stsd || !stts || !stsc || !stsz || !stco || stsd.n !== 1 || !/^avc[13]$/.test(name4(b, stsd.p + 4))) throw new JoinError('הסרטון לא בקידוד H.264');
  const entry = stsd.p, width = dv.getUint16(entry + 32), height = dv.getUint16(entry + 34);
  const c = box(b, 'avcC', { start: entry + 86, end: entry + dv.getUint32(entry) });
  if (!c) throw new JoinError('חסרות הגדרות פענוח בסרטון');
  const avcC = b.slice(c.start, c.end), set = readAvcC(avcC);
  if (set.lengthSize !== 4) throw new JoinError('מבנה סרטון שלא נתמך בחיבור');

  const scale = dv.getUint32(mdhd.start + (b[mdhd.start] === 1 ? 20 : 12));
  const fixed = dv.getUint32(stsz.start + 4), count = dv.getUint32(stsz.start + 8);
  const long = !!box(b, 'co64', stbl);
  const offs: number[] = [], sizes: number[] = [];
  for (let i = 0, k = 0; k < stco.n; k++) {
    while (i + 1 < stsc.n && dv.getUint32(stsc.p + 12 * (i + 1)) <= k + 1) i++;
    let o = long ? Number(dv.getBigUint64(stco.p + 8 * k)) : dv.getUint32(stco.p + 4 * k);
    for (let j = dv.getUint32(stsc.p + 12 * i + 4); j > 0 && sizes.length < count; j--) {
      const s = fixed || dv.getUint32(stsz.start + 12 + 4 * sizes.length);
      offs.push(o); sizes.push(s); o += s;
    }
  }
  const dts: number[] = [];
  let t = 0;
  for (let i = 0; i < stts.n; i++) for (let j = dv.getUint32(stts.p + 8 * i); j > 0; j--) { dts.push(t); t += dv.getUint32(stts.p + 8 * i + 4); }
  const ctts = table('ctts'), shift: number[] = [];
  if (ctts) for (let i = 0; i < ctts.n; i++) for (let j = dv.getUint32(ctts.p + 8 * i); j > 0; j--) shift.push(dv.getInt32(ctts.p + 8 * i + 4));
  const stss = table('stss'), keys = new Set<number>();
  if (stss) for (let i = 0; i < stss.n; i++) keys.add(dv.getUint32(stss.p + 4 * i) - 1);
  if (!count || sizes.length !== count || dts.length !== count || !scale) throw new JoinError('קובץ וידאו לא תקין');

  const tick = (x: number) => Math.round((x * SCALE) / scale);
  const extra = [...set.sps, ...set.pps].map(withLength);
  const samples = sizes.map((size, i): Sample => {
    if (offs[i] + size > b.length) throw new JoinError('קובץ וידאו חתוך');
    const s = b.subarray(offs[i], offs[i] + size), sync = !stss || keys.has(i);
    const data = [s];
    if (sync) {
      // the settings go before the picture, but after an access unit delimiter if there is one
      const aud = size > 5 && (s[4] & 31) === 9 ? 4 + dv.getUint32(offs[i]) : 0;
      data.splice(0, 1, ...(aud ? [s.subarray(0, aud)] : []), ...extra, s.subarray(aud));
    }
    return { data, size: data.reduce((n, d) => n + d.length, 0), dur: tick(dts[i + 1] ?? t) - tick(dts[i]), pts: tick(dts[i] + (shift[i] ?? 0)), sync };
  });
  if (!samples[0].sync) throw new JoinError('הסרטון לא מתחיל בתמונה מלאה');
  return { width, height, avcC, samples, start: samples.reduce((m, s) => Math.min(m, s.pts), Infinity) };
}

// ---------- still images ----------

const unescape = (nal: Uint8Array) => {
  const out: number[] = [];
  nal.forEach((x, i) => { if (!(x === 3 && i > 1 && !nal[i - 1] && !nal[i - 2])) out.push(x); });
  return out;
};
const escape = (raw: number[]) => {
  const out: number[] = [];
  let zeros = 0;
  for (const x of raw) { if (zeros >= 2 && x <= 3) { out.push(3); zeros = 0; } out.push(x); zeros = x ? 0 : zeros + 1; }
  return Uint8Array.from(out);
};
class Bits {
  bits: number[] = [];
  p = 0;
  constructor(bytes: number[] = []) { for (const x of bytes) for (let i = 7; i >= 0; i--) this.bits.push((x >> i) & 1); }
  u(n: number) { let v = 0; while (n--) v = v * 2 + this.bits[this.p++]; return v; }
  ue() { let z = 0; while (!this.u(1)) if (++z > 31) throw new JoinError('הגדרות פענוח לא תקינות'); return 2 ** z - 1 + this.u(z); }
  put(v: number, n: number) { for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) % 2); return this; }
  putUe(v: number) { const n = Math.floor(Math.log2(v + 1)); return this.put(0, n).put(v + 1, n + 1); }
  bytes() {
    const b = [...this.bits, 1], out: number[] = [];
    while (b.length % 8) b.push(0);
    for (let i = 0; i < b.length; i += 8) out.push(b.slice(i, i + 8).reduce((v, x) => v * 2 + x, 0));
    return out;
  }
}

// RGBA to the colors of HD video (BT.709, 16-235), two by two pixels sharing their color.
export function toI420(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array((w * h * 3) / 2), cw = w / 2;
  let u = w * h, v = u + cw * (h / 2);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) out[i] = 16.5 + 0.18259 * rgba[p] + 0.61423 * rgba[p + 1] + 0.06201 * rgba[p + 2];
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const a = (y * w + x) * 4, c = a + w * 4;
      const r = (rgba[a] + rgba[a + 4] + rgba[c] + rgba[c + 4]) / 4;
      const g = (rgba[a + 1] + rgba[a + 5] + rgba[c + 1] + rgba[c + 5]) / 4;
      const b = (rgba[a + 2] + rgba[a + 6] + rgba[c + 2] + rgba[c + 6]) / 4;
      out[u++] = 128.5 - 0.10064 * r - 0.33857 * g + 0.43922 * b;
      out[v++] = 128.5 + 0.43922 * r - 0.39894 * g - 0.04027 * b;
    }
  }
  return out;
}

// A still image as a video of the given length.
export async function stillTrack(rgba: Uint8Array, w: number, h: number, ms: number, encode: StillEncoder): Promise<Track> {
  if (w % 2 || h % 2) throw new JoinError('גודל תמונה אי זוגי');
  const one = readMp4(await encode(toI420(rgba, w, h), w, h));
  const set = readAvcC(one.avcC);

  // what the "nothing changed" frames need to know from the settings of the encoder
  const s = new Bits(unescape(set.sps[0].subarray(1)));
  const profile = s.u(8); s.u(16); s.ue();
  if (![66, 77].includes(profile)) throw new JoinError('קידוד תמונה לא צפוי');
  const numBits = s.ue() + 4, order = s.ue();
  if (order !== 2) throw new JoinError('קידוד תמונה לא צפוי'); // 2 = frames are shown in the order they are stored
  s.ue(); s.u(1);
  const mbs = (s.ue() + 1) * (s.ue() + 1);
  const frames = s.u(1); s.u(1);
  if (s.u(1)) { s.ue(); s.ue(); s.ue(); s.ue(); }
  const p = new Bits(unescape(set.pps[0].subarray(1)));
  const ppsId = p.ue(); p.ue();
  const cabac = p.u(1); p.u(1);
  if (!frames || cabac || p.ue()) throw new JoinError('קידוד תמונה לא צפוי');
  p.ue(); p.ue(); p.u(3); p.ue(); p.ue(); p.ue(); // reference counts, weights, quantizers, chroma offset
  const deblock = p.u(1);

  // the same settings, and the colors named, so that every player shows the image's own colors
  const named = new Bits(); named.bits = s.bits.slice(0, s.p);
  named.put(1, 1).put(0, 2).put(1, 1).put(5, 3).put(0, 1).put(1, 1).put(1, 8).put(1, 8).put(1, 8).put(0, 5)
    .put(1, 1).put(1, 1).putUe(0).putUe(0).putUe(10).putUe(10).putUe(0).putUe(1);
  const sps = Uint8Array.from([set.sps[0][0], ...escape(named.bytes())]);
  const settings = [sps, set.pps[0]].map(withLength);
  const first = one.samples[0].data.at(-1)!; // the picture itself, without the settings
  const n = Math.max(2, Math.round((ms * STILL_FPS) / 1000)), dur = SCALE / STILL_FPS;
  const samples: Sample[] = [{ data: [...settings, first], size: 0, dur, pts: 0, sync: true }];
  for (let i = 1; i < n; i++) {
    const f = new Bits().putUe(0).putUe(5).putUe(ppsId).put(i % 2 ** numBits, numBits).put(0, 1).put(0, 1).put(0, 1).putUe(0);
    if (deblock) f.putUe(1);
    f.putUe(mbs);
    samples.push({ data: [withLength(Uint8Array.from([0x41, ...escape(f.bytes())]))], size: 0, dur, pts: i * dur, sync: false });
  }
  for (const x of samples) x.size = x.data.reduce((k, d) => k + d.length, 0);
  const avcC = Uint8Array.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255, ...sps, 1, set.pps[0].length >> 8, set.pps[0].length & 255, ...set.pps[0]]);
  return { width: w, height: h, avcC, samples, start: 0 };
}

// ---------- writing ----------

const u32 = (...v: number[]) => { const b = new Uint8Array(v.length * 4), dv = view(b); v.forEach((x, i) => dv.setUint32(4 * i, x)); return b; };
const u16 = (...v: number[]) => Uint8Array.from(v.flatMap((x) => [x >> 8, x & 255]));
const text = (s: string) => new TextEncoder().encode(s);
function mk(type: string, ...parts: Uint8Array[]) {
  const out = new Uint8Array(8 + parts.reduce((n, p) => n + p.length, 0));
  view(out).setUint32(0, out.length); out.set(text(type), 4);
  let p = 8;
  for (const x of parts) { out.set(x, p); p += x.length; }
  return out;
}
const runs = (list: number[]) => {
  const out: number[] = [];
  for (const x of list) if (out.length && out[out.length - 1] === x) out[out.length - 2]++; else out.push(1, x);
  return u32(out.length / 2, ...out);
};
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// One MP4 file (as pieces, in order) with the tracks one after the other.
export function joinTracks(tracks: Track[]): { chunks: Uint8Array[]; size: number; ms: number } {
  const { width, height } = tracks[0];
  if (tracks.some((t) => t.width !== width || t.height !== height)) throw new JoinError('התכנים לא באותו גודל');
  const samples = tracks.flatMap((t) => t.samples);
  // Frames are stored in decoding order, which may be ahead of the order they are shown. All the
  // tracks get the biggest delay among them, so that no gap opens between one and the next.
  const delay = Math.max(...tracks.map((t) => t.start));
  const shift: number[] = [];
  for (const t of tracks) { let dts = 0; for (const s of t.samples) { shift.push(delay - t.start + s.pts - dts); dts += s.dur; } }
  if (shift.some((x) => x < 0)) throw new JoinError('סדר התמונות בסרטון לא נתמך בחיבור');
  const total = samples.reduce((n, s) => n + s.dur, 0), ms = Math.round((total * 1000) / SCALE);
  const bytes = samples.reduce((n, s) => n + s.size, 0);
  const keys = samples.flatMap((s, i) => (s.sync ? [i + 1] : []));

  const ftyp = mk('ftyp', text('isom'), u32(512), text('isomiso2avc1mp41'));
  const avc1 = mk('avc1', new Uint8Array(6), u16(1), new Uint8Array(16), u16(width, height), u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(24, 0xffff), mk('avcC', tracks[0].avcC));
  const moov = (offset: number) => mk('moov',
    mk('mvhd', u32(0, 0, 0, 1000, ms, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, new Uint8Array(24), u32(2)),
    mk('trak',
      mk('tkhd', u32(3, 0, 0, 1, 0, ms, 0, 0, 0, 0), MATRIX, u32(width * 65536, height * 65536)),
      mk('edts', mk('elst', u32(0, 1, ms, delay, 0x10000))),
      mk('mdia',
        mk('mdhd', u32(0, 0, 0, SCALE, total), u16(0x55c4, 0)),
        mk('hdlr', u32(0, 0), text('vide'), new Uint8Array(12), text('VideoHandler\0')),
        mk('minf', mk('vmhd', u32(1, 0, 0)), mk('dinf', mk('dref', u32(0, 1), mk('url ', u32(1)))),
          mk('stbl', mk('stsd', u32(0, 1), avc1), mk('stts', u32(0), runs(samples.map((s) => s.dur))),
            mk('ctts', u32(0), runs(shift)), mk('stss', u32(0, keys.length, ...keys)), mk('stsc', u32(0, 1, 1, 1, 1)),
            mk('stsz', u32(0, 0, samples.length, ...samples.map((s) => s.size))),
            mk('stco', u32(0, samples.length, ...offsets(offset))))))));
  const offsets = (at: number) => samples.map((s) => { const x = at; at += s.size; return x; });
  const head = ftyp.length + moov(0).length + 8;
  const mdat = new Uint8Array(8); view(mdat).setUint32(0, bytes + 8); mdat.set(text('mdat'), 4);
  return { chunks: [ftyp, moov(head), mdat, ...samples.flatMap((s) => s.data)], size: head + bytes, ms };
}
