// Images for joined files (join.ts): reading PNG and JPEG, and encoding one H.264 frame.
import { Buffer } from 'node:buffer';
import HME from 'npm:h264-mp4-encoder@1.0.12';
import jpeg from 'npm:jpeg-js@0.4.4';
import UPNG from 'npm:upng-js@2.1.0';
import { JoinError } from './join.ts';

export function decodeImage(b: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  try {
    if (b[0] === 0x89 && b[1] === 0x50) {
      const p = UPNG.decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
      const rgba = new Uint8Array(UPNG.toRGBA8(p)[0]);
      // transparent parts are black, as on the screens
      for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i + 3];
        if (a < 255) for (let k = 0; k < 3; k++) rgba[i + k] = (rgba[i + k] * a) / 255;
      }
      return { rgba, width: p.width, height: p.height };
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      const j = jpeg.decode(Buffer.from(b.buffer, b.byteOffset, b.length), { useTArray: true, maxMemoryUsageInMB: 150 });
      return { rgba: j.data, width: j.width, height: j.height };
    }
  } catch (e) {
    throw new JoinError('קריאת התמונה נכשלה: ' + (e instanceof Error ? e.message : e));
  }
  throw new JoinError('סוג תמונה שלא נתמך בחיבור');
}

export async function encodeStill(i420: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const e = await HME.createH264MP4Encoder();
  try {
    e.width = width; e.height = height; e.frameRate = 30;
    e.quantizationParameter = 14; // 10 (best) to 51; 14 has no visible loss
    e.speed = 0;
    e.initialize();
    e.addFrameYuv(i420);
    e.finalize();
    const out = e.FS.readFile(e.outputFilename) as Uint8Array;
    e.FS.unlink(e.outputFilename);
    return out;
  } finally { e.delete(); }
}
