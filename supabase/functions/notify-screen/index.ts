// notify-screen: sends a WhatsApp message about a screen to the contact of its screen group,
// e.g. "new content was sent and this screen has no connection". Admins only.
// POST { screen_id } -> { ok: true, phone } or { error, message? }
//   error "not_configured": the WhatsApp secrets are missing (the admin page then offers a
//   wa.me link instead); "no_contact": the screen's group has no phone.
//
// Uses the WhatsApp Cloud API (Meta). A message a business starts must use a template that
// Meta approved in advance. Secrets (Supabase > Edge Functions > Secrets):
//   WHATSAPP_TOKEN            access token of the WhatsApp Business account
//   WHATSAPP_PHONE_NUMBER_ID  the sending number's id
//   WHATSAPP_TEMPLATE         the approved template's name, with 3 body parameters:
//                             {{1}} screen name, {{2}} playlist, {{3}} last report
//   WHATSAPP_TEMPLATE_LANG    optional, default "he"
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const UUID = /^[0-9a-f-]{36}$/i;
// WhatsApp wants the number with its country code and digits only. A local Israeli number
// (05x...) gets 972.
const toWa = (p: string) => {
  const d = p.replace(/\D/g, '');
  return d.startsWith('0') ? '972' + d.slice(1) : d;
};
const when = (iso: string | null) => (iso
  ? new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
  : 'אף פעם');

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

    const b = await req.json();
    if (typeof b.screen_id !== 'string' || !UUID.test(b.screen_id)) return json({ error: 'screen_id חסר' }, 400);
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: s, error } = await admin.from('screens')
      .select('id,name,last_seen,group:groups(name),site:sites(name,contact_phone)').eq('id', b.screen_id).maybeSingle();
    if (error) throw error;
    if (!s) return json({ error: 'המסך לא נמצא' }, 404);
    const site = s.site as { name: string; contact_phone: string | null } | null;
    const phone = site?.contact_phone;
    if (!phone) return json({ error: 'no_contact', message: 'לקבוצה של המסך אין טלפון לאיש קשר' }, 400);

    const token = Deno.env.get('WHATSAPP_TOKEN'), numberId = Deno.env.get('WHATSAPP_PHONE_NUMBER_ID'), template = Deno.env.get('WHATSAPP_TEMPLATE');
    if (!token || !numberId || !template) return json({ error: 'not_configured', message: 'שליחת וואטסאפ מהשרת עוד לא מוגדרת', phone: toWa(phone) }, 400);

    const params = [s.name, (s.group as { name: string } | null)?.name ?? '—', when(s.last_seen)];
    const res = await fetch(`https://graph.facebook.com/v21.0/${numberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: toWa(phone),
        type: 'template',
        template: {
          name: template,
          language: { code: Deno.env.get('WHATSAPP_TEMPLATE_LANG') || 'he' },
          components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
        },
      }),
    });
    const out = await res.text();
    const ok = res.ok;
    await admin.from('whatsapp_log').insert({ screen_id: s.id, phone: toWa(phone), sent_by: me.user.id, ok, error: ok ? null : out.slice(0, 500) });
    if (!ok) return json({ error: 'השליחה נכשלה: ' + out.slice(0, 200) }, 502);
    return json({ ok: true, phone: toWa(phone) });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
