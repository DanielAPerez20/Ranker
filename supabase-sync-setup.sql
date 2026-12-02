-- Rotation background sync: run once in Supabase → SQL Editor, AFTER deploying the sync-plays function.

-- Where Rotation keeps the permission to check Spotify for you
create table if not exists spotify_tokens (
  user_id uuid primary key references auth.users on delete cascade,
  refresh_token text not null,
  last_played bigint default 0,
  last_run timestamptz,
  last_added integer,
  last_error text,
  updated_at timestamptz default now()
);
alter table spotify_tokens enable row level security;
drop policy if exists "own token" on spotify_tokens;
create policy "own token" on spotify_tokens for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Run the sync every 30 minutes
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.unschedule('rotation-sync') where exists (select 1 from cron.job where jobname = 'rotation-sync');
select cron.schedule(
  'rotation-sync',
  '*/30 * * * *',
  $$ select net.http_post(
       url := 'https://pgujclulqddmewpsmxhg.supabase.co/functions/v1/sync-plays',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body := '{}'::jsonb
     ); $$
);
