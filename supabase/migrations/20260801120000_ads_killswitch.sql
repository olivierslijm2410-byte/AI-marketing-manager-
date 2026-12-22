-- Fase 5: killswitch-vlag voor de Ads Manager Agent.
--
-- LET OP: deze migratie is alleen lokaal geschreven en NIET toegepast.
-- Draai hem pas na expliciete goedkeuring.
--
-- Eén rij per gebruiker. Alleen de service role (Edge Functions) schrijft.
-- De gebruiker mag zijn eigen rij lezen; er zijn bewust geen insert/update/delete-policies.

create table if not exists public.ads_killswitch (
  user_id uuid primary key references auth.users (id) on delete cascade,
  active boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.ads_killswitch enable row level security;

drop policy if exists "ads_killswitch_select_eigen" on public.ads_killswitch;
create policy "ads_killswitch_select_eigen"
  on public.ads_killswitch
  for select
  using (auth.uid() = user_id);

-- Killswitch-acties (aan/uit) horen niet bij één campagne. Zonder deze wijziging
-- kan er geen auditregel voor een killswitch zonder campagnes geschreven worden.
alter table public.ads_audit_log alter column ads_campaign_id drop not null;
