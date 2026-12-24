// The files the screens play, made in the browser: a video (ffmpeg.wasm) or image for each
// playlist size, so every graphic fits its screens at full quality. See VARIANT_QUALITY below.
import { FFmpeg } from './vendor/ffmpeg/index.js';
import { toBlobURL } from './vendor/ffmpeg-util/index.js';

const CORE_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
let ffmpegPromise = null;

function getFFmpeg(onStep) {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      onStep && onStep('טוען את כלי הכיווץ (פעם אחת, כ-30MB)...');
      const ff = new FFmpeg();
      await ff.load({
        coreURL: await toBlobURL(CORE_BASE + '/ffmpeg-core.js', 'text/javascript'),
        wasmURL: await toBlobURL(CORE_BASE + '/ffmpeg-core.wasm', 'application/wasm'),
      });
      return ff;
    })();
    ffmpegPromise.catch(() => { ffmpegPromise = null; });
  }
  return ffmpegPromise;
}

// Bits per second of a video file.
export const bitrate = (sizeBytes, durationSec) => (durationSec > 0 ? (sizeBytes * 8) / durationSec : 0);

// The screens play the files with the players' own (Vnnox) hardware decoder. By their data sheets
// H.264 goes up to 4096x2304: LCB2K 60 fps and 80 Mbps, Taurus T10 Plus 30 fps and 60 Mbps. So a
// video keeps its playlist's full size and up to 30 frames per second, and the limits on bits are
// there for storage and download (each screen downloads each file), not for the players.
// Until 24.12.2026 (quality 1) videos were made for our web player, which is much slower
// (1440x810, 25 fps, about 1.75 Mbps, Baseline without the deblocking filter): soft and blocky
// up close. That player drops frames with these files (1080p: about 30% on an LCB2K).
export const VARIANT_QUALITY = 2; // media_variants.quality of the files made here
const MAX_FPS = 30;
const MAX_PIXELS = 1920 * 1200;
// Most bits per second in a file: 10 Mbps for 1080p, less for smaller pictures, at least 4.
const maxKbps = (w, h) => Math.round(Math.max(4000, Math.min(11000, (w * h * 10000) / (1920 * 1080))));

// Frames per second of the file made from a video: every frame up to 30, else every second (or
// third...) one, so the time between frames stays even: 60 -> 30, 50 -> 25.
export const targetFps = (fps) => fps / Math.max(1, Math.ceil(fps / (MAX_FPS + 1)));

// The size of the video file made for a playlist: the playlist's shape, as big as the playlist,
// but at most MAX_PIXELS and never more pixels than the original has. Even numbers (H.264).
export function videoTarget(info, size) {
  const W = size.width, H = size.height, ar = W / H;
  const src = (info.width || 0) * (info.height || 0) || W * H;
  const area = Math.min(W * H, MAX_PIXELS, src);
  let w = Math.sqrt(area * ar), h = w / ar;
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  w = Math.min(even(w), W - (W % 2) || 2); h = Math.min(even(h), H - (H % 2) || 2);
  return { width: w, height: h };
}

// Must the video be encoded again for this target, or is copying its picture (without the
// sound) enough? A copy loses nothing. info: {width, height, duration, size, fps, format}.
export function needsEncode(info, target) {
  const f = info.format;
  // H.264 Baseline, Main or High. Others (10 bit, 4:2:2) don't play in the players' hardware.
  if (!f || !/^avc[13]$/.test(f.codec) || ![66, 77, 100].includes(f.profile)) return true;
  if (!info.fps || info.fps > MAX_FPS + 1) return true;
  if (Math.abs((info.width || 0) - target.width) > 2 || Math.abs((info.height || 0) - target.height) > 2) return true;
  // stored lying on its side, with a "rotate" mark that a player may ignore
  if (Math.abs(f.width - info.width) > 2 || Math.abs(f.height - info.height) > 2) return true;
  return !(info.duration > 0) || bitrate(info.size, info.duration) > maxKbps(target.width, target.height) * 1000;
}

// The picture format of an MP4 video, read from the file's index: {codec ("avc1" = H.264),
// profile (H.264 only, else 0), width, height (as stored, before any rotation)}. null if unknown.
export async function videoFormat(file) {
  try {
    const moov = await topBox(file, 'moov');
    if (!moov) return null;
    const dv = new DataView(moov);
    for (const trak of kids(dv, 8, dv.byteLength, 'trak')) {
      const mdia = kids(dv, trak.start, trak.end, 'mdia')[0];
      const hdlr = mdia && kids(dv, mdia.start, mdia.end, 'hdlr')[0];
      if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'vide') continue;
      const minf = kids(dv, mdia.start, mdia.end, 'minf')[0];
      const stbl = minf && kids(dv, minf.start, minf.end, 'stbl')[0];
      const stsd = stbl && kids(dv, stbl.start, stbl.end, 'stsd')[0];
      if (!stsd) continue;
      const entry = stsd.start + 8, body = entry + 8; // the first sample entry, after its size and type
      const avcC = kids(dv, body + 78, Math.min(stsd.end, entry + dv.getUint32(entry)), 'avcC')[0];
      return { codec: fourcc(dv, entry + 4), profile: avcC ? dv.getUint8(avcC.start + 1) : 0,
        width: dv.getUint16(body + 24), height: dv.getUint16(body + 26) };
    }
  } catch (e) { /* not an MP4 we can read */ }
  return null;
}

// An image file for a playlist: drawn at exactly its size, the way the playlist shows a graphic
// of another size (fill = stretched, contain = margins, cover = cropped). Returns null when the
// image already has that size (the original is used as is).
export async function makeImage(file, info, target) {
  if (info.width === target.width && info.height === target.height) return null;
  const bmp = await new Promise((resolve, reject) => {
    const u = URL.createObjectURL(file), im = new Image();
    im.onload = () => { URL.revokeObjectURL(u); resolve(im); };
    im.onerror = () => { URL.revokeObjectURL(u); reject(new Error('קובץ תמונה לא תקין')); };
    im.src = u;
  });
  const c = document.createElement('canvas');
  c.width = target.width; c.height = target.height;
  const g = c.getContext('2d');
  const png = /png$/i.test(file.type) || /\.png$/i.test(file.name);
  if (!png || target.fit === 'contain') { g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); }
  g.imageSmoothingQuality = 'high';
  const iw = bmp.naturalWidth, ih = bmp.naturalHeight;
  if (target.fit === 'fill') g.drawImage(bmp, 0, 0, c.width, c.height);
  else {
    const k = target.fit === 'cover' ? Math.max(c.width / iw, c.height / ih) : Math.min(c.width / iw, c.height / ih);
    const w = iw * k, h = ih * k;
    g.drawImage(bmp, (c.width - w) / 2, (c.height - h) / 2, w, h);
  }
  const type = png ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((resolve) => c.toBlob(resolve, type, 0.95));
  if (!blob) throw new Error('יצירת התמונה נכשלה');
  return new File([blob], file.name.replace(/\.[^.]+$/, '') + (png ? '.png' : '.jpg'), { type });
}

// Frames per second of an MP4/MOV video, read from the file's index (no decoding, no ffmpeg).
// Returns 0 when it can't tell.
export async function videoFps(file) {
  try {
    const moov = await topBox(file, 'moov');
    if (!moov) return 0;
    const dv = new DataView(moov);
    for (const trak of kids(dv, 8, dv.byteLength, 'trak')) {
      const mdia = kids(dv, trak.start, trak.end, 'mdia')[0];
      if (!mdia) continue;
      const hdlr = kids(dv, mdia.start, mdia.end, 'hdlr')[0];
      if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'vide') continue;
      const mdhd = kids(dv, mdia.start, mdia.end, 'mdhd')[0];
      const minf = kids(dv, mdia.start, mdia.end, 'minf')[0];
      const stbl = minf && kids(dv, minf.start, minf.end, 'stbl')[0];
      const stts = stbl && kids(dv, stbl.start, stbl.end, 'stts')[0];
      if (!mdhd || !stts) continue;
      const timescale = dv.getUint8(mdhd.start) === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
      const n = dv.getUint32(stts.start + 4);
      let frames = 0, ticks = 0;
      for (let i = 0, p = stts.start + 8; i < n && p + 8 <= stts.end; i++, p += 8) {
        const count = dv.getUint32(p), delta = dv.getUint32(p + 4);
        frames += count; ticks += count * delta;
      }
      if (timescale && ticks) return Math.round((frames * timescale / ticks) * 100) / 100;
    }
  } catch (e) { /* not an MP4 we can read */ }
  return 0;
}

const fourcc = (dv, p) => String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));

// The child boxes of a box (content from start to end) with the given type: [{start, end}] of their content.
function kids(dv, start, end, type) {
  const out = [];
  for (let p = start; p + 8 <= end;) {
    let size = dv.getUint32(p), hdr = 8;
    if (size === 1) { size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr) break;
    if (fourcc(dv, p + 4) === type) out.push({ start: p + hdr, end: Math.min(end, p + size) });
    p += size;
  }
  return out;
}

// Reads one top-level box of the file (the whole box, header included), or null.
async function topBox(file, type) {
  for (let p = 0; p + 8 <= file.size;) {
    const head = new DataView(await file.slice(p, p + 16).arrayBuffer());
    let size = head.getUint32(0);
    if (size === 1) size = head.getUint32(8) * 4294967296 + head.getUint32(12);
    else if (size === 0) size = file.size - p;
    if (size < 8) return null;
    if (fourcc(head, 4) === type) return size > 64e6 ? null : file.slice(p, p + size).arrayBuffer();
    p += size;
  }
  return null;
}

// There is one ffmpeg for the whole page, so jobs run one at a time: two at once wrote over each
// other's files and both videos came out as the same clip.
let queue = Promise.resolve();
let jobNo = 0, busy = 0;
// The video file for a playlist: MP4, no sound, H.264. target: {width, height, fit} of the
// playlist. Encoded again (videoTarget size, up to 30 fps) when needsEncode says so;
// otherwise only the sound is taken out (quick, the picture is copied as is).
export function makeVideo(file, info, target, onStep) {
  if (busy++ && onStep) onStep('ממתין שהסרטון הקודם יסתיים...');
  const run = queue.then(() => makeOne(file, info, target, onStep));
  queue = run.catch(() => {});
  run.then(() => busy--, () => busy--);
  return run;
}

async function makeOne(file, info, target, onStep) {
  const ff = await getFFmpeg(onStep);
  const job = ++jobNo;
  const { width: w, height: h } = videoTarget(info, target);
  const encode = needsEncode(info, { width: w, height: h });
  const kbps = maxKbps(w, h);
  const onProgress = ({ progress }) => {
    if (encode && progress >= 0 && progress <= 1) onStep && onStep('מכין סרטון ' + Math.round(progress * 100) + '% (זה לוקח בערך פי 3-10 מאורך הסרטון)');
  };
  ff.on('progress', onProgress);
  const outName = 'out' + job + '.mp4';
  const inName = 'in' + job + '.' + ((file.name.split('.').pop() || 'mp4').toLowerCase());
  // fill = stretched to the playlist's shape, contain = black margins, cover = cropped
  const fit = {
    fill: `scale=${w}:${h}:flags=lanczos`,
    contain: `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
    cover: `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}`,
  }[target.fit] || `scale=${w}:${h}:flags=lanczos`;
  try {
    await ff.writeFile(inName, new Uint8Array(await file.arrayBuffer()));
    onStep && onStep(encode ? 'מכין סרטון...' : 'מסיר את הסאונד...');
    const code = await ff.exec(encode ? [
      '-i', inName,
      '-vf', fit + ',setsar=1,format=yuv420p',
      ...(info.fps ? ['-r', String(targetFps(info.fps))] : ['-fpsmax', String(MAX_FPS)]),
      // constant quality (18 = no visible loss), and the bits it takes up to the limit
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-crf', '18',
      '-maxrate', kbps + 'k', '-bufsize', kbps * 2 + 'k',
      '-g', '50', '-an', '-movflags', '+faststart',
      outName,
    ] : ['-i', inName, '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', outName]);
    if (code !== 0) throw new Error((encode ? 'הכיווץ נכשל' : 'הסרת הסאונד נכשלה') + ' (קוד ' + code + ')');
    const data = await ff.readFile(outName);
    const name = file.name.replace(/\.[^.]+$/, '') + '.mp4';
    return new File([data], name, { type: 'video/mp4' });
  } finally {
    ff.off('progress', onProgress);
    try { await ff.deleteFile(inName); } catch (e) {}
    try { await ff.deleteFile(outName); } catch (e) {}
  }
}
