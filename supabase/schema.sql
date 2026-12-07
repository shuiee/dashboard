-- RipeBy live data: tables and access rules for Supabase.
-- Paste all of this into Supabase > SQL Editor > New query and press Run. Running it again is safe.
-- The UID in the "sensor write" and "sensor frames" lines is the RipeBy sensor account's User UID
-- (Authentication > Users). If you make a new sensor account, put its UID there instead.
--
-- Anyone may read pods and readings (the dashboard is public).
-- Only the sensor account may write them. Everything else is closed.

-- One row per pod: what is in it and when it was loaded.
create table if not exists public.pods (
  id          text primary key,                -- 'POD-1'
  fruit       text,                            -- 'banana'
  sensor      text,                            -- 'DGS2' or 'FAKE'
  serial      text,                            -- DGS2 serial number
  load_t      bigint,                          -- epoch ms the produce went in; null = not marked
  started_at  bigint,                          -- epoch ms the bridge started
  bridge      text,
  updated_at  timestamptz not null default now()
);

-- One row per 5-second average sent by the bridge.
create table if not exists public.readings (
  id    bigint generated always as identity primary key,
  pod   text   not null references public.pods (id) on delete cascade,
  t     bigint not null check (t > 1600000000000),   -- epoch ms
  ppb   real   not null,
  temp  real   not null,                             -- deg C
  rh    real,                                        -- % relative humidity
  fan   smallint,                                    -- 1 = fan ran during this average (bridge --fan-port)
  n     smallint                                     -- readings in the average
);
alter table public.readings add column if not exists fan smallint;  -- for databases made before the fan column
create index if not exists readings_pod_t on public.readings (pod, t);

-- Access rules (row level security)
alter table public.pods     enable row level security;
alter table public.readings enable row level security;

drop policy if exists "public read"  on public.pods;
drop policy if exists "public read"  on public.readings;
drop policy if exists "sensor write" on public.pods;
drop policy if exists "sensor write" on public.readings;

create policy "public read" on public.pods     for select using (true);
create policy "public read" on public.readings for select using (true);

create policy "sensor write" on public.pods for all to authenticated
  using      (auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid)
  with check (auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid);

create policy "sensor write" on public.readings for insert to authenticated
  with check (auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid);

grant select on public.pods, public.readings to anon, authenticated;
grant insert, update on public.pods to authenticated;
grant insert on public.readings to authenticated;

-- Camera: the bridge uploads the latest frame from the pod camera to the public "frames" bucket
-- and records it on the pod row; the dashboard shows that frame. Only the latest frame is kept.
alter table public.pods add column if not exists frame_path text;   -- 'POD-1/1763600000000.jpg'
alter table public.pods add column if not exists frame_t    bigint; -- epoch ms the frame was taken

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('frames', 'frames', true, 2097152, array['image/jpeg'])
on conflict (id) do update
  set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "sensor frames read"   on storage.objects;
drop policy if exists "sensor frames write"  on storage.objects;
drop policy if exists "sensor frames delete" on storage.objects;

-- Anyone can view frames through the bucket's public link. These let the sensor account
-- upload new frames and delete old ones (deleting also needs read access).
create policy "sensor frames read" on storage.objects for select to authenticated
  using (bucket_id = 'frames' and auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid);
create policy "sensor frames write" on storage.objects for insert to authenticated
  with check (bucket_id = 'frames' and auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid);
create policy "sensor frames delete" on storage.objects for delete to authenticated
  using (bucket_id = 'frames' and auth.uid() = '0b85acb1-f091-4acd-b2a7-4854121e5a18'::uuid);

-- Push new rows to open dashboards as they arrive
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and tablename = 'readings') then
    alter publication supabase_realtime add table public.readings;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and tablename = 'pods') then
    alter publication supabase_realtime add table public.pods;
  end if;
end $$;
