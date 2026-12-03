-- Rotation song database: run once in Supabase → SQL Editor, AFTER deploying the song-db function.
-- Safe to run again.

-- Everything Rotation has found about each song (shared by everyone signed in to your app)
create table if not exists song_info (
  key text primary key,            -- Spotify track id, or "n:artist|title" for songs without one
  track_id text,
  name text,
  artist text,
  genres text[] default '{}',      -- most specific first (e.g. "uk garage", "bassline", "house")
  features jsonb,                  -- energy, valence (mood), danceability, acousticness, speechiness, tempo
  feat_src text,                   -- where the sound came from (reccobeats, freqblog, acousticbrainz, deezer, ai)
  sources text[] default '{}',
  complete boolean default false,
  updated_at timestamptz default now()
);
create index if not exists song_info_incomplete on song_info (complete, updated_at);

-- Genres for artists (from Wikidata), so each artist is only looked up once
create table if not exists artist_info (
  key text primary key,            -- "sp:<spotify artist id>" or "n:<name>"
  artist text,
  genres text[] default '{}',
  sources text[] default '{}',
  updated_at timestamptz default now()
);

-- To-do list the minute-by-minute job works through
create table if not exists song_queue (
  key text primary key,
  track_id text,
  artist_id text,
  name text not null,
  artist text not null,
  added_by uuid references auth.users on delete set null,
  added_at timestamptz default now(),
  tries integer default 0
);

alter table song_info enable row level security;
alter table artist_info enable row level security;
alter table song_queue enable row level security;
drop policy if exists "read songs" on song_info;
create policy "read songs" on song_info for select to authenticated using (true);
drop policy if exists "read artists" on artist_info;
create policy "read artists" on artist_info for select to authenticated using (true);
-- Only the song-db function (which uses the service key) writes to these tables
grant select on table song_info, artist_info to authenticated;
notify pgrst, 'reload schema';

-- Work through the to-do list every minute
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.unschedule('rotation-songdb') where exists (select 1 from cron.job where jobname = 'rotation-songdb');
select cron.schedule(
  'rotation-songdb',
  '* * * * *',
  $$ select net.http_post(
       url := 'https://pgujclulqddmewpsmxhg.supabase.co/functions/v1/song-db',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body := '{"src":"queue"}'::jsonb,
       timeout_milliseconds := 120000
     ); $$
);
