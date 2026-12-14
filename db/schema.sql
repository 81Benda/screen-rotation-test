-- Screen rotation system: database schema for Supabase.
-- Paste the whole file into Supabase > SQL Editor > New query > Run.
-- Safe to run again: it only creates what is missing.

-- ---------- tables ----------

-- A group = a set of screens that play the same loop in sync (e.g. "מלחה טוטמים").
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
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'operators_all') then
      execute format('create policy operators_all on public.%I for all to authenticated using (true) with check (true)', t);
    end if;
  end loop;
end $$;

-- ---------- player functions ----------

-- The full schedule for one screen. The player calls this every minute and keeps a copy
-- for offline use. Creatives that ended before yesterday are left out.
create or replace function public.player_schedule(p_key text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.screens;
  g public.groups;
  result jsonb;
begin
  select * into s from public.screens where player_key = p_key;
  if not found then
    return jsonb_build_object('error', 'unknown screen',
      'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
  end if;
  select * into g from public.groups where id = s.group_id;

  select jsonb_build_object(
    'server_time', floor(extract(epoch from clock_timestamp()) * 1000),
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
  return result;
end $$;

-- Heartbeat: the player reports what it is doing and sends the plays it logged.
-- p_plays: [{"slot": uuid, "creative": uuid, "t": epoch ms, "s": seconds shown}, ...]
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
  return jsonb_build_object('ok', true, 'saved', n,
    'server_time', floor(extract(epoch from clock_timestamp()) * 1000));
end $$;

revoke all on function public.player_schedule(text) from public;
revoke all on function public.player_heartbeat(text, jsonb, jsonb) from public;
grant execute on function public.player_schedule(text) to anon, authenticated;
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
