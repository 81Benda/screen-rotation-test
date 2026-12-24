// vnnox-status: asks the VNNOX OpenAPI which players are online and saves the answer on each
// screen (screens.vnnox_online, vnnox_last_online, vnnox_checked_at), by the serial number
// in screens.vnnox_sn. A screen whose player was deleted in Vnnox leaves its playlist
// (vnnox_remove_gone in db/schema.sql). The admin pages call it when they show screen status, and
// pg_cron every 5 minutes (SETUP.md).
//
// Secrets (Supabase > Edge Functions > Secrets): VNNOX_APP_KEY, VNNOX_APP_SECRET, and
// VNNOX_HOST, the OpenAPI host of the account's region (for example open-eu.vnnox.com).
// The app secret stays here and never reaches the browser.
//
// Who may call: a signed-in system admin or sales manager, or the server itself: with the
// service role key, or with x-cron-key (pg_cron; the key is in Vault).
// POST body {} (refresh): answer {ok, checked, online, offline, missing: [sn not found in VNNOX],
// complete: the whole list arrived, removed: screens deleted now}.
// POST body {"action": "list"} (system admins): every player of the account, for picking a
// screen's serial number: {ok, players: [{sn, name, product, online, lastOnline}]}.
// On failure: {error}.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { listAll, listPlayers, snKey } from './vnnox.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth = req.headers.get('Authorization') ?? '';
    const b = await req.json().catch(() => ({}));
    const db = createClient(url, serviceKey, { auth: { persistSession: false } });
    let role = 'server';
    const cronKey = req.headers.get('x-cron-key');
    const cron = !!cronKey && cronKey === (await db.rpc('vnnox_cron_key')).data;
    if (!cron && auth !== `Bearer ${serviceKey}`) {
      const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
        global: { headers: { Authorization: auth } }, auth: { persistSession: false },
      });
      const { data: me } = await caller.auth.getUser();
      if (!me?.user) return json({ error: 'אין הרשאה' }, 403);
      const { data: p } = await caller.from('profiles').select('role,blocked').eq('user_id', me.user.id).maybeSingle();
      if (!p || p.blocked || !['admin', 'sales'].includes(p.role)) return json({ error: 'אין הרשאה' }, 403);
      role = p.role;
    }

    const host = (Deno.env.get('VNNOX_HOST') ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const key = Deno.env.get('VNNOX_APP_KEY') ?? '', secret = Deno.env.get('VNNOX_APP_SECRET') ?? '';
    if (!host || !key || !secret) return json({ error: 'חסרים פרטי VNNOX (VNNOX_HOST, VNNOX_APP_KEY, VNNOX_APP_SECRET)' }, 501);

    if (b.action === 'list') {
      if (role !== 'admin') return json({ error: 'אין הרשאה' }, 403);
      return json({ ok: true, players: await listPlayers(host, key, secret) });
    }

    const { data: screens, error } = await db.from('screens').select('id,vnnox_sn').not('vnnox_sn', 'is', null);
    if (error) throw error;
    const sns = [...new Set((screens ?? []).map((s) => snKey(s.vnnox_sn)).filter(Boolean))];
    if (!sns.length) return json({ ok: true, checked: 0, online: 0, offline: 0, missing: [] });

    // the whole list (3 requests for 283 players), not one request per screen
    const { players, complete } = await listAll(host, key, secret);
    const found = new Map(players.map((p) => [snKey(p.sn), p]));
    const now = new Date().toISOString();
    let online = 0, offline = 0;
    const missing: string[] = [];
    for (const s of screens ?? []) {
      const p = found.get(snKey(s.vnnox_sn));
      if (!p) { missing.push(s.vnnox_sn); continue; }
      p.online ? online++ : offline++;
      const row: Record<string, unknown> = { vnnox_online: p.online, vnnox_checked_at: now };
      if (p.online) row.vnnox_last_online = now;
      else if (p.lastOnline) row.vnnox_last_online = p.lastOnline;
      const r = await db.from('screens').update(row).eq('id', s.id);
      if (r.error) throw r.error;
    }
    // players that were deleted in Vnnox. Never by a partial list: that would drop working screens.
    let removed = 0;
    if (complete) {
      const r = await db.rpc('vnnox_remove_gone', { p_sns: [...found.keys()] });
      if (r.error) console.error('vnnox_remove_gone', r.error.message);
      else removed = r.data ?? 0;
    }
    return json({ ok: true, checked: sns.length, online, offline, missing, complete, removed });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
