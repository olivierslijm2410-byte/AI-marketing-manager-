-- Afwijzing per onderdeel. Afwijzen zet alleen deze vlag; er wordt niets gegenereerd.
-- Nog NIET toegepast op productie: eerst apply_migration goedkeuren, daarna pas de UI deployen.
alter table public.posts
  add column if not exists caption_afgewezen boolean not null default false,
  add column if not exists afbeelding_afgewezen boolean not null default false;
