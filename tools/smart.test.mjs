// Run: npm --prefix tools test
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPlaylist, sameShape, scanFolder } from '../admin/smart.js';

const m = (id, width, height) => ({ id, width, height });
const on = (items, g) => matchPlaylist(items, g).filter((f) => f.on).map((f) => f.m.id).join(' ');
const HD = m('hd', 1920, 1080);

test('same shape, with room for rounding, and never without a size', () => {
  assert.equal(sameShape(m('a', 1280, 720), HD), true);
  assert.equal(sameShape(m('a', 1920, 1088), HD), true);
  assert.equal(sameShape(m('a', 1080, 1920), HD), false);
  assert.equal(sameShape(m('a', 1920, 1200), HD), false);
  assert.equal(sameShape(m('a', null, null), HD), false);
  assert.equal(sameShape(HD, m('g', null, null)), false);
});
test('every graphic of the exact size is suggested, other sizes of the shape are not', () => {
  const items = [m('a', 1920, 1080), m('b', 1920, 1080), m('small', 1280, 720), m('4k', 3840, 2160), m('tall', 1080, 1920)];
  assert.equal(on(items, HD), 'a b');
  assert.deepEqual(matchPlaylist(items, HD).map((f) => [f.m.id, f.exact]), [['a', true], ['b', true], ['small', false], ['4k', false]]);
});
test('no exact size: the smallest larger one, else the largest', () => {
  assert.equal(on([m('4k', 3840, 2160), m('2k', 2560, 1440), m('small', 1280, 720)], HD), '2k');
  assert.equal(on([m('s', 960, 540), m('m', 1280, 720)], HD), 'm');
});
test('a folder: what suits no playlist, and playlists that nothing suits', () => {
  const r = scanFolder([m('a', 1920, 1080), m('odd', 500, 500)], [HD, m('tall', 1080, 1920), m('nosize', null, null)]);
  assert.deepEqual(r.rows.map((x) => x.group.id), ['hd']);
  assert.deepEqual(r.lonely.map((x) => x.id), ['odd']);
  assert.deepEqual(r.rest.map((x) => x.id), ['tall', 'nosize']);
});
