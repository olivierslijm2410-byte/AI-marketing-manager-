-- Fase 5: ads-tabellen, reproduceerbaar gemaakt.
--
-- Deze tabellen bestonden al in productie zonder migratie in de repo. Deze migratie
-- beschrijft het bestaande schema (kolommen, checks, RLS-policies) zodat een lege
-- database identiek kan worden opgebouwd. Alles is idempotent: `if not exists`
-- en `drop policy if exists`. Op productie is hij daardoor een no-op.
--
-- Vereist: tabellen public.channels en public.posts bestaan al (FK-doelen).

create table if not exists public.ads_campaigns (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id),
  channel_id uuid not null references public.channels (id),
  post_id uuid references public.posts (id),
  platform text not null default 'meta' check (platform = 'meta'),
  name text not null,
  objective text,
  status text not null default 'voorstel' check (
    status in ('voorstel', 'wacht_op_goedkeuring', 'goedgekeurd', 'actief', 'gepauzeerd', 'afgerond', 'mislukt')
  ),
  lifetime_budget numeric not null check (lifetime_budget > 0),
  daily_budget numeric not null check (daily_budget > 0),
  spent_amount numeric not null default 0 check (spent_amount >= 0),
  last_spend_synced_at timestamptz,
  currency text not null default 'EUR',
  targeting_json jsonb,
  meta_campaign_id text unique,
  meta_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);

comment on table public.ads_campaigns is
  'Advertentiecampagnes voor de Ads Manager Agent. Budgetcontrole (lifetime/daily) wordt uitsluitend server-side afgedwongen in Edge Functions; de check-constraint hier is een extra database-niveau vangnet, geen vervanging daarvoor.';

create table if not exists public.ads_audit_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id),
  approved_by_user_id uuid references auth.users (id),
  ads_campaign_id uuid not null references public.ads_campaigns (id),
  action text not null check (
    action in (
      'voorstel_aangemaakt', 'goedkeuring_aangevraagd', 'goedgekeurd', 'afgewezen', 'campagne_aangemaakt',
      'budget_verhoogd', 'dagbudget_verhoogd', 'gepauzeerd', 'hervat', 'kill_switch', 'mislukt'
    )
  ),
  proposed_value jsonb,
  approved_value jsonb,
  old_value jsonb,
  new_value jsonb,
  approval_token uuid unique,
  approval_token_used_at timestamptz,
  approval_expires_at timestamptz,
  result text check (result in ('success', 'failed', 'blocked')),
  meta_error text,
  created_at timestamptz not null default now()
);

comment on table public.ads_audit_log is
  'Audit trail voor elke financiele actie van de Ads Manager Agent. approval_token is uniek en mag maar eenmaal verzilverd worden (approval_token_used_at IS NULL check in de Edge Function); approval_expires_at maakt oude, niet-gebruikte goedkeuringen ongeldig.';

alter table public.ads_campaigns enable row level security;
alter table public.ads_audit_log enable row level security;

grant select on public.ads_campaigns, public.ads_audit_log to authenticated;

-- Policies uit productie (alleen-lezen geverifieerd via pg_policies).
drop policy if exists "Gebruiker leest eigen campagnes" on public.ads_campaigns;
create policy "Gebruiker leest eigen campagnes"
  on public.ads_campaigns
  for select
  using (auth.uid() = user_id);

drop policy if exists "Gebruiker leest eigen audit log" on public.ads_audit_log;
create policy "Gebruiker leest eigen audit log"
  on public.ads_audit_log
  for select
  using (auth.uid() = user_id);
