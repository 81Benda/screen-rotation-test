// Run: npm --prefix tools test
import test from 'node:test';
import assert from 'node:assert/strict';
import { JoinError, joinTracks, readMp4, toI420 } from '../supabase/functions/vnnox-publish/join.ts';

// Tracks made by hand: each frame is one NAL unit with recognizable bytes.
const nal = (type, ...body) => { const n = [type, ...body]; return Uint8Array.from([0, 0, 0, n.length, ...n]); };
const avcC = (id) => Uint8Array.from([1, 100, 0, 40, 0xff, 0xe1, 0, 2, 0x67, id, 1, 0, 2, 0x68, id]);
const track = (id, frames, start = 0, width = 64) => ({
  width, height: 32, avcC: avcC(id), start,
  samples: frames.map(([pts, dur], i) => { const d = nal(i ? 0x41 : 0x65, id, i); return { data: [d], size: d.length, dur, pts, sync: !i }; }),
});
const file = (tracks) => { const { chunks, size } = joinTracks(tracks); const b = new Uint8Array(Buffer.concat(chunks)); assert.equal(b.length, size); return b; };
const shown = (t) => t.samples.map((s) => (s.pts - t.start) / 900).sort((a, b) => a - b);

test('two videos of 25 and 30 frames per second: no gap between them', () => {
  const a = track(1, [[0, 3600], [3600, 3600], [7200, 3600]]), b = track(2, [[0, 3000], [3000, 3000]]);
  assert.deepEqual(shown(readMp4(file([a, b]))), [0, 4, 8, 12, 12 + 3000 / 900]);
});
test('frames stored out of order, with another delay in each video', () => {
  const a = track(1, [[3600, 3600], [10800, 3600], [7200, 3600]], 3600), b = track(2, [[0, 3600], [3600, 3600]]);
  assert.deepEqual(shown(readMp4(file([a, b]))), [0, 4, 8, 12, 16]);
});
test('every key frame carries its own decoder settings', () => {
  const t = readMp4(file([readMp4(file([track(1, [[0, 3000]])])), readMp4(file([track(2, [[0, 3000]])]))]));
  // the file's settings are those of the first video; the second one's are inside its frame
  const bytes = Buffer.concat(t.samples[1].data);
  assert.ok(bytes.includes(Buffer.from([0x67, 2])) && bytes.includes(Buffer.from([0x68, 2])));
});
test('other sizes and other files are refused', () => {
  assert.throws(() => joinTracks([track(1, [[0, 3000]]), track(2, [[0, 3000]], 0, 128)]), JoinError);
  assert.throws(() => readMp4(new Uint8Array(100)), JoinError);
  assert.throws(() => readMp4(file([track(1, [[0, 3000], [3000, 3000]])]).slice(0, -3)), JoinError);
});
test('colors of HD video', () => {
  const px = (r, g, b) => { const o = toI420(Uint8Array.from(Array(4).fill([r, g, b, 255]).flat()), 2, 2); return [o[0], o[4], o[5]]; };
  assert.deepEqual(px(0, 0, 0), [16, 128, 128]);
  assert.deepEqual(px(255, 255, 255), [235, 128, 128]);
  assert.deepEqual(px(255, 0, 0), [63, 102, 240]);
});
