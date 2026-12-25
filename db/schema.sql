-- Screen rotation system: database schema for Supabase.
-- Paste the whole file into Supabase > SQL Editor > New query > Run.
-- Safe to run again: it only creates what is missing.

-- ---------- tables ----------

-- A group = a playlist ("רשימת ניגון"): screens of one size that play the same loop in sync.
create table if not exists public.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slot_seconds int not null default 10 check (slot_seconds between 2 and 300), -- default play time of an image
  fit text not null default 'contain' check (fit in ('contain', 'cover', 'fill')),
  notes text,
  created_at timestamptz not null default now()
);

-- A screen = one NovaStar player. It opens the player URL with its secret key.
create table if not exists public.screens (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  name text not null,
  width int,
  height int,
  vnnox_name text,
  player_key text not null unique default replace(gen_random_uuid()::text, '-', ''),
  notes text,
  last_seen timestamptz,
  last_status jsonb,
  created_at timestamptz not null default now()
);

-- A slot = one place in the group's loop, usually sold to one advertiser.
-- It holds one or more creatives that take turns (rotation). Each appearance lasts as long
-- as the creative chosen for it (see creatives.play_seconds).
create table if not exists public.slots (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  position int not null default 1,
  label text,
  rotation text not null default 'equal' check (rotation in ('equal', 'weighted')),
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

-- A creative = one image or video in a slot, with its own dates and weight.
create table if not exists public.creatives (
  id uuid primary key default gen_random_uuid(),
  slot_id uuid not null references public.slots(id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('image', 'video')),
  file_path text not null,         -- path inside the "media" storage bucket
  poster_path text,                -- first frame of a video (jpg), shown while it loads
  width int,
  height int,
  duration numeric,                -- seconds (videos)
  size_bytes bigint,
  start_date date,                 -- null = from now
  end_date date,                   -- null = no end
  weight int not null default 1 check (weight between 1 and 100),
  enabled boolean not null default true,
  play_seconds numeric check (play_seconds is null or play_seconds between 1 and 600),
                                   -- how long it stays on screen; null = image: the group default
                                   -- (10s), video: its full length. A shorter time cuts the video.
  created_at timestamptz not null default now()
);

create index if not exists screens_group_idx on public.screens(group_id);
create index if not exists slots_group_idx on public.slots(group_id, position);
create index if not exists creatives_slot_idx on public.creatives(slot_id);

-- ---------- access rules ----------
-- Logged-in users (the system operators) can do everything.
-- Anonymous visitors (the players) can't read tables at all; they only call the
-- two player functions below, which check the screen's secret key.

alter table public.groups enable row level security;
alter table public.screens enable row level security;
alter table public.slots enable row level security;
alter table public.creatives enable row level security;

do $$
declare t text;
begin
  foreach t in array array['groups', 'screens', 'slots', 'creatives'] loop
    -- (v3 below replaces these with admin / sales-manager rules: don't bring them back)
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname in ('operators_all', 'admin_all')) then
      execute format('create policy operators_all on public.%I for all to authenticated using (true) with check (true)', t);
    end if;
  end loop;
end $$;

-- ---------- player functions ----------

-- The full schedule for one screen. The player calls this every minute and keeps a copy
-- for offline use. Creatives that ended before yesterday are left out.
-- "version" is a hash of the schedule. A player that sends the version it has gets back only
-- {"unchanged": true, "version", "server_time"} when nothing changed (saves traffic; the clock
-- is still corrected). The hash covers the content itself, so a creative that ends with the
-- day also changes it. Players that send no version get the full schedule every time.
drop function if exists public.player_schedule(text);  -- before the version: one function, not two
create or replace function public.player_schedule(p_key text, p_version text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.screens;
  g public.groups;
  result jsonb;
  ver text;
begin
  select * into s from public.screens where player_key = p_key;
  if not found then
    return jsonb_build_object('error', 'unknown screen',
      'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
  end if;
  select * into g from public.groups where id = s.group_id;
  if not found then  -- v12: no playlist. The player goes on with what it has.
    return jsonb_build_object('error', 'screen has no playlist',
      'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
  end if;

  select jsonb_build_object(
    'screen', jsonb_build_object('id', s.id, 'name', s.name, 'width', s.width, 'height', s.height),
    'group', jsonb_build_object('id', g.id, 'name', g.name, 'slot_seconds', g.slot_seconds, 'fit', g.fit),
    'slots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', sl.id,
        'position', sl.position,
        'label', sl.label,
        'rotation', sl.rotation,
        'creatives', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', c.id,
            'name', c.name,
            'kind', c.kind,
            'file', c.file_path,
            'poster', c.poster_path,
            'duration', c.duration,
            'start', c.start_date,
            'end', c.end_date,
            'start_time', to_char(c.start_time, 'HH24:MI'),  -- v8: on from start date + time
            'end_time', to_char(c.end_time, 'HH24:MI'),      -- to the end of end date + time's minute
            'weight', c.weight,
            'exclusive', c.exclusive,  -- v7: on its dates only exclusive creatives play
            'seconds', greatest(1, coalesce(c.play_seconds,
                         case when c.kind = 'video' and c.duration > 0 then c.duration else g.slot_seconds end))
          ) order by c.created_at, c.id)
          from public.creatives c
          where c.slot_id = sl.id and c.enabled
            and (c.end_date is null or c.end_date >= current_date - 1)
        ), '[]'::jsonb)
      ) order by sl.position, sl.created_at, sl.id)
      from public.slots sl
      where sl.group_id = g.id and sl.enabled
    ), '[]'::jsonb)
  ) into result;
  ver := md5(result::text);
  if p_version is not null and p_version = ver then
    return jsonb_build_object('unchanged', true, 'version', ver,
      'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
  end if;
  return result || jsonb_build_object('version', ver,
    'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
end $$;

-- Heartbeat: the player reports what it is doing (PRD V0.16: no proof of play).
-- p_plays is still accepted, and ignored, so players from before p1.12 keep working.
create or replace function public.player_heartbeat(p_key text, p_status jsonb, p_plays jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  sid uuid;
begin
  select id into sid from public.screens where player_key = p_key;
  if sid is null then
    return jsonb_build_object('error', 'unknown screen');
  end if;
  update public.screens set last_seen = now(), last_status = p_status - 'plays_lost' - 'pending_plays' where id = sid;
  return jsonb_build_object('ok', true,
    'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
end $$;

revoke all on function public.player_schedule(text, text) from public;
revoke all on function public.player_heartbeat(text, jsonb, jsonb) from public;
grant execute on function public.player_schedule(text, text) to anon, authenticated;
grant execute on function public.player_heartbeat(text, jsonb, jsonb) to anon, authenticated;

-- ---------- media storage ----------
-- Public bucket: players download files by URL (the file names are random).
-- Only logged-in operators can upload or delete.

insert into storage.buckets (id, name, public)
values ('media', 'media', true)
on conflict (id) do nothing;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'media_operators_insert') then
    create policy media_operators_insert on storage.objects for insert to authenticated with check (bucket_id = 'media');
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'media_operators_update') then
    create policy media_operators_update on storage.objects for update to authenticated using (bucket_id = 'media');
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'media_operators_delete') then
    create policy media_operators_delete on storage.objects for delete to authenticated using (bucket_id = 'media');
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'media_operators_select') then
    create policy media_operators_select on storage.objects for select to authenticated using (bucket_id = 'media');
  end if;
end $$;

-- =====================================================================================
-- v2 (PRD v0.3): playlists with a fixed screen size, and a graphics bank.
-- "group" in the tables = "רשימת ניגון" (playlist) in the admin pages.
-- Safe to run on a database that already has v1: it only adds, and keeps older admin pages
-- and players working.
-- =====================================================================================

-- Every playlist has one screen size (all its screens are that size). Required in the
-- admin pages; older playlists get the size of their first screen.
alter table public.groups add column if not exists width int check (width is null or width between 1 and 20000);
alter table public.groups add column if not exists height int check (height is null or height between 1 and 20000);
alter table public.groups alter column fit set default 'fill';  -- graphics of another size are stretched to the screen
update public.groups g set width = s.width, height = s.height
from (select distinct on (group_id) group_id, width, height from public.screens
      where width is not null and height is not null order by group_id, created_at) s
where g.id = s.group_id and g.width is null;

-- The graphics bank: every uploaded file, once, even when it plays in many slots.
create table if not exists public.media (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('image', 'video')),
  file_path text not null unique,  -- path inside the "media" storage bucket
  poster_path text,                -- first frame of a video (jpg)
  width int,
  height int,
  duration numeric,
  size_bytes bigint,
  created_at timestamptz not null default now()  -- upload date
);
create index if not exists media_created_idx on public.media(created_at);

alter table public.media enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'media' and policyname = 'operators_all') then
    create policy operators_all on public.media for all to authenticated using (true) with check (true);
  end if;
end $$;

-- A creative points at a bank file. Deleting the file from the bank deletes its creatives.
-- The creative keeps a copy of the file fields (file_path, poster_path, size...), kept in step
-- by the triggers below, so player_schedule did not need to change.
alter table public.creatives add column if not exists media_id uuid references public.media(id) on delete cascade;
create index if not exists creatives_media_idx on public.creatives(media_id);

-- Files uploaded before the bank existed go into it, once each.
insert into public.media (name, kind, file_path, poster_path, width, height, duration, size_bytes, created_at)
select distinct on (file_path) name, kind, file_path, poster_path, width, height, duration, size_bytes, created_at
from public.creatives where media_id is null
order by file_path, created_at
on conflict (file_path) do nothing;
update public.creatives c set media_id = m.id
from public.media m where c.media_id is null and m.file_path = c.file_path;

-- New creative: with media_id, copy the file fields from the bank; without it (older admin
-- pages), put its file in the bank.
create or replace function public.creatives_link_media()
returns trigger language plpgsql set search_path = public as $$
declare m public.media;
begin
  if new.media_id is not null then
    select * into m from public.media where id = new.media_id;
    if not found then raise exception 'graphic % is not in the bank', new.media_id; end if;
    new.kind := m.kind; new.file_path := m.file_path; new.poster_path := m.poster_path;
    new.width := m.width; new.height := m.height; new.duration := m.duration; new.size_bytes := m.size_bytes;
  elsif new.file_path is not null then
    insert into public.media (name, kind, file_path, poster_path, width, height, duration, size_bytes)
    values (new.name, new.kind, new.file_path, new.poster_path, new.width, new.height, new.duration, new.size_bytes)
    on conflict (file_path) do update set file_path = excluded.file_path
    returning id into new.media_id;
  end if;
  return new;
end $$;
drop trigger if exists creatives_link_media on public.creatives;
create trigger creatives_link_media before insert on public.creatives
for each row execute function public.creatives_link_media();

-- A bank file changed (e.g. a video was compressed): every creative that uses it follows.
create or replace function public.media_sync_creatives()
returns trigger language plpgsql set search_path = public as $$
begin
  update public.creatives set kind = new.kind, file_path = new.file_path, poster_path = new.poster_path,
    width = new.width, height = new.height, duration = new.duration, size_bytes = new.size_bytes
  where media_id = new.id;
  return new;
end $$;
drop trigger if exists media_sync_creatives on public.media;
create trigger media_sync_creatives after update of kind, file_path, poster_path, width, height, duration, size_bytes
on public.media for each row execute function public.media_sync_creatives();

-- =====================================================================================
-- v3 (PRD v0.3 §4.0): users and permissions.
-- admin = מנהל מערכת: sees and changes everything.
-- sales = מנהל לקוח: only reads the playlists assigned to them (for the "מה מתנגן" page).
-- Users are created only by an admin, through the admin-users Edge Function
-- (supabase/functions/admin-users). Self sign-up stays off.
-- =====================================================================================

create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  name text not null default '',
  login text,                       -- user name or email, as the admin typed it
  role text not null default 'sales' check (role in ('admin', 'sales')),
  blocked boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists public.profile_groups (
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  primary key (user_id, group_id)
);

-- Users that existed before v3 are the system admins.
insert into public.profiles (user_id, name, login, role)
select id, coalesce(email, ''), email, 'admin' from auth.users
on conflict (user_id) do nothing;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where user_id = auth.uid() and role = 'admin' and not blocked)
$$;
-- Playlists the signed-in user may see.
create or replace function public.my_group_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select pg.group_id from public.profile_groups pg join public.profiles p on p.user_id = pg.user_id
  where pg.user_id = auth.uid() and not p.blocked
$$;
revoke all on function public.is_admin() from public;
revoke all on function public.my_group_ids() from public;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.my_group_ids() to authenticated;

alter table public.profiles enable row level security;
alter table public.profile_groups enable row level security;

do $$
declare t text;
begin
  -- admins: everything, on every table
  foreach t in array array['groups', 'screens', 'slots', 'creatives', 'media', 'profiles', 'profile_groups'] loop
    execute format('drop policy if exists operators_all on public.%I', t);
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
  -- sales managers: read only, and only their playlists
  drop policy if exists sales_read on public.groups;
  create policy sales_read on public.groups for select to authenticated using (id in (select public.my_group_ids()));
  drop policy if exists sales_read on public.slots;
  create policy sales_read on public.slots for select to authenticated using (group_id in (select public.my_group_ids()));
  drop policy if exists sales_read on public.creatives;
  create policy sales_read on public.creatives for select to authenticated
    using (slot_id in (select id from public.slots where group_id in (select public.my_group_ids())));
  -- everyone reads their own profile and assignments (to know their role)
  drop policy if exists self_read on public.profiles;
  create policy self_read on public.profiles for select to authenticated using (user_id = auth.uid());
  drop policy if exists self_read on public.profile_groups;
  create policy self_read on public.profile_groups for select to authenticated using (user_id = auth.uid());
end $$;

-- Only admins may upload or delete files.
drop policy if exists media_operators_insert on storage.objects;
drop policy if exists media_operators_update on storage.objects;
drop policy if exists media_operators_delete on storage.objects;
drop policy if exists media_operators_select on storage.objects;
create policy media_operators_insert on storage.objects for insert to authenticated with check (bucket_id = 'media' and public.is_admin());
create policy media_operators_update on storage.objects for update to authenticated using (bucket_id = 'media' and public.is_admin());
create policy media_operators_delete on storage.objects for delete to authenticated using (bucket_id = 'media' and public.is_admin());
create policy media_operators_select on storage.objects for select to authenticated using (bucket_id = 'media' and public.is_admin());

-- v4 (PRD v0.6) kept proof of play (a row per play) and counted black-screen gaps. PRD V0.16
-- removed it: nobody reads it, and at 285 screens it would be about 15GB. Drop what earlier
-- runs of this file created.
create extension if not exists pg_cron with schema pg_catalog;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'prune-plays') then
    perform cron.unschedule('prune-plays');
  end if;
end $$;
drop function if exists public.screen_gaps(int, numeric);
drop function if exists public.prune_plays(int);
drop table if exists public.plays_daily;
drop table if exists public.play_losses;
drop table if exists public.plays;

-- v5 (PRD v0.6 §4.1.4, issue #22): alert settings and outage detection. Sending (WhatsApp,
-- daily email) is separate (issues #23, #24); it reads these tables.

-- One row of settings, edited by admins in the admin pages ("התראות").
create table if not exists public.alert_settings (
  id int primary key default 1 check (id = 1),
  offline_hours numeric not null default 3 check (offline_hours > 0 and offline_hours <= 720),
  whatsapp_numbers text[] not null default '{}',
  whatsapp_text text not null default 'המסך {screen} ברשימת הניגון {playlist} לא מדווח מאז {last_seen}',
  email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  email_time time not null default '08:00',  -- Israel time
  updated_at timestamptz not null default now()
);
insert into public.alert_settings (id) values (1) on conflict (id) do nothing;

-- An outage = one stretch in which a screen did not report for offline_hours or more.
-- One row per stretch, so an alert is sent once and not again for the same outage.
create table if not exists public.screen_outages (
  id bigserial primary key,
  screen_id uuid not null references public.screens(id) on delete cascade,
  since timestamptz not null,          -- the screen's last report before it went quiet
  opened_at timestamptz not null default now(),
  whatsapp_sent_at timestamptz,        -- set by the WhatsApp sender (#23)
  closed_at timestamptz                -- set when the screen reports again; no message then
);
create unique index if not exists screen_outages_open_idx on public.screen_outages(screen_id) where closed_at is null;
create index if not exists screen_outages_opened_idx on public.screen_outages(opened_at);

alter table public.alert_settings enable row level security;
alter table public.screen_outages enable row level security;
do $$
declare t text;
begin
  foreach t in array array['alert_settings', 'screen_outages'] loop
    execute format('drop policy if exists admin_read on public.%I', t);
    execute format('create policy admin_read on public.%I for select to authenticated using (public.is_admin())', t);
  end loop;
end $$;
-- Nobody writes these tables directly: settings go through save_alert_settings (admins only,
-- with a clear permission error for anyone else), outages through check_outages (the server).
revoke insert, update, delete on public.alert_settings, public.screen_outages from anon, authenticated;

create or replace function public.save_alert_settings(
  p_offline_hours numeric, p_whatsapp_numbers text[], p_whatsapp_text text, p_email text, p_email_time time)
returns public.alert_settings
language plpgsql
security definer
set search_path = public
as $$
declare r public.alert_settings;
begin
  if not public.is_admin() then
    raise exception 'permission denied: only a system admin can change alert settings' using errcode = '42501';
  end if;
  if exists (select 1 from unnest(coalesce(p_whatsapp_numbers, '{}')) n where n !~ '^\+?[0-9]{8,15}$') then
    raise exception 'phone numbers: digits only, 8 to 15, optionally starting with +' using errcode = '22023';
  end if;
  update public.alert_settings set
    offline_hours = p_offline_hours,
    whatsapp_numbers = coalesce(p_whatsapp_numbers, '{}'),
    whatsapp_text = coalesce(nullif(trim(p_whatsapp_text), ''), whatsapp_text),
    email = nullif(trim(p_email), ''),
    email_time = coalesce(p_email_time, '08:00'),
    updated_at = now()
  where id = 1
  returning * into r;
  return r;
end $$;
revoke all on function public.save_alert_settings(numeric, text[], text, text, time) from public, anon;
grant execute on function public.save_alert_settings(numeric, text[], text, text, time) to authenticated;

-- Every 5 minutes: close the outages of screens that reported again, and open one for each
-- screen that has not reported for offline_hours. Screens run 24/7, so night counts too.
-- A screen that never reported (no last_seen) is not an outage.
create or replace function public.check_outages()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  hrs numeric;
  n int;
begin
  select offline_hours into hrs from public.alert_settings where id = 1;
  update public.screen_outages o set closed_at = now()
  from public.screens s
  where o.screen_id = s.id and o.closed_at is null and s.last_seen > o.since;
  insert into public.screen_outages (screen_id, since)
  select s.id, s.last_seen from public.screens s
  where s.last_seen is not null
    and s.last_seen < now() - make_interval(secs => (coalesce(hrs, 3) * 3600)::double precision)
    and not exists (select 1 from public.screen_outages o where o.screen_id = s.id and o.closed_at is null)
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.check_outages() from public, anon, authenticated;

select cron.schedule('check-outages', '*/5 * * * *', 'select public.check_outages()');

-- =====================================================================================
-- v6 (PRD V0.8-V0.15): a file made for each playlist size, shared assignments, and a screen
-- size that must match its playlist.
-- =====================================================================================

-- A file made from a bank graphic for one playlist size and fit: images drawn at exactly the
-- playlist's size; videos in the playlist's shape and size, H.264, up to 30 fps, no sound (see
-- quality in v13). Playlists of the same size and fit share it.
-- The bank keeps the original (media.file_path); the screens play the variant.
create table if not exists public.media_variants (
  id uuid primary key default gen_random_uuid(),
  media_id uuid not null references public.media(id) on delete cascade,
  width int not null,               -- the playlist size it was made for
  height int not null,
  fit text not null check (fit in ('contain', 'cover', 'fill')),
  file_path text not null unique,   -- in the "media" bucket (may be the original, for an image of exactly that size)
  poster_path text,
  file_width int,                   -- the file's own size (a video can be smaller than the playlist)
  file_height int,
  duration numeric,
  size_bytes bigint,
  created_at timestamptz not null default now(),
  unique (media_id, width, height, fit)
);
alter table public.media_variants enable row level security;
drop policy if exists admin_all on public.media_variants;
create policy admin_all on public.media_variants for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- variant_id: the file the screens play (null = the bank original, as before v6).
-- link_id: a shared assignment ("שיבוץ משותף"), made from the bank to several playlists at once.
-- Its creatives share dates, play time and weight. Null = independent.
alter table public.creatives add column if not exists variant_id uuid references public.media_variants(id) on delete set null;
alter table public.creatives add column if not exists link_id uuid;
create index if not exists creatives_variant_idx on public.creatives(variant_id);
create index if not exists creatives_link_idx on public.creatives(link_id) where link_id is not null;

-- New creative, or another file for it: copy the file fields from the variant, else from the bank.
create or replace function public.creatives_link_media()
returns trigger language plpgsql set search_path = public as $$
declare m public.media; v public.media_variants;
begin
  if tg_op = 'UPDATE' and new.variant_id is not distinct from old.variant_id and new.media_id is not distinct from old.media_id then
    return new;
  end if;
  if new.variant_id is not null then
    select * into v from public.media_variants where id = new.variant_id;
    if not found then raise exception 'file variant % does not exist', new.variant_id; end if;
    if new.media_id is null then new.media_id := v.media_id; end if;
    if v.media_id <> new.media_id then raise exception 'the variant belongs to another graphic'; end if;
    select * into m from public.media where id = new.media_id;
    new.kind := m.kind; new.file_path := v.file_path; new.poster_path := coalesce(v.poster_path, m.poster_path);
    new.width := coalesce(v.file_width, v.width); new.height := coalesce(v.file_height, v.height);
    new.duration := coalesce(v.duration, m.duration); new.size_bytes := v.size_bytes;
  elsif new.media_id is not null then
    select * into m from public.media where id = new.media_id;
    if not found then raise exception 'graphic % is not in the bank', new.media_id; end if;
    new.kind := m.kind; new.file_path := m.file_path; new.poster_path := m.poster_path;
    new.width := m.width; new.height := m.height; new.duration := m.duration; new.size_bytes := m.size_bytes;
  elsif tg_op = 'INSERT' and new.file_path is not null then
    insert into public.media (name, kind, file_path, poster_path, width, height, duration, size_bytes)
    values (new.name, new.kind, new.file_path, new.poster_path, new.width, new.height, new.duration, new.size_bytes)
    on conflict (file_path) do update set file_path = excluded.file_path
    returning id into new.media_id;
  end if;
  return new;
end $$;
drop trigger if exists creatives_link_media on public.creatives;
create trigger creatives_link_media before insert or update of variant_id, media_id on public.creatives
for each row execute function public.creatives_link_media();

-- A bank file changed: only creatives that still play the original follow it.
create or replace function public.media_sync_creatives()
returns trigger language plpgsql set search_path = public as $$
begin
  update public.creatives set kind = new.kind, file_path = new.file_path, poster_path = new.poster_path,
    width = new.width, height = new.height, duration = new.duration, size_bytes = new.size_bytes
  where media_id = new.id and variant_id is null;
  return new;
end $$;

-- Shared assignment: a change of dates, play time or weight in one playlist goes to all of them.
-- (Enabled and removal stay per creative; the admin pages remove all of a shared one together.)
alter table public.creatives add column if not exists exclusive boolean not null default false; -- v7, see below
alter table public.creatives add column if not exists start_time time not null default '00:00'; -- v8, see below
alter table public.creatives add column if not exists end_time time not null default '23:59';
create or replace function public.creatives_sync_link()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.link_id is not null and pg_trigger_depth() = 1
     and (new.start_date, new.end_date, new.play_seconds, new.weight, new.exclusive, new.start_time, new.end_time)
         is distinct from (old.start_date, old.end_date, old.play_seconds, old.weight, old.exclusive, old.start_time, old.end_time) then
    update public.creatives set start_date = new.start_date, end_date = new.end_date,
      play_seconds = new.play_seconds, weight = new.weight, exclusive = new.exclusive,
      start_time = new.start_time, end_time = new.end_time
    where link_id = new.link_id and id <> new.id;
  end if;
  return null;
end $$;
drop trigger if exists creatives_sync_link on public.creatives;
create trigger creatives_sync_link after update of start_date, end_date, play_seconds, weight, exclusive, start_time, end_time on public.creatives
for each row execute function public.creatives_sync_link();

-- A screen has its playlist's size. A screen of another size can't be added to a playlist or
-- moved into one; with no size given it gets the playlist's. (Screens saved before v6 keep
-- their size until they are edited.)
create or replace function public.screens_check_size()
returns trigger language plpgsql set search_path = public as $$
declare g public.groups;
begin
  select * into g from public.groups where id = new.group_id;
  if g.width is null or g.height is null then return new; end if;
  if new.width is null or new.height is null then
    new.width := g.width; new.height := g.height;
  elsif new.width <> g.width or new.height <> g.height then
    if tg_op = 'INSERT' or new.group_id is distinct from old.group_id
       or new.width is distinct from old.width or new.height is distinct from old.height then
      raise exception 'הרשימה מוגדרת ל-%x%. למסך בגודל אחר צריך רשימה אחרת', g.width, g.height using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists screens_check_size on public.screens;
create trigger screens_check_size before insert or update on public.screens
for each row execute function public.screens_check_size();

-- A playlist that changes size takes its screens with it.
create or replace function public.groups_resize_screens()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.width is not null and new.height is not null then
    update public.screens set width = new.width, height = new.height
    where group_id = new.id and (width is distinct from new.width or height is distinct from new.height);
  end if;
  return null;
end $$;
drop trigger if exists groups_resize_screens on public.groups;
create trigger groups_resize_screens after update of width, height on public.groups
for each row execute function public.groups_resize_screens();

-- =====================================================================================
-- v7 (PRD V0.17): exclusive creatives, screen status from the Vnnox API, WhatsApp sending.
-- =====================================================================================

-- While creatives marked exclusive ("בלעדי") are on, in any slot, only they play on the screens of
-- the playlist (PRD V0.32; before that, only their own slot); the rest comes back when their dates
-- are over. An end date is needed, so they can't take a screen for good.
alter table public.creatives add column if not exists exclusive boolean not null default false;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'creatives_exclusive_end') then
    alter table public.creatives add constraint creatives_exclusive_end check (not exclusive or end_date is not null);
  end if;
end $$;

-- Screen status from the Vnnox OpenAPI (Edge Function vnnox-status), by the player's serial
-- number as Vnnox shows it. A screen with no vnnox_sn keeps using our player's heartbeat.
alter table public.screens add column if not exists vnnox_sn text;
alter table public.screens add column if not exists vnnox_online boolean;          -- last answer from Vnnox
alter table public.screens add column if not exists vnnox_last_online timestamptz; -- when Vnnox last saw it online
alter table public.screens add column if not exists vnnox_checked_at timestamptz;  -- when we last asked Vnnox
create unique index if not exists screens_vnnox_sn_idx on public.screens(vnnox_sn) where vnnox_sn is not null;

-- When the screen was last known to be connected: from Vnnox when we have its answer,
-- otherwise from our player's heartbeat.
create or replace function public.screen_last_ok(s public.screens)
returns timestamptz language sql stable as $$
  select case
    when s.vnnox_checked_at is not null and s.vnnox_online then s.vnnox_checked_at
    when s.vnnox_checked_at is not null then coalesce(s.vnnox_last_online, s.last_seen)
    else s.last_seen end;
$$;

-- Outages use the same rule (replaces the v5 version above).
create or replace function public.check_outages()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  hrs numeric;
  n int;
begin
  select offline_hours into hrs from public.alert_settings where id = 1;
  update public.screen_outages o set closed_at = now()
  from public.screens s
  where o.screen_id = s.id and o.closed_at is null and public.screen_last_ok(s) > o.since;
  insert into public.screen_outages (screen_id, since)
  select s.id, public.screen_last_ok(s) from public.screens s
  where public.screen_last_ok(s) is not null
    and public.screen_last_ok(s) < now() - make_interval(secs => (coalesce(hrs, 3) * 3600)::double precision)
    and not exists (select 1 from public.screen_outages o where o.screen_id = s.id and o.closed_at is null)
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.check_outages() from public, anon, authenticated;

-- WhatsApp Business (Meta Cloud API) needs a message template approved by Meta for a message
-- the business starts. Its body has 3 variables: {{1}} screen, {{2}} playlist, {{3}} since when.
alter table public.alert_settings add column if not exists whatsapp_template text;
alter table public.alert_settings add column if not exists whatsapp_lang text not null default 'he';

create or replace function public.save_whatsapp_template(p_template text, p_lang text)
returns public.alert_settings
language plpgsql
security definer
set search_path = public
as $$
declare r public.alert_settings;
begin
  if not public.is_admin() then
    raise exception 'permission denied: only a system admin can change alert settings' using errcode = '42501';
  end if;
  if nullif(trim(p_template), '') is not null and trim(p_template) !~ '^[a-z0-9_]{1,512}$' then
    raise exception 'template name: lowercase letters, digits and _ only, as in WhatsApp Manager' using errcode = '22023';
  end if;
  update public.alert_settings set
    whatsapp_template = nullif(trim(p_template), ''),
    whatsapp_lang = coalesce(nullif(trim(p_lang), ''), 'he'),
    updated_at = now()
  where id = 1
  returning * into r;
  return r;
end $$;
revoke all on function public.save_whatsapp_template(text, text) from public, anon;
grant execute on function public.save_whatsapp_template(text, text) to authenticated;

-- Every WhatsApp message the system sent, or tried to (Edge Function whatsapp-send).
create table if not exists public.whatsapp_log (
  id bigserial primary key,
  sent_at timestamptz not null default now(),
  screen_id uuid references public.screens(id) on delete cascade,
  to_number text not null,
  ok boolean not null,
  error text,
  sent_by uuid
);
create index if not exists whatsapp_log_screen_idx on public.whatsapp_log(screen_id, sent_at desc);
alter table public.whatsapp_log enable row level security;
drop policy if exists admin_read on public.whatsapp_log;
create policy admin_read on public.whatsapp_log for select to authenticated using (public.is_admin());
revoke insert, update, delete on public.whatsapp_log from anon, authenticated;

-- =====================================================================================
-- v8 (PRD V0.18): a start time and an end time for each creative (Israel time).
-- =====================================================================================
-- A creative is on from start_date at start_time to end_date at end_time, to the end of that
-- minute. Defaults 00:00 and 23:59 = whole days, as before. With no date the time is not used.
alter table public.creatives add column if not exists start_time time not null default '00:00';
alter table public.creatives add column if not exists end_time time not null default '23:59';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'creatives_time_order') then
    alter table public.creatives add constraint creatives_time_order
      check (start_date is null or end_date is null or end_date > start_date or (end_date = start_date and end_time >= start_time));
  end if;
end $$;

-- =====================================================================================
-- v9 (PRD V0.22): live playlists. A live playlist plays on its screens as a native Vnnox
-- program, and every change in it reaches all its screens by itself (Edge Function vnnox-publish).
-- =====================================================================================

-- live is switched on once for each playlist, in the admin pages. From then on the server
-- compares, every minute, what the playlist should play now with what each of its screens got.
alter table public.groups add column if not exists live boolean not null default false;
alter table public.groups add column if not exists live_key text;          -- the change seen in the last check; sent when the next check sees the same
alter table public.groups add column if not exists live_problem text;      -- why the last change was not sent
alter table public.groups add column if not exists live_lock timestamptz;  -- a check is running since

-- One row for each version of a playlist that was sent to screens.
create table if not exists public.vnnox_publications (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_at timestamptz not null default now(),
  pages_key text not null,              -- hash of the program: tells what each screen has
  pages int not null,
  token text not null default replace(gen_random_uuid()::text, '-', '')  -- in the address Vnnox reports to
);
create index if not exists vnnox_publications_group_idx on public.vnnox_publications(group_id, created_at desc);
alter table public.vnnox_publications enable row level security;
drop policy if exists admin_read on public.vnnox_publications;
create policy admin_read on public.vnnox_publications for select to authenticated using (public.is_admin());
revoke insert, update, delete on public.vnnox_publications from anon, authenticated;

-- What each screen last got. waiting = the player has no connection, and the server sends it
-- again when it is back; sent; downloading (publish_progress 0-1); done = everything arrived
-- and the player plays it; failed (publish_error).
alter table public.screens add column if not exists vnnox_player_id text;
alter table public.screens add column if not exists publish_id uuid references public.vnnox_publications(id) on delete set null;
alter table public.screens add column if not exists publish_state text check (publish_state in ('waiting', 'sent', 'downloading', 'done', 'failed'));
alter table public.screens add column if not exists publish_progress numeric;
alter table public.screens add column if not exists publish_error text;
alter table public.screens add column if not exists publish_at timestamptz;
create index if not exists screens_publish_idx on public.screens(publish_id) where publish_id is not null;
-- A picture of what the screen shows, on request. Vnnox keeps it for 2 hours.
alter table public.screens add column if not exists shot_url text;
alter table public.screens add column if not exists shot_at timestamptz;
alter table public.screens add column if not exists shot_token text;

-- Size and MD5 of the files, which Vnnox asks for with every program. A path never gets
-- other content, so each file is read once.
create table if not exists public.vnnox_files (
  file_path text primary key,
  md5 text not null,
  size_bytes bigint not null
);
alter table public.vnnox_files enable row level security;
revoke all on public.vnnox_files from anon, authenticated;

-- The key the scheduled job (SETUP.md) sends to vnnox-publish. Made here, kept in Vault.
create extension if not exists supabase_vault with schema vault;
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'vnnox_cron_key') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'vnnox_cron_key');
  end if;
end $$;
create or replace function public.vnnox_cron_key()
returns text language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'vnnox_cron_key';
$$;
revoke all on function public.vnnox_cron_key() from public, anon, authenticated;
grant execute on function public.vnnox_cron_key() to service_role;

-- Publications that no screen plays any more are kept for a month (vnnox-publish calls this).
create or replace function public.vnnox_prune()
returns void language sql security definer set search_path = '' as $$
  delete from public.vnnox_publications p
  where p.created_at < now() - interval '30 days'
    and not exists (select 1 from public.screens s where s.publish_id = p.id);
$$;
revoke all on function public.vnnox_prune() from public, anon, authenticated;
grant execute on function public.vnnox_prune() to service_role;

-- =====================================================================================
-- v10 (PRD V0.23): content that has not played for a month leaves the playlist by itself.
-- =====================================================================================
-- Switched on for each playlist. Only the creative goes; its file stays in the bank.
-- There is no record of what played (v4), so "not playing" is worked out from the settings:
-- the creative or its slot is switched off, or its end date passed. Content whose start is still
-- ahead, or that only waits for exclusive content in its slot, is not counted.
alter table public.groups add column if not exists auto_remove boolean not null default false;

-- When the creative last changed in a way that can start or stop it. Rows from before v10 get
-- the day v10 was installed: when they were switched off is not known, so their month starts there.
alter table public.creatives add column if not exists state_at timestamptz not null default now();

create or replace function public.creatives_state_at()
returns trigger language plpgsql set search_path = public as $$
begin
  if (new.enabled, new.start_date, new.start_time, new.end_date, new.end_time)
     is distinct from (old.enabled, old.start_date, old.start_time, old.end_date, old.end_time) then
    new.state_at := now();
  end if;
  return new;
end $$;
drop trigger if exists creatives_state_at on public.creatives;
create trigger creatives_state_at before update on public.creatives
for each row execute function public.creatives_state_at();

create or replace function public.slots_state_at()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.enabled is distinct from old.enabled then
    update public.creatives set state_at = now() where slot_id = new.id;
  end if;
  return null;
end $$;
drop trigger if exists slots_state_at on public.slots;
create trigger slots_state_at after update of enabled on public.slots
for each row execute function public.slots_state_at();

-- When a creative will have been off for a month; null = it plays now or is still to start.
-- The admin pages read it as a column of creatives (select=*,remove_at).
create or replace function public.remove_at(c public.creatives)
returns timestamptz language sql stable set search_path = public as $$
  select case
    when t.starts > now() then null
    when c.enabled and s.enabled and (t.ends is null or t.ends > now()) then null
    else greatest(c.state_at, t.starts, case when t.ends <= now() then t.ends end) + interval '1 month'
  end
  from public.slots s,
    lateral (select (c.start_date + c.start_time) at time zone 'Asia/Jerusalem' as starts,
                    (c.end_date + c.end_time + interval '1 minute') at time zone 'Asia/Jerusalem' as ends) t
  where s.id = c.slot_id
$$;
revoke all on function public.remove_at(public.creatives) from public, anon;
grant execute on function public.remove_at(public.creatives) to authenticated, service_role;

-- What was removed, shown in the playlist's page for a month.
create table if not exists public.auto_removals (
  id bigserial primary key,
  group_id uuid not null references public.groups(id) on delete cascade,
  name text not null,
  slot_label text,
  removed_at timestamptz not null default now()
);
create index if not exists auto_removals_group_idx on public.auto_removals(group_id, removed_at desc);
alter table public.auto_removals enable row level security;
drop policy if exists admin_read on public.auto_removals;
create policy admin_read on public.auto_removals for select to authenticated using (public.is_admin());
revoke insert, update, delete on public.auto_removals from anon, authenticated;

create or replace function public.remove_idle_creatives()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with gone as (
    delete from public.creatives c using public.slots s, public.groups g
    where s.id = c.slot_id and g.id = s.group_id and g.auto_remove and public.remove_at(c) <= now()
    returning g.id as group_id, c.name, s.label
  )
  insert into public.auto_removals (group_id, name, slot_label) select group_id, name, label from gone;
  get diagnostics n = row_count;
  delete from public.auto_removals where removed_at < now() - interval '1 month';
  return n;
end $$;
revoke all on function public.remove_idle_creatives() from public, anon, authenticated;

select cron.schedule('remove-idle-creatives', '20 * * * *', 'select public.remove_idle_creatives()');

-- =====================================================================================
-- v11 (PRD V0.25): a player that was deleted in Vnnox leaves its playlist by itself.
-- =====================================================================================
-- When the player was first not found in the full list of the Vnnox account. null = it is there.
alter table public.screens add column if not exists vnnox_missing_since timestamptz;
-- auto_removals also keeps the screens that were removed.
alter table public.auto_removals add column if not exists kind text not null default 'creative' check (kind in ('creative', 'screen'));

-- vnnox-status calls this with the serial numbers of every player of the account, and only when
-- the whole list arrived. A player with no connection is still in the list, so it stays.
-- A screen is deleted (like "ביטול שיוך" in the admin pages) when a second check, at least 4
-- minutes later, doesn't find its player either. When more than half of the screens disappear
-- together it is more likely a wrong key or a fault in Vnnox, so that waits a day.
create or replace function public.vnnox_remove_gone(p_sns text[])
returns int language plpgsql security definer set search_path = public as $$
declare n int; linked int; missing int;
begin
  if coalesce(cardinality(p_sns), 0) = 0 then return 0; end if;
  update public.screens s set vnnox_missing_since = case when x.gone then now() end
  from (select id, lower(btrim(vnnox_sn)) <> all (select lower(btrim(t)) from unnest(p_sns) t) as gone
        from public.screens where vnnox_sn is not null) x
  where x.id = s.id and x.gone = (s.vnnox_missing_since is null);
  select count(*), count(vnnox_missing_since) into linked, missing from public.screens where vnnox_sn is not null;
  with gone as (
    delete from public.screens
    where vnnox_sn is not null and vnnox_missing_since <= now()
      - case when missing > 3 and missing * 2 > linked then interval '1 day' else interval '4 minutes' end
    returning group_id, name
  ), log as (
    insert into public.auto_removals (group_id, name, kind)
    select group_id, name, 'screen' from gone where group_id is not null
  )
  select count(*) into n from gone;
  return n;
end $$;
revoke all on function public.vnnox_remove_gone(text[]) from public, anon, authenticated;
grant execute on function public.vnnox_remove_gone(text[]) to service_role;

-- =====================================================================================
-- v12 (PRD V0.26): deleting a playlist only unassigns its screens. They stay, with their
-- history, with no playlist (group_id null) until they are assigned to another one.
-- =====================================================================================
alter table public.screens alter column group_id drop not null;
alter table public.screens drop constraint if exists screens_group_id_fkey;
alter table public.screens add constraint screens_group_id_fkey
  foreign key (group_id) references public.groups(id) on delete set null;

-- =====================================================================================
-- v13 (PRD V0.30): videos in full quality, now that the players' own decoder plays them.
-- =====================================================================================
-- 1 = made before 24.12.2026 (videos: at most 1440x810, 25 fps, about 1.75 Mbps).
-- 2 = full quality (VARIANT_QUALITY in admin/compress.js). The admin pages offer to make the old
-- videos again. The old file keeps playing until then, also in other playlists that use it.
alter table public.media_variants add column if not exists quality int not null default 1;
alter table public.media_variants drop constraint if exists media_variants_media_id_width_height_fit_key;
alter table public.media_variants drop constraint if exists media_variants_size_quality_key;
alter table public.media_variants add constraint media_variants_size_quality_key unique (media_id, width, height, fit, quality);

-- =====================================================================================
-- v14 (PRD V0.31): clients ("ניהול סניפים"), folders in the graphics bank, and publishing a whole
-- folder to many playlists at once ("העלאה חכמה").
-- =====================================================================================

-- A client has screens, playlists and graphics. Deleting a client deletes none of them: they
-- stay in the system with no client.
create table if not exists public.clients (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  created_at timestamptz not null default now()
);
create unique index if not exists clients_name_idx on public.clients(lower(btrim(name)));

-- A folder of graphics in one client's bank. Deleting it leaves its graphics in the bank.
create table if not exists public.media_folders (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients(id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  created_at timestamptz not null default now()
);
create unique index if not exists media_folders_name_idx on public.media_folders(client_id, lower(btrim(name)));

alter table public.groups add column if not exists client_id uuid references public.clients(id) on delete set null;
alter table public.groups add column if not exists branch text;  -- שם הסניף
alter table public.groups add column if not exists region text;  -- אזור בארץ
alter table public.screens add column if not exists client_id uuid references public.clients(id) on delete set null;
alter table public.media add column if not exists client_id uuid references public.clients(id) on delete set null;
alter table public.media add column if not exists folder_id uuid references public.media_folders(id) on delete set null;
create index if not exists groups_client_idx on public.groups(client_id) where client_id is not null;
create index if not exists screens_client_idx on public.screens(client_id) where client_id is not null;
create index if not exists media_client_idx on public.media(client_id, folder_id) where client_id is not null;

alter table public.clients enable row level security;
alter table public.media_folders enable row level security;
drop policy if exists admin_all on public.clients;
create policy admin_all on public.clients for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists admin_all on public.media_folders;
create policy admin_all on public.media_folders for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- A screen in a client's playlist is that client's screen. With no playlist (or one with no
-- client) it keeps the client it was given.
create or replace function public.screens_client()
returns trigger language plpgsql set search_path = public as $$
declare c uuid;
begin
  select client_id into c from public.groups where id = new.group_id;
  if c is not null then new.client_id := c; end if;
  return new;
end $$;
drop trigger if exists screens_client on public.screens;
create trigger screens_client before insert or update of group_id, client_id on public.screens
for each row execute function public.screens_client();

-- A playlist that gets a client brings its screens, and its graphics that have no client yet.
create or replace function public.groups_client()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.client_id is not null and new.client_id is distinct from old.client_id then
    update public.screens set client_id = new.client_id where group_id = new.id;
    update public.media m set client_id = new.client_id
    where m.client_id is null and exists (
      select 1 from public.creatives c join public.slots s on s.id = c.slot_id where c.media_id = m.id and s.group_id = new.id);
  end if;
  return null;
end $$;
drop trigger if exists groups_client on public.groups;
create trigger groups_client after update of client_id on public.groups
for each row execute function public.groups_client();

-- A graphic with no client that is assigned to a client's playlist becomes that client's.
create or replace function public.creatives_media_client()
returns trigger language plpgsql set search_path = public as $$
begin
  update public.media m set client_id = g.client_id
  from public.slots s join public.groups g on g.id = s.group_id
  where m.id = new.media_id and m.client_id is null and s.id = new.slot_id and g.client_id is not null;
  return null;
end $$;
drop trigger if exists creatives_media_client on public.creatives;
create trigger creatives_media_client after insert on public.creatives
for each row execute function public.creatives_media_client();

-- A graphic is always in a folder of its own client.
create or replace function public.media_folder_client()
returns trigger language plpgsql set search_path = public as $$
declare c uuid;
begin
  if new.folder_id is null then return new; end if;
  select client_id into c from public.media_folders where id = new.folder_id;
  if c is distinct from new.client_id then
    if tg_op = 'INSERT' or new.folder_id is distinct from old.folder_id then new.client_id := c;
    else new.folder_id := null; end if;
  end if;
  return new;
end $$;
drop trigger if exists media_folder_client on public.media;
create trigger media_folder_client before insert or update of folder_id, client_id on public.media
for each row execute function public.media_folder_client();

-- auto: a slot that goes when it is left empty: one that a smart upload made, or one whose content
-- is on its way out because the playlist was replaced.
alter table public.slots add column if not exists auto boolean not null default false;
-- drop_after_end: replaced by content that starts later. It plays until then, and is then deleted
-- (drop_ended_creatives), not only ended.
alter table public.creatives add column if not exists drop_after_end boolean not null default false;

-- Publishes graphics to playlists, all or nothing: a new slot at the end of the playlist for each
-- graphic. p_targets: [{"group_id", "items": [{"media_id", "variant_id"}]}]. The same graphic in
-- several playlists is one shared assignment (link_id). Returns how many creatives were made.
-- p_replace ("מחליף את רשימת הניגון"): everything that was in these playlists is deleted from them;
-- the graphics stay in the bank. When the new content starts later, the old one plays until then.
create or replace function public.smart_publish(p_targets jsonb, p_replace boolean,
  p_start_date date default null, p_start_time time default null, p_end_date date default null, p_end_time time default null)
returns int language plpgsql set search_path = public as $$
declare n int := 0; t record; g public.groups; m public.media; v public.media_variants; pos int; sid uuid; links jsonb;
  gids uuid[]; starts timestamp := p_start_date + coalesce(p_start_time, '00:00');
begin
  if not public.is_admin() then
    raise exception 'permission denied: only a system admin can publish' using errcode = '42501';
  end if;
  select coalesce(jsonb_object_agg(media_id, gen_random_uuid()), '{}') into links from (
    select i->>'media_id' as media_id from jsonb_array_elements(p_targets) x, jsonb_array_elements(x->'items') i
    group by 1 having count(*) > 1) l;
  if p_replace then
    -- a playlist with nothing to put in it would only be emptied
    select array_agg((x->>'group_id')::uuid) into gids from jsonb_array_elements(p_targets) x where jsonb_array_length(x->'items') > 0;
    if starts at time zone 'Asia/Jerusalem' > now() then
      delete from public.creatives c using public.slots s
      where s.id = c.slot_id and s.group_id = any(gids) and c.start_date + c.start_time >= starts;
      -- link_id goes first: the same graphic in other playlists keeps its dates
      update public.creatives c set link_id = null, drop_after_end = true,
        end_date = case when c.end_date + c.end_time < starts then c.end_date else (starts - interval '1 minute')::date end,
        end_time = case when c.end_date + c.end_time < starts then c.end_time else (starts - interval '1 minute')::time end
      from public.slots s where s.id = c.slot_id and s.group_id = any(gids);
      update public.slots set auto = true where group_id = any(gids);
      delete from public.slots s where s.group_id = any(gids) and not exists (select 1 from public.creatives c where c.slot_id = s.id);
    else
      delete from public.slots where group_id = any(gids);
    end if;
  end if;
  for t in select (x.value->>'group_id')::uuid as group_id, (i.value->>'media_id')::uuid as media_id, (i.value->>'variant_id')::uuid as variant_id
           from jsonb_array_elements(p_targets) with ordinality x(value, a), jsonb_array_elements(x.value->'items') with ordinality i(value, b)
           order by x.a, i.b loop
    select * into g from public.groups where id = t.group_id;
    if not found then raise exception 'רשימת הניגון כבר לא קיימת'; end if;
    select * into m from public.media where id = t.media_id;
    if not found then raise exception 'הגרפיקה כבר לא בבנק'; end if;
    select * into v from public.media_variants where id = t.variant_id and media_id = t.media_id;
    if not found or (v.width, v.height, v.fit) is distinct from (g.width, g.height, g.fit) then
      raise exception 'הקובץ של "%" לא מתאים לגודל הרשימה "%"', m.name, g.name using errcode = '23514';
    end if;
    select coalesce(max(position), 0) + 1 into pos from public.slots where group_id = g.id;
    insert into public.slots (group_id, position, label, auto) values (g.id, pos, m.name, true) returning id into sid;
    insert into public.creatives (slot_id, media_id, variant_id, link_id, name, kind, file_path, start_date, start_time, end_date, end_time)
    values (sid, m.id, v.id, (links->>m.id::text)::uuid, m.name, m.kind, m.file_path,
      p_start_date, coalesce(p_start_time, '00:00'), p_end_date, coalesce(p_end_time, '23:59'));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.smart_publish(jsonb, boolean, date, time, date, time) from public, anon;
grant execute on function public.smart_publish(jsonb, boolean, date, time, date, time) to authenticated;

-- Takes creatives off their playlists, with the smart upload slots they leave empty.
create or replace function public.remove_creatives(p_ids uuid[])
returns int language plpgsql set search_path = public as $$
declare n int; sids uuid[];
begin
  if not public.is_admin() then
    raise exception 'permission denied: only a system admin can remove content' using errcode = '42501';
  end if;
  with gone as (delete from public.creatives where id = any(p_ids) returning slot_id)
  select count(*), array_agg(distinct slot_id) into n, sids from gone;
  delete from public.slots s where s.id = any(sids) and s.auto and not exists (select 1 from public.creatives c where c.slot_id = s.id);
  return n;
end $$;
revoke all on function public.remove_creatives(uuid[]) from public, anon;
grant execute on function public.remove_creatives(uuid[]) to authenticated;

-- Replaced content whose time is over leaves its playlist, with its slot.
create or replace function public.drop_ended_creatives()
returns int language plpgsql security definer set search_path = public as $$
declare n int; sids uuid[];
begin
  with gone as (
    delete from public.creatives where drop_after_end
      and (end_date + end_time + interval '1 minute') at time zone 'Asia/Jerusalem' <= now() returning slot_id)
  select count(*), array_agg(distinct slot_id) into n, sids from gone;
  delete from public.slots s where s.id = any(sids) and s.auto and not exists (select 1 from public.creatives c where c.slot_id = s.id);
  return n;
end $$;
revoke all on function public.drop_ended_creatives() from public, anon, authenticated;
select cron.schedule('drop-ended-creatives', '*/5 * * * *', 'select public.drop_ended_creatives()');

-- ---------------------------------------------------------------------------------------------
-- v15 (PRD V0.33): files that vnnox-publish makes by joining contents that play one after the
-- other (joined/ in the media bucket), so that a video doesn't freeze before the next one. A file
-- that no playlist used for a day is deleted. error = it could not be made, and why.
create table if not exists public.vnnox_joined (
  file_path text primary key,
  error text,
  used_at timestamptz not null default now()
);
alter table public.vnnox_joined enable row level security;
revoke all on public.vnnox_joined from anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- v16 (PRD V0.34): scheduled changes are sent to the screens in advance, and happen on time also
-- with no connection. plan = what the program plays now and after each change ahead, and the
-- player clock its times are in: {clock, segs: [{from (ms), h}]}.
alter table public.vnnox_publications add column if not exists plan jsonb;
-- The player's clock, from Vnnox: 'IL' = Israel time, '+480' = 480 minutes ahead of UTC. null =
-- not known yet, and the screen gets only what plays now.
alter table public.screens add column if not exists player_clock text;
alter table public.screens add column if not exists player_clock_at timestamptz;    -- when it was last read
alter table public.screens add column if not exists player_clock_asked timestamptz; -- when Vnnox was last asked
