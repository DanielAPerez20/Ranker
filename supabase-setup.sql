-- Rotation: run this once in Supabase → SQL Editor → New query → Run.

-- Your rankings, "heard it" and "not for me" lists (one row per person)
create table if not exists user_data (
  user_id uuid primary key references auth.users on delete cascade,
  ranks jsonb,
  meta jsonb,
  lists jsonb,
  updated_at timestamptz default now()
);

-- Every play, for the Stats tab
create table if not exists plays (
  user_id uuid not null references auth.users on delete cascade,
  ts bigint not null,
  ms integer,
  track text not null,
  artist text,
  track_id text,
  img text,
  aid text,
  src text,
  inserted_at timestamptz not null default now(),
  primary key (user_id, ts, track)
);
create index if not exists plays_user_inserted on plays (user_id, inserted_at);

-- Each person can only see and change their own data
alter table user_data enable row level security;
alter table plays enable row level security;

drop policy if exists "own data" on user_data;
create policy "own data" on user_data for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "own plays" on plays;
create policy "own plays" on plays for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Let signed-in people use the tables (some newer projects don't do this automatically)
grant usage on schema public to authenticated;
grant select, insert, update, delete on table user_data, plays to authenticated;
notify pgrst, 'reload schema';
