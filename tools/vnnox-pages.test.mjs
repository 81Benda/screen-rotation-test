// Run: npm --prefix tools test
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentOf, buildPages, joinPages, minIL, readProgress, programBody } from '../supabase/functions/vnnox-publish/pages.ts';

const AT = '2026-12-24 10:00';
let n = 0;
const slot = (id, extra = {}) => ({ id, position: ++n, enabled: true, rotation: 'equal', created_at: '1', ...extra });
const cr = (slot_id, name, extra = {}) => ({ id: name, slot_id, kind: 'image', file_path: name, enabled: true, created_at: String(++n).padStart(5, '0'), weight: 1, ...extra });
const G = { slot_seconds: 10 };
const paths = (slots, crs, at = AT, max) => buildPages(contentOf(G, slots, crs), at, max).pages.map((p) => p.path).join(' ');

test('a slot with two creatives plays the next one each loop', () => {
  assert.equal(paths([slot('s1'), slot('s2'), slot('s3')], [cr('s1', 'castro'), cr('s2', 'kiwi'), cr('s2', 'bars'), cr('s3', 'hod')]),
    'castro kiwi hod castro bars hod');
});
test('rotations of 2 and 3 come back together after 6 loops', () => {
  const b = buildPages(contentOf(G, [slot('a'), slot('b')], [cr('a', '1'), cr('a', '2'), cr('b', 'x'), cr('b', 'y'), cr('b', 'z')]), AT);
  assert.equal(b.loops, 6); assert.equal(b.pages.length, 12); assert.equal(b.seconds, 120); assert.equal(b.shortened, false);
});
test('weights', () => {
  assert.equal(paths([slot('a', { rotation: 'weighted' })], [cr('a', 'x', { weight: 3 }), cr('a', 'y')]), 'x x y x');
});
test('slots play by position, creatives by age', () => {
  assert.equal(paths([slot('a', { position: 2 }), slot('b', { position: 1 })], [cr('a', 'late', { created_at: '2' }), cr('a', 'early', { created_at: '1' }), cr('b', 'first')]),
    'first early first late');
});
test('dates and hours, to the end of the last minute', () => {
  const s = [slot('a')], c = [cr('a', 'x', { start_date: '2026-12-24', start_time: '10:00:00', end_date: '2026-12-24', end_time: '12:30:00' }), cr('a', 'y')];
  assert.equal(paths(s, c, '2026-12-24 09:59'), 'y');
  assert.equal(paths(s, c, '2026-12-24 10:00'), 'x y');
  assert.equal(paths(s, c, '2026-12-24 12:30'), 'x y');
  assert.equal(paths(s, c, '2026-12-24 12:31'), 'y');
});
test('an exclusive creative plays alone on its dates only', () => {
  const s = [slot('a')], c = [cr('a', 'x'), cr('a', 'solo', { exclusive: true, start_date: '2026-12-25', end_date: '2026-12-26' })];
  assert.equal(paths(s, c), 'x');
  assert.equal(paths(s, c, '2026-12-25 00:00'), 'solo');
});
test('exclusive creatives in any slot stop all the other slots, and rotate together', () => {
  const s = [slot('a'), slot('b'), slot('c')], dates = { exclusive: true, end_date: '2026-12-24', end_time: '13:00' };
  const c = [cr('a', 'x'), cr('a', 'one', dates), cr('b', 'y'), cr('c', 'two', { ...dates, end_time: '14:00' })];
  assert.equal(paths(s, c), 'one two');
  assert.equal(paths(s, c, '2026-12-24 13:01'), 'two');
  assert.equal(paths(s, c, '2026-12-24 14:01'), 'x y');
});
test('an exclusive creative that is switched off, or in a slot that is, stops nothing', () => {
  const dates = { exclusive: true, end_date: '2026-12-25' };
  assert.equal(paths([slot('a'), slot('b')], [cr('a', 'x'), cr('b', 'solo', { ...dates, enabled: false })]), 'x');
  assert.equal(paths([slot('a'), slot('b', { enabled: false })], [cr('a', 'x'), cr('b', 'solo', dates)]), 'x');
});
test('switched off slots and creatives, and empty slots, are left out', () => {
  assert.equal(paths([slot('a', { enabled: false }), slot('b'), slot('c')], [cr('a', 'x'), cr('b', 'y'), cr('b', 'z', { enabled: false })]), 'y');
});
test('nothing on air: no pages', () => {
  assert.deepEqual(buildPages(contentOf(G, [slot('a')], [cr('a', 'x', { end_date: '2026-12-01' })]), AT).pages, []);
});
test('play time: own, else the video length, else the playlist default', () => {
  const b = buildPages(contentOf(G, [slot('a'), slot('b'), slot('c')], [cr('a', 'x', { play_seconds: 7.5 }), cr('b', 'v', { kind: 'video', duration: 19.08 }), cr('c', 'i')]), AT);
  assert.deepEqual(b.pages.map((p) => [p.type, p.ms]), [['PICTURE', 7500], ['VIDEO', 19080], ['PICTURE', 10000]]);
});
test('a long rotation is shortened, and every creative still plays', () => {
  const s = ['a', 'b', 'c'].map((x) => slot(x)), c = [];
  s.forEach((x, i) => { for (let k = 0; k < [7, 9, 11][i]; k++) c.push(cr(x.id, x.id + k)); });
  const b = buildPages(contentOf(G, s, c), AT);
  assert.equal(b.shortened, true);
  assert.ok(b.pages.length <= 200);
  assert.equal(b.pages.length, b.loops * 3);
  assert.equal(new Set(b.pages.map((p) => p.path)).size, 27);
});
test('too much for one program is refused, not cut silently', () => {
  const c = Array.from({ length: 12 }, (_, i) => cr('a', 'x' + i));
  assert.throws(() => buildPages(contentOf(G, [slot('a')], c), AT, 10));
});
test('Israel time, winter and summer', () => {
  assert.equal(minIL(Date.parse('2026-12-23T22:00:00Z')), '2026-12-24 00:00');
  assert.equal(minIL(Date.parse('2026-07-01T21:30:00Z')), '2026-07-02 00:30');
});
test('download reports', () => {
  assert.deepEqual(readProgress({ playerId: 'p', precess: '0.5', status: 0 }), { playerId: 'p', progress: 0.5, error: null });
  assert.equal(readProgress({ playerId: 'p', precess: '0.2', status: 1001 }).error, 'הורדת הקבצים נכשלה');
  assert.equal(readProgress({}), null);
});
test('program body', () => {
  const b = programBody(['p'], [{ name: 'n', type: 'VIDEO', ms: 5000, path: 'f' }], new Map([['f', { url: 'u', md5: 'm', size: 3 }]]), 'cb');
  assert.deepEqual(b.pages[0].widgets[0], { name: 'n', type: 'VIDEO', zIndex: 1, duration: 5000, url: 'u', md5: 'm', size: 3, layout: { x: '0%', y: '0%', width: '100%', height: '100%' } });
});

// ---------- joined files ----------
const MB = 1e6;
const V = (path, ms = 10000) => ({ name: 'n', type: 'VIDEO', ms, path });
const P = (path, ms = 10000) => ({ name: 'n', type: 'PICTURE', ms, path });
const joined = (pages, size = 5 * MB, bad) => joinPages(pages, new Map(pages.map((p) => [p.path, size])), bad);
const shape = (pages) => pages.map((p) => (p.parts ? '[' + p.parts.map((x) => x.path).join(' ') + ']' : p.path)).join(' ');

test('videos are joined up to the image after them', () => {
  const out = joined([V('a'), V('b'), P('1'), P('2'), V('c'), P('3')]);
  assert.equal(shape(out), '[a b 1] 2 [c 3]');
  assert.equal(out[0].ms, 30000); assert.equal(out[0].type, 'VIDEO'); assert.match(out[0].path, /^joined\/[0-9a-f]{40}\.mp4$/);
});
test('a video at the end goes around to the start', () => {
  assert.equal(shape(joined([V('a'), P('1'), V('b')])), '[b a 1]');
});
test('only videos, only images, one video', () => {
  assert.equal(shape(joined([V('a'), V('b')])), '[a b]');
  assert.equal(shape(joined([P('1'), P('2')])), '1 2');
  assert.equal(shape(joined([V('a')])), 'a');
});
test('the same contents give the same file, another length of an image gives another', () => {
  const out = joined([V('a'), P('1'), V('a'), P('1'), V('a'), P('1', 5000)]);
  assert.equal(out[0].path, out[1].path); assert.notEqual(out[0].path, out[2].path);
});
test('a joined file is never over the size limit', () => {
  assert.equal(shape(joined([V('a'), V('b'), V('c'), P('1')], 20 * MB)), '[a b] [c 1]');
});
test('contents that can not be joined stay on their own pages', () => {
  const pages = [V('a'), V('b'), P('1'), V('c'), P('2')], [first] = joined(pages);
  assert.equal(shape(joined(pages, 5 * MB, new Set([first.path]))), 'a b 1 [c 2]');
});
test('many combinations: fewer contents in each file', () => {
  // 7 slots of videos that change every loop
  const pages = [];
  for (let k = 0; k < 28; k++) { for (let i = 0; i < 6; i++) pages.push(V(`s${i}-${k % (i % 2 ? 4 : 7)}`)); pages.push(P('1')); }
  const out = joined(pages, 5 * MB), files = new Map(out.filter((p) => p.parts).map((p) => [p.path, p.parts.length * 5 * MB]));
  const total = [...files.values()].reduce((a, b) => a + b, 0), own = new Set(pages.map((p) => p.path)).size * 5 * MB;
  assert.ok(total <= Math.max(150 * MB, own * 3 + 28 * 5 * MB), String(total / MB));
  assert.equal(out.flatMap((p) => p.parts ?? [p]).length, pages.length);
});
