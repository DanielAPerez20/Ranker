-- Rotation friends: run once in Supabase → SQL Editor → New query → Run.

-- What each person shares with their friends (name, picture, friend code, rankings, vibes, top music)
create table if not exists profiles (
  id uuid primary key references auth.users on delete cascade,
  name text,
  img text,
  code text unique,
  shared jsonb,
  updated_at timestamptz default now()
);

-- Who is friends with whom (one row each way)
create table if not exists friendships (
  user_id uuid not null references auth.users on delete cascade,
  friend_id uuid not null references auth.users on delete cascade,
  created_at timestamptz default now(),
  primary key (user_id, friend_id)
);

-- Songs, albums and artists friends send each other
create table if not exists recs (
  id bigint generated always as identity primary key,
  from_id uuid not null references auth.users on delete cascade,
  to_id uuid not null references auth.users on delete cascade,
  from_name text,
  to_name text,
  item jsonb not null,
  note text,
  status text not null default 'new',
  created_at timestamptz default now()
);
create index if not exists recs_to on recs (to_id, created_at desc);
create index if not exists recs_from on recs (from_id, created_at desc);

alter table profiles enable row level security;
alter table friendships enable row level security;
alter table recs enable row level security;

-- Is this person one of my friends?
create or replace function public.is_friend(other uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from friendships where user_id = auth.uid() and friend_id = other);
$$;

-- You see your own profile and your friends' profiles, and only change your own
drop policy if exists "see own and friends" on profiles;
create policy "see own and friends" on profiles for select to authenticated
  using (id = (select auth.uid()) or public.is_friend(id));
drop policy if exists "write own" on profiles;
create policy "write own" on profiles for insert to authenticated with check (id = (select auth.uid()));
drop policy if exists "update own" on profiles;
create policy "update own" on profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- You see your own friend list; either friend can end the friendship
drop policy if exists "see own friends" on friendships;
create policy "see own friends" on friendships for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "remove friend" on friendships;
create policy "remove friend" on friendships for delete to authenticated
  using (user_id = (select auth.uid()) or friend_id = (select auth.uid()));

-- You see what you sent and what was sent to you; you can only send to friends
drop policy if exists "see own recs" on recs;
create policy "see own recs" on recs for select to authenticated
  using (from_id = (select auth.uid()) or to_id = (select auth.uid()));
drop policy if exists "send to friends" on recs;
create policy "send to friends" on recs for insert to authenticated
  with check (from_id = (select auth.uid()) and public.is_friend(to_id));
drop policy if exists "mark received" on recs;
create policy "mark received" on recs for update to authenticated
  using (to_id = (select auth.uid())) with check (to_id = (select auth.uid()));
drop policy if exists "delete own recs" on recs;
create policy "delete own recs" on recs for delete to authenticated
  using (from_id = (select auth.uid()) or to_id = (select auth.uid()));

-- Add a friend by their code (makes you friends both ways)
create or replace function public.add_friend(friend_code text) returns json
language plpgsql security definer set search_path = public as $$
declare other profiles;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into other from profiles where code = upper(trim(friend_code));
  if not found then raise exception 'No one has that code. Your friend needs to sign in to Rotation once first.'; end if;
  if other.id = auth.uid() then raise exception 'That is your own code.'; end if;
  insert into friendships (user_id, friend_id) values (auth.uid(), other.id), (other.id, auth.uid())
    on conflict do nothing;
  return json_build_object('id', other.id, 'name', other.name);
end;
$$;

grant usage on schema public to authenticated;
grant select, insert, update, delete on table profiles, friendships, recs to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.is_friend(uuid) to authenticated;
grant execute on function public.add_friend(text) to authenticated;
notify pgrst, 'reload schema';
