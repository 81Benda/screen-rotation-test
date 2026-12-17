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

// What the screen players can decode smoothly. Measured on the LCB2K (Chrome 73):
// 540x960 at 0.3 Mbps played smoothly; 1920x1080 at ~15 Mbps (and at 4.4 Mbps) stuttered.
// The user wants the picture size kept as it is, so re-encoding never changes the resolution:
// it only lowers the file size (bitrate) and makes the video as cheap to decode as possible:
// H.264 Baseline (no B-frames, no CABAC), at most 25 frames per second, about 0.06 bits per
// pixel per frame (about 3 Mbps for 1920x1080). 1080p may still drop frames on the LCB2K:
// check the frames-per-second reading in the screen status.
const MAX_FPS = 25;
const kbpsFor = (w, h) => Math.round(Math.max(400, Math.min(3500, (w * h * MAX_FPS * 0.06) / 1000)));

// The size a video is encoded to: the video's own size (only rounded to even numbers, which
// H.264 needs). The screen size is not used: the picture is never scaled.
export function videoSize(info) {
  const w = Math.max(2, Math.round(info.width || 960)), h = Math.max(2, Math.round(info.height || 540));
  return { width: w - (w % 2), height: h - (h % 2) };
}

// Should this video be re-encoded before it goes to the screens?
// info: {width, height, duration, size}. Only a heavy file (high bitrate for its size) is
// re-encoded; videos this page already encoded pass.
export function needsCompression(info) {
  return bitrate(info.size, info.duration) > kbpsFor(info.width || 960, info.height || 540) * 1000 * 1.35;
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
