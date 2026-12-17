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

-- Proof of play: one row per creative shown on a screen.
create table if not exists public.plays (
  id bigserial primary key,
  screen_id uuid not null references public.screens(id) on delete cascade,
  slot_id uuid,
  creative_id uuid,
  started_at timestamptz not null,
  seconds numeric,
  received_at timestamptz not null default now()
);

create index if not exists screens_group_idx on public.screens(group_id);
create index if not exists slots_group_idx on public.slots(group_id, position);
create index if not exists creatives_slot_idx on public.creatives(slot_id);
create index if not exists plays_screen_time_idx on public.plays(screen_id, started_at);
create index if not exists plays_creative_time_idx on public.plays(creative_id, started_at);

-- ---------- access rules ----------
-- Logged-in users (the system operators) can do everything.
-- Anonymous visitors (the players) can't read tables at all; they only call the
-- two player functions below, which check the screen's secret key.

alter table public.groups enable row level security;
alter table public.screens enable row level security;
alter table public.slots enable row level security;
alter table public.creatives enable row level security;
alter table public.plays enable row level security;

do $$
declare t text;
begin
  foreach t in array array['groups', 'screens', 'slots', 'creatives', 'plays'] loop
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
            'weight', c.weight,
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

-- Heartbeat: the player reports what it is doing and sends the plays it logged.
-- p_plays: [{"slot": uuid, "creative": uuid, "t": epoch ms, "s": seconds shown}, ...]
-- p_status.plays_lost: {"from": epoch ms, "to": epoch ms, "n": plays} when the player dropped plays.
create or replace function public.player_heartbeat(p_key text, p_status jsonb, p_plays jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  sid uuid;
  n int := 0;
begin
  select id into sid from public.screens where player_key = p_key;
  if sid is null then
    return jsonb_build_object('error', 'unknown screen');
  end if;
  update public.screens set last_seen = now(), last_status = p_status where id = sid;

  if p_plays is not null and jsonb_typeof(p_plays) = 'array' then
    insert into public.plays (screen_id, slot_id, creative_id, started_at, seconds)
    select sid,
           case when x->>'slot' ~* '^[0-9a-f-]{36}$' then (x->>'slot')::uuid end,
           case when x->>'creative' ~* '^[0-9a-f-]{36}$' then (x->>'creative')::uuid end,
           to_timestamp((x->>'t')::double precision / 1000),
           nullif(x->>'s', '')::numeric
    from jsonb_array_elements(p_plays) as x
    where (x->>'t') ~ '^[0-9]+$'
    limit 5000;
    get diagnostics n = row_count;
  end if;

  -- Plays the player had to drop (offline for more than 48 hours): that time is "unknown", not black.
  -- The table is created further down; on the very first run of this file it does not exist yet.
  if jsonb_typeof(p_status->'plays_lost') = 'object'
     and (p_status->'plays_lost'->>'from') ~ '^[0-9]+$' and (p_status->'plays_lost'->>'to') ~ '^[0-9]+$'
     and to_regclass('public.play_losses') is not null then
    execute 'insert into public.play_losses (screen_id, lost_from, lost_to, plays) values ($1, $2, $3, $4)'
    using sid,
          to_timestamp((p_status->'plays_lost'->>'from')::double precision / 1000),
          to_timestamp((p_status->'plays_lost'->>'to')::double precision / 1000),
          case when (p_status->'plays_lost'->>'n') ~ '^[0-9]+$' then (p_status->'plays_lost'->>'n')::int end;
  end if;
  return jsonb_build_object('ok', true, 'saved', n,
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
  foreach t in array array['groups', 'screens', 'slots', 'creatives', 'plays', 'media', 'profiles', 'profile_groups'] loop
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

-- v4 (PRD v0.6): proof of play kept 30 days, black-screen gaps.


-- Time ranges in which a player dropped plays before it could send them (it keeps 48 hours
-- with no internet). A gap inside such a range is "unknown", not a black screen.
create table if not exists public.play_losses (
  id bigserial primary key,
  screen_id uuid not null references public.screens(id) on delete cascade,
  lost_from timestamptz not null,
  lost_to timestamptz not null,
  plays int,
  received_at timestamptz not null default now()
);
create index if not exists play_losses_screen_idx on public.play_losses(screen_id, lost_to);

-- One row per Israel day, screen, slot and creative, kept for good. The detailed plays are
-- kept 30 days. A missing slot or creative (the picture shown while the page loads) is the zero uuid.
create table if not exists public.plays_daily (
  day date not null,
  screen_id uuid not null references public.screens(id) on delete cascade,
  slot_id uuid not null,
  creative_id uuid not null,
  shows int not null,
  seconds numeric not null,
  primary key (day, screen_id, slot_id, creative_id)
);

alter table public.play_losses enable row level security;
alter table public.plays_daily enable row level security;
do $$
declare t text;
begin
  foreach t in array array['play_losses', 'plays_daily'] loop
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;

-- Nightly: plays from before the last p_keep_days whole Israel days move into plays_daily.
-- Delete and summary are one statement, so a play that arrives meanwhile is not lost.
create or replace function public.prune_plays(p_keep_days int default 30)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  cutoff timestamptz := (date_trunc('day', now() at time zone 'Asia/Jerusalem') - make_interval(days => p_keep_days)) at time zone 'Asia/Jerusalem';
  n int;
begin
  with gone as (
    delete from public.plays where started_at < cutoff
    returning screen_id, slot_id, creative_id, started_at, seconds
  ), sums as (
    insert into public.plays_daily (day, screen_id, slot_id, creative_id, shows, seconds)
    select (started_at at time zone 'Asia/Jerusalem')::date, screen_id,
           coalesce(slot_id, '00000000-0000-0000-0000-000000000000'::uuid),
           coalesce(creative_id, '00000000-0000-0000-0000-000000000000'::uuid),
           count(*), coalesce(sum(seconds), 0)
    from gone
    group by 1, 2, 3, 4
    on conflict (day, screen_id, slot_id, creative_id) do update
      set shows = public.plays_daily.shows + excluded.shows, seconds = public.plays_daily.seconds + excluded.seconds
    returning shows
  )
  select coalesce(sum(shows), 0) into n from sums;
  delete from public.play_losses where lost_to < cutoff;
  return n;
end $$;

revoke all on function public.prune_plays(int) from public, anon, authenticated;

-- Black-screen gaps per screen in the last p_days days: a pause of more than p_min_gap seconds
-- between the end of one play and the start of the next. A gap that overlaps a range the player
-- reported as dropped is counted as "unknown" instead. A screen that is off right now shows
-- its gap once it plays again (until then it is "no connection").
create or replace function public.screen_gaps(p_days int default 7, p_min_gap numeric default 1)
returns table (screen_id uuid, gaps int, gap_seconds numeric, longest_seconds numeric, unknown int)
language sql
stable
security invoker
set search_path = public
as $$
  with p as (
    select pl.screen_id, pl.started_at,
           max(pl.started_at + make_interval(secs => coalesce(pl.seconds, 0)::double precision))
             over (partition by pl.screen_id order by pl.started_at rows between unbounded preceding and 1 preceding) as prev_end
    from public.plays pl
    where pl.started_at >= now() - make_interval(days => p_days)
  ), g as (
    select p.screen_id, extract(epoch from p.started_at - p.prev_end) as secs,
           exists (select 1 from public.play_losses l
                   where l.screen_id = p.screen_id and l.lost_from <= p.started_at and l.lost_to >= p.prev_end) as lost
    from p
    where p.prev_end is not null and p.started_at - p.prev_end > make_interval(secs => p_min_gap::double precision)
  )
  select g.screen_id,
         (count(*) filter (where not g.lost))::int,
         round(coalesce(sum(g.secs) filter (where not g.lost), 0), 1),
         round(coalesce(max(g.secs) filter (where not g.lost), 0), 1),
         (count(*) filter (where g.lost))::int
  from g
  group by g.screen_id;
$$;

revoke all on function public.screen_gaps(int, numeric) from public, anon;
grant execute on function public.screen_gaps(int, numeric) to authenticated;

-- Run the nightly clean-up at 01:17 UTC (03:17 or 04:17 in Israel). Needs the pg_cron extension
-- (Supabase > Database > Extensions). Scheduling again under the same name replaces the job.
create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('prune-plays', '17 1 * * *', 'select public.prune_plays()');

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
-- playlist's size; videos in the playlist's shape, at most 1,166,400 pixels per frame (as
-- 1440x810), 25 fps, H.264 Baseline, no sound. Playlists of the same size and fit share it.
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
create or replace function public.creatives_sync_link()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.link_id is not null and pg_trigger_depth() = 1
     and (new.start_date, new.end_date, new.play_seconds, new.weight)
         is distinct from (old.start_date, old.end_date, old.play_seconds, old.weight) then
    update public.creatives set start_date = new.start_date, end_date = new.end_date,
      play_seconds = new.play_seconds, weight = new.weight
    where link_id = new.link_id and id <> new.id;
  end if;
  return null;
end $$;
drop trigger if exists creatives_sync_link on public.creatives;
create trigger creatives_sync_link after update of start_date, end_date, play_seconds, weight on public.creatives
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
