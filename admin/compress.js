// The files the screens play, made in the browser: a video (ffmpeg.wasm) or image for each
// playlist size, so every graphic fits its screens and every video plays smoothly on the slow
// screen players. See MAX_PIXELS below for the numbers.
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

// What the screen players can play smoothly. Measured on the LCB2K (Android ARM, Mali-450 MP GPU,
// Chrome 73, 1920x1080 LCD panel), 17.12.2026: the screen draws about 40 million video pixels per
// second. Frames decoded per second / frames dropped, H.264 Baseline 25fps:
//   1920x1080: 18-20 / 28-35%   1600x900: 24.0-24.4 / 9-12%   1440x810: 24.6 / 5-7%   1280x720: 24.6-24.8 / 4-7%
// The limit is pixels per second, not width or height, so a video may have at most 1,166,400
// pixels per frame (as 1440x810), in its playlist's shape: 1920x1080 gets 1440x810, a 2560x640
// strip 2160x540, a 480x2048 column its full size. The screen stretches it to full size.
// Also: H.264 Baseline (no B-frames, no CABAC), at most 25 frames per second, about 0.06 bits
// per pixel per frame (about 1.75 Mbps for 1440x810), and no sound (the screens have none).
// For full 1080p quality, use the screen's own (VNNOX) video playback instead of this player.
const MAX_FPS = 25;
export const MAX_PIXELS = 1440 * 810;
const kbpsFor = (w, h) => Math.round(Math.max(400, Math.min(3500, (w * h * MAX_FPS * 0.06) / 1000)));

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
// sound) enough? info: {width, height, duration, size, fps, codec}.
// A video with more than 30 frames per second (e.g. 60fps) is always encoded, even when it is
// light: the LCB2K decodes about 20 frames per second of 1080p60, drops the rest and the picture
// looks frozen (KIWI 1920x1080 60fps at 2.8 Mbps, 17.12.2026).
export function needsEncode(info, target) {
  if (info.fps > 31) return true;
  if (info.codec && !/^avc[13]$/.test(info.codec)) return true;
  if (Math.abs((info.width || 0) - target.width) > 2 || Math.abs((info.height || 0) - target.height) > 2) return true;
  return bitrate(info.size, info.duration) > kbpsFor(target.width, target.height) * 1000 * 1.35;
}

// The picture format of an MP4 video ("avc1" = H.264), read from the file's index. '' if unknown.
export async function videoCodec(file) {
  try {
    const moov = await topBox(file, 'moov');
    if (!moov) return '';
    const dv = new DataView(moov);
    for (const trak of kids(dv, 8, dv.byteLength, 'trak')) {
      const mdia = kids(dv, trak.start, trak.end, 'mdia')[0];
      const hdlr = mdia && kids(dv, mdia.start, mdia.end, 'hdlr')[0];
      if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'vide') continue;
      const minf = kids(dv, mdia.start, mdia.end, 'minf')[0];
      const stbl = minf && kids(dv, minf.start, minf.end, 'stbl')[0];
      const stsd = stbl && kids(dv, stbl.start, stbl.end, 'stsd')[0];
      if (stsd && stsd.start + 16 <= stsd.end) return fourcc(dv, stsd.start + 12);
    }
  } catch (e) { /* not an MP4 we can read */ }
  return '';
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
  const blob = await new Promise((resolve) => c.toBlob(resolve, type, 0.9));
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
// playlist. Encoded again (videoTarget size, 25 fps, Baseline) when needsEncode says so;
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
  const kbps = kbpsFor(w, h);
  const onProgress = ({ progress }) => {
    if (encode && progress >= 0 && progress <= 1) onStep && onStep('מכווץ סרטון ' + Math.round(progress * 100) + '% (זה לוקח בערך פי 3-10 מאורך הסרטון)');
  };
  ff.on('progress', onProgress);
  const outName = 'out' + job + '.mp4';
  const inName = 'in' + job + '.' + ((file.name.split('.').pop() || 'mp4').toLowerCase());
  // fill = stretched to the playlist's shape, contain = black margins, cover = cropped
  const fit = {
    fill: `scale=${w}:${h}:flags=bicubic`,
    contain: `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
    cover: `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=bicubic,crop=${w}:${h}`,
  }[target.fit] || `scale=${w}:${h}:flags=bicubic`;
  try {
    await ff.writeFile(inName, new Uint8Array(await file.arrayBuffer()));
    onStep && onStep(encode ? 'מכווץ סרטון...' : 'מסיר את הסאונד...');
    const code = await ff.exec(encode ? [
      '-i', inName,
      '-vf', fit + ',setsar=1,format=yuv420p',
      '-fpsmax', String(MAX_FPS),
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-profile:v', 'baseline', '-level', w * h > 1280 * 720 ? '4.0' : '3.1',
      '-b:v', kbps + 'k', '-maxrate', Math.round(kbps * 1.3) + 'k', '-bufsize', kbps * 2 + 'k',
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
