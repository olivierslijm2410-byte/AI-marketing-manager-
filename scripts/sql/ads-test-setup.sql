-- ALLEEN VOOR LOKALE TESTS. Bouwt een minimale Supabase-omgeving na (auth-schema, rollen,
-- channels/posts-tabellen) zodat de ads-migraties op een lege lokale database draaien.
-- Wordt nooit op productie uitgevoerd.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text
);

-- Supabase-achtige auth.uid(): leest de sub-claim uit de JWT-settings.
create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create table if not exists public.channels (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id),
  platform text default 'instagram',
  facebook_page_id text,
  instagram_ads_account_id text,
  website_url text
);

create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id),
  channel_id uuid references public.channels (id),
  status text,
  platform_post_id text,
  caption text,
  topic text,
  reach integer,
  likes integer,
  clicks integer
);

grant usage on schema public, auth to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant select on all tables in schema public to authenticated;
