// admin-users: lets a system admin create and manage sales-manager users.
// Creating a login needs the service role key, which must never reach the browser, so the
// admin pages call this function instead. It checks that the caller is an admin first.
//
// POST body: { action, ... }
//   create   {name, login, password, groups: [uuid]}  -> new sales manager
//   update   {user_id, name, groups: [uuid]}          -> name and assigned playlists
//   password {user_id, password}                      -> reset password
//   block    {user_id, blocked: boolean}              -> block / unblock sign-in
//   delete   {user_id}
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
// A user name without "@" signs in as <name>@users.screens.local (same rule in admin/admin.js).
const LOGIN_DOMAIN = 'users.screens.local';
const toEmail = (login: string) => {
  const l = login.trim().toLowerCase();
  return l.includes('@') ? l : `${l}@${LOGIN_DOMAIN}`;
};
const UUID = /^[0-9a-f-]{36}$/i;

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
    const { data: me } = await caller.auth.getUser();
    const { data: isAdmin, error: adminErr } = await caller.rpc('is_admin');
    if (!me?.user || adminErr || !isAdmin) return json({ error: 'אין הרשאה' }, 403);

    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const b = await req.json();
    const groups: string[] | null = Array.isArray(b.groups) ? b.groups.filter((g: unknown) => typeof g === 'string' && UUID.test(g)) : null;
    const uid: string = typeof b.user_id === 'string' && UUID.test(b.user_id) ? b.user_id : '';
    const setGroups = async (id: string) => {
      if (!groups) return;
      let r = await admin.from('profile_groups').delete().eq('user_id', id);
      if (r.error) throw r.error;
      if (groups.length) {
        r = await admin.from('profile_groups').insert(groups.map((g) => ({ user_id: id, group_id: g })));
        if (r.error) throw r.error;
      }
    };
    const okPassword = (p: unknown) => typeof p === 'string' && p.length >= 8;

    if (b.action === 'create') {
      const name = String(b.name ?? '').trim(), login = String(b.login ?? '').trim();
      if (!name || !/^[^\s]{3,}$/.test(login)) return json({ error: 'צריך שם, ושם משתמש של 3 תווים לפחות בלי רווחים' }, 400);
      if (!okPassword(b.password)) return json({ error: 'סיסמה של 8 תווים לפחות' }, 400);
      const { data, error } = await admin.auth.admin.createUser({ email: toEmail(login), password: b.password, email_confirm: true });
      if (error) return json({ error: error.message.includes('already') ? 'שם המשתמש כבר קיים' : error.message }, 400);
      const id = data.user.id;
      const r = await admin.from('profiles').upsert({ user_id: id, name, login, role: 'sales' });
      if (r.error) { await admin.auth.admin.deleteUser(id); throw r.error; }
      await setGroups(id);
      return json({ ok: true, user_id: id });
    }
    if (!uid) return json({ error: 'משתמש לא תקין' }, 400);
    if (uid === me.user.id && (b.action === 'block' || b.action === 'delete')) return json({ error: 'אי אפשר לחסום או למחוק את עצמך' }, 400);

    if (b.action === 'update') {
      if (typeof b.name === 'string' && b.name.trim()) {
        const r = await admin.from('profiles').update({ name: b.name.trim() }).eq('user_id', uid);
        if (r.error) throw r.error;
      }
      await setGroups(uid);
      return json({ ok: true });
    }
    if (b.action === 'password') {
      if (!okPassword(b.password)) return json({ error: 'סיסמה של 8 תווים לפחות' }, 400);
      const { error } = await admin.auth.admin.updateUserById(uid, { password: b.password });
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }
    if (b.action === 'block') {
      const blocked = !!b.blocked;
      const { error } = await admin.auth.admin.updateUserById(uid, { ban_duration: blocked ? '876000h' : 'none' });
      if (error) return json({ error: error.message }, 400);
      const r = await admin.from('profiles').update({ blocked }).eq('user_id', uid);
      if (r.error) throw r.error;
      return json({ ok: true });
    }
    if (b.action === 'delete') {
      const { error } = await admin.auth.admin.deleteUser(uid);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }
    return json({ error: 'פעולה לא מוכרת' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
