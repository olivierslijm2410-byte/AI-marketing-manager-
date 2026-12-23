-- Fase 5: killswitch-vlag, server-side eigendomsregister en atomische activatie-functies voor de Ads Manager Agent.
--
-- LET OP: deze migratie is alleen lokaal geschreven en getest op een geïsoleerde
-- testdatabase. NIET toegepast op productie. De productiegeschiedenis is read-only gecontroleerd:
-- deze versie staat er niet in, dus wijzigen op de bestaande versie is veilig.
-- Draai hem pas na expliciete goedkeuring.
--
-- Ontwerp:
-- - Eén vlag-rij per gebruiker. Ontbreekt de rij, dan geldt de killswitch als ACTIEF (fail-closed).
-- - Activaties lopen via RPC-functies die in één transactie de vlag lezen (FOR SHARE) en de
--   status wijzigen. ads_set_killswitch zet de vlag met een rijslot (ON CONFLICT DO UPDATE).
-- - Eigendom: ads_meta_objecten registreert welk Meta-campagne-ID bij welke gebruiker hoort.
--   De noodstop pauzeert alleen IDs uit dit register voor de ingelogde gebruiker. Een naam op Meta
--   is nooit eigendomsbewijs. Alleen de service role schrijft; geen enkele clientrol heeft toegang.
-- - Retry-volgorde: laatste_poging_at wordt vóór elke Meta-aanroep vastgelegd; nog niet geprobeerde campagnes gaan voor.
-- - Voortgang: bevestigd_gepauzeerd_at per Meta-campagne. Een retry slaat bevestigde campagnes
--   over (of zet ze achteraan), en wordt gereset bij een nieuwe activering van de noodstop.
-- - Alleen de service role mag schrijven; de gebruiker mag alleen de eigen vlag lezen.

-- 1. Claimkolom tegen dubbele Meta-campagnecreatie.
alter table public.ads_campaigns
  add column if not exists meta_create_claimed_at timestamptz;

-- 2. Killswitch-tabel.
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

-- Alleen lezen voor ingelogde gebruikers; schrijven loopt via de service role en RPC's.
revoke all on public.ads_killswitch from anon, authenticated;
grant select on public.ads_killswitch to authenticated;

-- 3. Killswitch-acties horen niet bij één campagne (bijv. vlag uitzetten of een noodstop zonder campagnes).
alter table public.ads_audit_log alter column ads_campaign_id drop not null;

-- 4. Eigendomsregister: welk Meta-campagne-ID hoort bij welke gebruiker.
create table if not exists public.ads_meta_objecten (
  meta_campaign_id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  campaign_id uuid references public.ads_campaigns (id) on delete set null,
  bevestigd_gepauzeerd_at timestamptz,
  laatste_poging_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists ads_meta_objecten_user_idx
  on public.ads_meta_objecten (user_id, bevestigd_gepauzeerd_at);

-- Geen clienttoegang: alleen de service role (die RLS omzeilt) leest en schrijft dit register.
alter table public.ads_meta_objecten enable row level security;
revoke all on public.ads_meta_objecten from anon, authenticated;

-- Backfill: Meta-IDs die al op campagnes staan, worden geregistreerd als eigendom van die gebruiker.
insert into public.ads_meta_objecten (meta_campaign_id, user_id, campaign_id)
select meta_campaign_id, user_id, id
from public.ads_campaigns
where meta_campaign_id is not null
on conflict (meta_campaign_id) do nothing;

-- 5. Initialisatie: bestaande gebruikers krijgen een vlag-rij (inactief).
--    Nieuwe gebruikers krijgen die via generate-ad-proposal (insert ... on conflict do nothing).
insert into public.ads_killswitch (user_id, active)
select id, false from auth.users
on conflict (user_id) do nothing;

-- 6. Vlag zetten. Het rijslot van ON CONFLICT wacht op lopende activatie-transacties.
--    Bij een overgang van uit naar aan wordt de voortgang van het register gereset. Een retry
--    terwijl de noodstop al aan staat, behoudt de voortgang.
create or replace function public.ads_set_killswitch(p_user_id uuid, p_active boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prev boolean;
begin
  select active into v_prev
  from public.ads_killswitch
  where user_id = p_user_id
  for update;

  insert into public.ads_killswitch (user_id, active, updated_at)
  values (p_user_id, p_active, now())
  on conflict (user_id) do update
    set active = excluded.active, updated_at = excluded.updated_at;

  if p_active and v_prev is distinct from true then
    update public.ads_meta_objecten
       set bevestigd_gepauzeerd_at = null
     where user_id = p_user_id;
  end if;

  return p_active;
end;
$$;

-- 7. Interne vlagcontrole in een transactie. Gooit een fout bij ontbrekende of actieve vlag.
create or replace function public.ads_assert_killswitch_off(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_active boolean;
begin
  select active into v_active
  from public.ads_killswitch
  where user_id = p_user_id
  for share;

  if not found then
    raise exception 'killswitch_ontbreekt' using errcode = 'P0001';
  end if;
  if v_active then
    raise exception 'killswitch_actief' using errcode = 'P0001';
  end if;
end;
$$;

-- 8. Statusactivatie (voorstel -> wacht_op_goedkeuring, wacht_op_goedkeuring -> goedgekeurd).
--    Vlagcontrole en statuswijziging in één transactie. Geen rij gewijzigd = fout.
create or replace function public.ads_claim_activation(
  p_user_id uuid,
  p_campaign_id uuid,
  p_from_status text,
  p_to_status text
)
returns public.ads_campaigns
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.ads_campaigns;
begin
  perform public.ads_assert_killswitch_off(p_user_id);

  update public.ads_campaigns
     set status = p_to_status, updated_at = now()
   where id = p_campaign_id
     and user_id = p_user_id
     and status = p_from_status
  returning * into v_row;

  if not found then
    raise exception 'status_onjuist' using errcode = 'P0001';
  end if;
  return v_row;
end;
$$;

-- 9. Atomische claim tegen dubbele Meta-campagnecreatie. Alleen één aanroep krijgt de claim.
--    Een eerdere claim blijft staan: geen automatische herpoging (dat kan een tweede campagne geven).
create or replace function public.ads_claim_meta_creation(p_user_id uuid, p_campaign_id uuid)
returns public.ads_campaigns
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.ads_campaigns;
begin
  perform public.ads_assert_killswitch_off(p_user_id);

  update public.ads_campaigns
     set meta_create_claimed_at = now(), updated_at = now()
   where id = p_campaign_id
     and user_id = p_user_id
     and status = 'goedgekeurd'
     and meta_campaign_id is null
     and meta_create_claimed_at is null
  returning * into v_row;

  if not found then
    raise exception 'claim_mislukt' using errcode = 'P0001';
  end if;
  return v_row;
end;
$$;

-- Alleen de service role mag deze functies aanroepen.
revoke all on function public.ads_set_killswitch(uuid, boolean) from public, anon, authenticated;
revoke all on function public.ads_assert_killswitch_off(uuid) from public, anon, authenticated;
revoke all on function public.ads_claim_activation(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.ads_claim_meta_creation(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ads_set_killswitch(uuid, boolean) to service_role;
grant execute on function public.ads_claim_activation(uuid, uuid, text, text) to service_role;
grant execute on function public.ads_claim_meta_creation(uuid, uuid) to service_role;
