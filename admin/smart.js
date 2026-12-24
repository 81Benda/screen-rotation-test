// Smart upload ("העלאה חכמה"): which graphics of a folder suit which playlists, by size alone.
// No browser or network here, so it is tested with Node (tools/smart.test.mjs).

const RATIO_ROOM = 0.01; // 1% leaves room for rounding (1920x1088), like MAX_DISTORTION in admin.js
const hasSize = (x) => !!(x && x.width && x.height);
export function sameShape(m, g) {
  if (!hasSize(m) || !hasSize(g)) return false;
  const a = m.width / m.height, b = g.width / g.height;
  return Math.max(a, b) / Math.min(a, b) - 1 <= RATIO_ROOM;
}

// The graphics whose shape is the playlist's: [{m, exact, on}]. on = suggested. A campaign often
// comes in several sizes of one shape, so only one size is suggested: the playlist's own, else the
// smallest that is larger than it, else the largest. The others can still be ticked by hand.
export function matchPlaylist(items, g) {
  const fits = items.filter((m) => sameShape(m, g));
  if (!fits.length) return [];
  const exact = (m) => m.width === g.width && m.height === g.height;
  const area = (m) => m.width * m.height;
  const rank = (m) => (exact(m) ? 0 : area(m) >= area(g) ? 1 : 2);
  const best = fits.slice().sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? area(b) - area(a) : area(a) - area(b)))[0];
  return fits.map((m) => ({ m, exact: exact(m), on: m.width === best.width && m.height === best.height }));
}

// A whole folder against a client's playlists: {rows: [{group, fits}], lonely: graphics that suit
// no playlist, rest: playlists that no graphic suits}.
export function scanFolder(items, groups) {
  const all = groups.map((group) => ({ group, fits: matchPlaylist(items, group) }));
  const used = new Set(all.flatMap((r) => r.fits.map((f) => f.m.id)));
  return { rows: all.filter((r) => r.fits.length), lonely: items.filter((m) => !used.has(m.id)), rest: all.filter((r) => !r.fits.length).map((r) => r.group) };
}
