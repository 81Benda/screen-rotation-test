// vnnox-sync: brings every player in the VNNOX account into the screens table, so the admin
// pages list all the screens, also the ones that do not run our player yet.
// Admins only. POST, no body. Answers { added, updated, total, fields } or { error }.
//
// Secrets (Supabase > Edge Functions > Secrets), from NovaStar's VNNOX OpenAPI:
//   VNNOX_APP_KEY, VNNOX_APP_SECRET
//   VNNOX_BASE_URL  the account's region, e.g. https://openapi-us.vnnox.com
//
// VNNOX authentication: headers AppKey, Nonce, CurTime (UTC seconds, within 5 minutes of the
// server) and CheckSum = SHA-256 hex of AppSecret + Nonce + CurTime.
// Player list: GET /v2/player/list?start=&count=
//
// The exact shape of the answer could not be checked against a real account when this was
// written, so the player fields are read under several likely names; `fields` in the answer
// lists the names VNNOX really sent, to adjust the mapping below if needed.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const PAGE = 100, MAX_PAGES = 50;

type Player = Record<string, unknown>;
const pick = (p: Player, ...names: string[]) => {
  for (const n of names) if (p[n] !== undefined && p[n] !== null && p[n] !== '') return p[n];
  return undefined;
};

async function sha256hex(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function vnnoxGet(base: string, key: string, secret: string, path: string) {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const curTime = String(Math.floor(Date.now() / 1000));
  const res = await fetch(base.replace(/\/+$/, '') + path, {
    headers: { AppKey: key, Nonce: nonce, CurTime: curTime, CheckSum: await sha256hex(secret + nonce + curTime), 'Content-Type': 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`VNNOX ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// The list of players inside VNNOX's answer, wherever it is ({rows}, {data: {rows}}, {data: [...]}...).
function playersOf(body: unknown): Player[] {
  const seen = new Set<unknown>();
  const walk = (v: unknown): Player[] | null => {
    if (!v || typeof v !== 'object' || seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v)) return v.length && v.every((x) => x && typeof x === 'object' && !Array.isArray(x)) ? (v as Player[]) : v.length ? null : [];
    for (const k of ['rows', 'list', 'items', 'players', 'data', 'result']) {
      const r = walk((v as Record<string, unknown>)[k]);
      if (r) return r;
    }
    return null;
  };
  return walk(body) ?? [];
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
      auth: { persistSession: false },
    });
    const { data: isAdmin, error: adminErr } = await caller.rpc('is_admin');
    if (adminErr || !isAdmin) return json({ error: 'אין הרשאה' }, 403);

    const key = Deno.env.get('VNNOX_APP_KEY'), secret = Deno.env.get('VNNOX_APP_SECRET'), base = Deno.env.get('VNNOX_BASE_URL');
    if (!key || !secret || !base) return json({ error: 'not_configured', message: 'חסרים מפתחות VNNOX (VNNOX_APP_KEY, VNNOX_APP_SECRET, VNNOX_BASE_URL)' }, 400);

    const players: Player[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await vnnoxGet(base, key, secret, `/v2/player/list?start=${page * PAGE}&count=${PAGE}`);
      const rows = playersOf(body);
      players.push(...rows);
      if (rows.length < PAGE) break;
    }

    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: existing, error } = await admin.from('screens').select('id,vnnox_player_id,vnnox_name');
    if (error) throw error;
    const byVnnox = new Map(existing.filter((s) => s.vnnox_player_id).map((s) => [s.vnnox_player_id, s]));
    const byName = new Map(existing.filter((s) => !s.vnnox_player_id && s.vnnox_name).map((s) => [String(s.vnnox_name).trim(), s]));
    const now = new Date().toISOString();
    let added = 0, updated = 0;
    for (const p of players) {
      const pid = String(pick(p, 'playerId', 'id', 'player_id', 'playerID') ?? '');
      if (!pid) continue;
      const name = String(pick(p, 'name', 'playerName', 'player_name') ?? pid);
      const online = pick(p, 'onlineStatus', 'online', 'isOnline', 'status');
      const fields = {
        vnnox_player_id: pid,
        vnnox_name: name,
        vnnox_sn: (pick(p, 'sn', 'SN', 'serialNumber') as string | undefined) ?? null,
        vnnox_online: online === undefined ? null : online === true || online === 1 || online === '1' || String(online).toLowerCase() === 'online',
        vnnox_synced_at: now,
      };
      // A screen added by hand earlier, with the same name in VNNOX, is the same screen.
      const mine = byVnnox.get(pid) ?? byName.get(name.trim());
      if (mine) {
        const r = await admin.from('screens').update(fields).eq('id', mine.id);
        if (r.error) throw r.error;
        updated++;
      } else {
        const r = await admin.from('screens').insert({ name, ...fields });
        if (r.error) throw r.error;
        added++;
      }
    }
    return json({ added, updated, total: players.length, fields: players[0] ? Object.keys(players[0]) : [] });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
