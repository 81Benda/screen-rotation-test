// Video re-encoding in the browser (ffmpeg.wasm), so every video plays smoothly on the slow
// screen players. See kbpsFor below for the numbers.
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
// So videos are re-encoded to fit in 1440x810 (810x1440 for portrait), the largest size that plays
// smoothly; the screen stretches them to full size. Also: H.264 Baseline (no B-frames, no CABAC),
// at most 25 frames per second, about 0.06 bits per pixel per frame (about 1.75 Mbps for 1440x810).
// For full 1080p quality, use the screen's own (VNNOX) video playback instead of this player.
const MAX_FPS = 25;
const kbpsFor = (w, h) => Math.round(Math.max(400, Math.min(3500, (w * h * MAX_FPS * 0.06) / 1000)));

// The largest picture the screens play smoothly (see above). Portrait videos use it turned on its side.
export const MAX_LONG = 1440, MAX_SHORT = 810;

// The size a video is encoded to: the video's own size, scaled down (aspect ratio kept) to fit in
// 1440x810, or 810x1440 for a portrait video; never scaled up. Rounded to even numbers (H.264 needs it).
export function videoSize(info) {
  const w0 = Math.max(2, Math.round(info.width || 960)), h0 = Math.max(2, Math.round(info.height || 540));
  const [bw, bh] = w0 >= h0 ? [MAX_LONG, MAX_SHORT] : [MAX_SHORT, MAX_LONG];
  const k = Math.min(1, bw / w0, bh / h0);
  const even = (n) => Math.max(2, Math.round(n * k / 2) * 2);
  return { width: k < 1 ? even(w0) : w0 - (w0 % 2), height: k < 1 ? even(h0) : h0 - (h0 % 2) };
}

// Is the picture bigger than the screens play smoothly?
export const tooLarge = (info) => (info.width || 0) * (info.height || 0) > MAX_LONG * MAX_SHORT * 1.05;

// Should this video be re-encoded before it goes to the screens?
// info: {width, height, duration, size}. A video bigger than 1440x810, or a heavy file (high
// bitrate for its size), is re-encoded; videos this page already encoded pass.
// A video with more than 30 frames per second (e.g. 60fps) is always re-encoded, even when it is
// light: the LCB2K decodes about 20 frames per second of 1080p60, drops the rest and the picture
// looks frozen (KIWI 1920x1080 60fps at 2.8 Mbps, 17.12.2026).
export function needsCompression(info) {
  if (info.fps > 31 || tooLarge(info)) return true;
  return bitrate(info.size, info.duration) > kbpsFor(info.width || 960, info.height || 540) * 1000 * 1.35;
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

// There is one ffmpeg for the whole page, so compressions run one at a time: two at once
// (e.g. "כיווץ" pressed on two videos) wrote over each other's files and both videos came
// out as the same clip.
let queue = Promise.resolve();
let jobNo = 0, busy = 0;
// Returns a new File (MP4, H.264 Baseline, no sound, same width and height as the original),
// easy for the screen players to decode.
export function compressVideo(file, info, target, onStep) {
  if (busy++ && onStep) onStep('ממתין שהכיווץ הקודם יסתיים...');
  const run = queue.then(() => compressOne(file, info, target, onStep));
  queue = run.catch(() => {});
  run.then(() => busy--, () => busy--);
  return run;
}

async function compressOne(file, info, target, onStep) {
  const ff = await getFFmpeg(onStep);
  const job = ++jobNo;
  const { width: w, height: h } = videoSize(info);
  const kbps = kbpsFor(w, h);
  const onProgress = ({ progress }) => {
    if (progress >= 0 && progress <= 1) onStep && onStep('מכווץ סרטון ' + Math.round(progress * 100) + '% (זה לוקח בערך פי 3-10 מאורך הסרטון)');
  };
  ff.on('progress', onProgress);
  const outName = 'out' + job + '.mp4';
  const inName = 'in' + job + '.' + ((file.name.split('.').pop() || 'mp4').toLowerCase());
  try {
    await ff.writeFile(inName, new Uint8Array(await file.arrayBuffer()));
    onStep && onStep('מכווץ סרטון...');
    const code = await ff.exec([
      '-i', inName,
      '-vf', `scale=${w}:${h}:flags=bicubic,format=yuv420p`,
      '-fpsmax', String(MAX_FPS),
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-profile:v', 'baseline', '-level', w * h > 1280 * 720 ? '4.0' : '3.1',
      '-b:v', kbps + 'k', '-maxrate', Math.round(kbps * 1.3) + 'k', '-bufsize', kbps * 2 + 'k',
      '-g', '50', '-an', '-movflags', '+faststart',
      outName,
    ]);
    if (code !== 0) throw new Error('הכיווץ נכשל (קוד ' + code + ')');
    const data = await ff.readFile(outName);
    const name = file.name.replace(/\.[^.]+$/, '') + '.mp4';
    return new File([data], name, { type: 'video/mp4' });
  } finally {
    ff.off('progress', onProgress);
    try { await ff.deleteFile(inName); } catch (e) {}
    try { await ff.deleteFile(outName); } catch (e) {}
  }
}
