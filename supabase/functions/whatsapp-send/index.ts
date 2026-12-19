// whatsapp-send: sends "screen X has no connection" by WhatsApp to the numbers in the alert
// settings, one message per screen and number, through the WhatsApp Business (Meta Cloud) API.
// The admin pages call it from the popup that lists screens with no connection after a
// playlist change (PRD 4.1.4).
//
// Secrets (Supabase > Edge Functions > Secrets): WHATSAPP_TOKEN (a permanent access token of a
// system user in Meta Business) and WHATSAPP_PHONE_ID (the sender's "Phone number ID").
// A message the business starts needs a template approved by Meta (alert_settings.whatsapp_template),
// whose body has {{1}} screen, {{2}} playlist, {{3}} since when. With no template the plain text
// (alert_settings.whatsapp_text) is sent, which Meta delivers only to someone who wrote to the
// number in the last 24 hours.
//
// POST body: {screen_ids: [uuid]}. System admins only.
// Answer: {ok, sent, failed, results: [{screen, to, ok, error}]} or {error}.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const UUID = /^[0-9a-f-]{36}$/i;
const GRAPH = 'https://graph.facebook.com/v21.0';
const fmt = (iso: string | null) => (iso
  ? new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso))
  : 'לא ידוע');

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } }, auth: { persistSession: false },
    });
    const { data: me } = await caller.auth.getUser();
    const { data: isAdmin, error: adminErr } = await caller.rpc('is_admin');
    if (!me?.user || adminErr || !isAdmin) return json({ error: 'אין הרשאה' }, 403);

    const token = Deno.env.get('WHATSAPP_TOKEN') ?? '', phoneId = Deno.env.get('WHATSAPP_PHONE_ID') ?? '';
    if (!token || !phoneId) return json({ error: 'חסרים פרטי WhatsApp Business (WHATSAPP_TOKEN, WHATSAPP_PHONE_ID)' }, 501);

    const b = await req.json();
    const ids: string[] = Array.isArray(b.screen_ids) ? b.screen_ids.filter((x: unknown) => typeof x === 'string' && UUID.test(x)).slice(0, 200) : [];
    if (!ids.length) return json({ error: 'לא נבחרו מסכים' }, 400);

    const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: st, error: e1 } = await db.from('alert_settings').select('*').eq('id', 1).single();
    if (e1) throw e1;
    const numbers: string[] = (st.whatsapp_numbers ?? []).map((n: string) => n.replace(/^\+/, ''));
    if (!numbers.length) return json({ error: 'לא הוגדרו מספרי וואטסאפ בדף "התראות"' }, 400);
    const { data: screens, error: e2 } = await db.from('screens').select('id,name,last_seen,vnnox_checked_at,vnnox_online,vnnox_last_online,groups(name)').in('id', ids);
    if (e2) throw e2;

    const results: { screen: string; to: string; ok: boolean; error?: string }[] = [];
    for (const s of screens ?? []) {
      const since = s.vnnox_checked_at ? (s.vnnox_online ? s.vnnox_checked_at : s.vnnox_last_online ?? s.last_seen) : s.last_seen;
      const vars = [s.name, (s as any).groups?.name ?? '', fmt(since)];
      const text = String(st.whatsapp_text || 'המסך {screen} ללא תקשורת')
        .replaceAll('{screen}', vars[0]).replaceAll('{playlist}', vars[1]).replaceAll('{last_seen}', vars[2]);
      for (const to of numbers) {
        const msg = st.whatsapp_template
          ? { messaging_product: 'whatsapp', to, type: 'template', template: { name: st.whatsapp_template, language: { code: st.whatsapp_lang || 'he' },
              components: [{ type: 'body', parameters: vars.map((v) => ({ type: 'text', text: v })) }] } }
          : { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } };
        let ok = false, error: string | undefined;
        try {
          const res = await fetch(`${GRAPH}/${phoneId}/messages`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(msg),
          });
          const body = await res.json().catch(() => ({}));
          ok = res.ok && !body.error;
          if (!ok) error = body.error?.message ?? `HTTP ${res.status}`;
        } catch (e) { error = e instanceof Error ? e.message : String(e); }
        results.push({ screen: s.name, to, ok, error });
        await db.from('whatsapp_log').insert({ screen_id: s.id, to_number: to, ok, error: error ?? null, sent_by: me.user.id });
      }
    }
    const sent = results.filter((r) => r.ok).length;
    return json({ ok: sent > 0, sent, failed: results.length - sent, results });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
