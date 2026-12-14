// Video compression in the browser (ffmpeg.wasm), so heavy videos play smoothly on the
// slow screen players. The pilot played smoothly at 540x960 / 0.3 Mbps; a 1920x1080 /
// 15 Mbps video was slow. Target: H.264 at the screen's size, about 4 Mbps at 1080p.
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

// Should this video be compressed before it goes to the screens?
// info: {width, height, duration, size}; target: {width, height} of the screens (may be empty)
export function needsCompression(info, target) {
  const bps = bitrate(info.size, info.duration);
  const pixels = (info.width || 0) * (info.height || 0);
  const maxBps = Math.max(1.5e6, (pixels / (1920 * 1080)) * 5e6); // ~5 Mbps for 1080p
  if (bps > maxBps) return true;
  if (target && target.width && target.height && info.width > target.width * 1.05 && info.height > target.height * 1.05) return true;
  return false;
}

// Returns a new File (MP4, H.264, no sound).
export async function compressVideo(file, info, target, onStep) {
  const ff = await getFFmpeg(onStep);
  let w = info.width, h = info.height;
  const tw = target && target.width, th = target && target.height;
  if (tw && th && (w > tw || h > th)) {
    const k = Math.min(tw / w, th / h);
    w = Math.round(w * k); h = Math.round(h * k);
  }
  w -= w % 2; h -= h % 2;
  const kbps = Math.round(Math.max(800, Math.min(4000, ((w * h) / (1920 * 1080)) * 4000)));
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
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-level', '4.0',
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
