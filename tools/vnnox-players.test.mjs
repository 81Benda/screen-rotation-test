// Run: npm --prefix tools test
import test from 'node:test';
import assert from 'node:assert/strict';
import { listAll } from '../supabase/functions/vnnox-status/vnnox.ts';

const row = (i) => ({ playerId: 'p' + i, sn: 'SN' + i, name: 'n' + i, onlineStatus: 0 });
const rows = (from, to) => Array.from({ length: to - from }, (_, i) => row(from + i));
// Answers each request with the next page.
async function list(...pages) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(pages.shift()));
  try { return await listAll('host', 'k', 's'); } finally { globalThis.fetch = real; }
}

test('every page arrived: complete, offline players included', async () => {
  const r = await list({ total: 130, rows: rows(0, 100) }, { total: 130, rows: rows(100, 130) });
  assert.equal(r.complete, true);
  assert.equal(r.players.length, 130);
});

test('a short, empty or strange answer is not complete', async () => {
  assert.equal((await list({ total: 130, rows: rows(0, 100) }, { total: 130, rows: rows(100, 120) })).complete, false);
  assert.equal((await list({ total: 130, rows: rows(0, 100) }, {})).complete, false);
  assert.equal((await list({ total: 0, rows: [] })).complete, false);
  assert.equal((await list({})).complete, false);
});

test('the same player on two pages does not hide a missing one', async () => {
  assert.equal((await list({ total: 101, rows: rows(0, 100) }, { total: 101, rows: rows(99, 100) })).complete, false);
});

test('an error answer throws', async () => {
  await assert.rejects(list({ error: { code: 1, message: 'bad key' } }));
});
