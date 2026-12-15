// Video re-encoding in the browser (ffmpeg.wasm), so every video plays smoothly on the slow
// screen players. See MAX_VIDEO_PIXELS below for the numbers.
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
// 540x960 at 0.3 Mbps played smoothly; 1920x1080 at 4.4 Mbps played at 9 frames per second
// with 168 dropped frames and stuck starts. So every video is re-encoded to at most about
// 0.52 million pixels (960x540, or the same area in the screen's shape), 25 frames per second,
// H.264 Baseline (no B-frames, no CABAC: the cheapest to decode), about 1.3 Mbps.
// The player stretches it to the full screen; on an LED screen the difference is hard to see.
export const MAX_VIDEO_PIXELS = 960 * 540;
const MAX_FPS = 25;
const kbpsFor = (w, h) => Math.round(Math.max(500, Math.min(2000, (w * h * MAX_FPS * 0.1) / 1000)));

// The size a video is encoded to: no bigger than the screen, no more than MAX_VIDEO_PIXELS,
// same shape as the video, even numbers.
export function videoSize(info, target) {
  let w = info.width || 960, h = info.height || 540;
  const tw = target && target.width, th = target && target.height;
  if (tw && th && (w > tw || h > th)) { const k = Math.min(tw / w, th / h); w *= k; h *= k; }
  if (w * h > MAX_VIDEO_PIXELS) { const k = Math.sqrt(MAX_VIDEO_PIXELS / (w * h)); w *= k; h *= k; }
  w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
  return { width: w - (w % 2), height: h - (h % 2) };
}

// Should this video be re-encoded before it goes to the screens?
// info: {width, height, duration, size}; target: {width, height} of the screens (may be empty).
// Videos this page already encoded pass; anything bigger or heavier is re-encoded.
export function needsCompression(info, target) {
  const pixels = (info.width || 0) * (info.height || 0);
  if (pixels > MAX_VIDEO_PIXELS * 1.05) return true;
  if (bitrate(info.size, info.duration) > kbpsFor(info.width || 960, info.height || 540) * 1000 * 1.35) return true;
  if (target && target.width && target.height && info.width > target.width * 1.05 && info.height > target.height * 1.05) return true;
  return false;
}

// Returns a new File (MP4, H.264 Baseline, no sound), easy for the screen players to decode.
export async function compressVideo(file, info, target, onStep) {
  const ff = await getFFmpeg(onStep);
  const { width: w, height: h } = videoSize(info, target);
  const kbps = kbpsFor(w, h);
  const onProgress = ({ progress }) => {
    if (progress >= 0 && progress <= 1) onStep && onStep('מכווץ סרטון ' + Math.round(progress * 100) + '% (זה לוקח בערך פי 3-10 מאורך הסרטון)');
  };
  ff.on('progress', onProgress);
  const inName = 'in.' + ((file.name.split('.').pop() || 'mp4').toLowerCase());
  try {
    await ff.writeFile(inName, new Uint8Array(await file.arrayBuffer()));
    onStep && onStep('מכווץ סרטון...');
    const code = await ff.exec([
      '-i', inName,
      '-vf', `scale=${w}:${h}:flags=bicubic,format=yuv420p`,
      '-fpsmax', String(MAX_FPS),
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-profile:v', 'baseline', '-level', '3.1',
      '-b:v', kbps + 'k', '-maxrate', Math.round(kbps * 1.3) + 'k', '-bufsize', kbps * 2 + 'k',
      '-g', '50', '-an', '-movflags', '+faststart',
      'out.mp4',
    ]);
    if (code !== 0) throw new Error('הכיווץ נכשל (קוד ' + code + ')');
    const data = await ff.readFile('out.mp4');
    const name = file.name.replace(/\.[^.]+$/, '') + '.mp4';
    return new File([data], name, { type: 'video/mp4' });
  } finally {
    ff.off('progress', onProgress);
    try { await ff.deleteFile(inName); } catch (e) {}
    try { await ff.deleteFile('out.mp4'); } catch (e) {}
  }
}
