alter table public.ads_campaigns add column if not exists website_url text;

-- Alleen conceptvoorstellen wijzigen. Goedgekeurde campagnes vereisen een nieuw voorstel.
alter table public.ads_audit_log drop constraint if exists ads_audit_log_action_check;
alter table public.ads_audit_log add constraint ads_audit_log_action_check check (action in (
  'voorstel_aangemaakt', 'voorstel_gewijzigd', 'goedkeuring_aangevraagd', 'goedgekeurd',
  'afgewezen', 'campagne_aangemaakt', 'budget_verhoogd', 'dagbudget_verhoogd',
  'gepauzeerd', 'hervat', 'kill_switch', 'mislukt'
));

create or replace function public.ads_update_proposal(
  p_user_id uuid, p_campaign_id uuid, p_updated_at timestamptz,
  p_name text, p_objective text, p_lifetime numeric, p_daily numeric, p_targeting jsonb, p_website_url text
) returns public.ads_campaigns
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_old public.ads_campaigns;
  v_new public.ads_campaigns;
begin
  if p_name is null or length(btrim(p_name)) not between 1 and 120
     or p_objective is null or p_objective not in ('bereik', 'verkeer')
     or p_lifetime is null or p_daily is null
     or p_lifetime <= 0 or p_daily <= 0 or p_daily > p_lifetime
     or p_lifetime::text in ('NaN','Infinity','-Infinity')
     or p_daily::text in ('NaN','Infinity','-Infinity') then
    raise exception 'ongeldige_invoer';
  end if;
  if (p_objective = 'verkeer' and p_website_url is null)
     or (p_website_url is not null and (length(p_website_url) > 2048 or p_website_url !~* '^https://[^/@[:space:]]+([/?#][^[:space:]]*)?$')) then
    raise exception 'ongeldige_invoer';
  end if;
  if p_targeting is null or jsonb_typeof(p_targeting) <> 'object'
     or jsonb_typeof(p_targeting->'locatie') is distinct from 'string'
     or length(btrim(p_targeting->>'locatie')) not between 1 and 120
     or jsonb_typeof(p_targeting->'leeftijd_min') is distinct from 'number'
     or jsonb_typeof(p_targeting->'leeftijd_max') is distinct from 'number'
     or jsonb_typeof(p_targeting->'interesses') is distinct from 'array' then
    raise exception 'ongeldige_invoer';
  end if;
  if (p_targeting->>'leeftijd_min')::numeric <> trunc((p_targeting->>'leeftijd_min')::numeric)
     or (p_targeting->>'leeftijd_max')::numeric <> trunc((p_targeting->>'leeftijd_max')::numeric)
     or (p_targeting->>'leeftijd_min')::numeric < 18
     or (p_targeting->>'leeftijd_max')::numeric > 65
     or (p_targeting->>'leeftijd_min')::numeric > (p_targeting->>'leeftijd_max')::numeric
     or jsonb_array_length(p_targeting->'interesses') > 5
     or exists (select 1 from jsonb_array_elements(p_targeting->'interesses') x
       where jsonb_typeof(x) <> 'string' or length(btrim(x #>> '{}')) not between 1 and 80) then
    raise exception 'ongeldige_invoer';
  end if;
  select * into v_old from public.ads_campaigns
    where id = p_campaign_id and user_id = p_user_id for update;
  if not found or v_old.status <> 'voorstel' or v_old.meta_campaign_id is not null
     or v_old.meta_create_claimed_at is not null or v_old.updated_at is distinct from p_updated_at then
    raise exception 'voorstel_gewijzigd';
  end if;
  update public.ads_campaigns set name = btrim(p_name), objective = p_objective,
    lifetime_budget = p_lifetime, daily_budget = p_daily, targeting_json = jsonb_build_object('locatie',p_targeting->'locatie','leeftijd_min',p_targeting->'leeftijd_min','leeftijd_max',p_targeting->'leeftijd_max','interesses',p_targeting->'interesses'), website_url = p_website_url,
    updated_at = clock_timestamp()
    where id = p_campaign_id returning * into v_new;
  insert into public.ads_audit_log(user_id, ads_campaign_id, action, old_value, new_value, result)
    values (p_user_id, p_campaign_id, 'voorstel_gewijzigd',
      jsonb_build_object('name',v_old.name,'objective',v_old.objective,'lifetime_budget',v_old.lifetime_budget,'daily_budget',v_old.daily_budget,'targeting_json',v_old.targeting_json,'website_url',v_old.website_url),
      jsonb_build_object('name',v_new.name,'objective',v_new.objective,'lifetime_budget',v_new.lifetime_budget,'daily_budget',v_new.daily_budget,'targeting_json',v_new.targeting_json,'website_url',v_new.website_url), 'success');
  return v_new;
end;
$$;
revoke all on function public.ads_update_proposal(uuid,uuid,timestamptz,text,text,numeric,numeric,jsonb,text) from public, anon, authenticated;
grant execute on function public.ads_update_proposal(uuid,uuid,timestamptz,text,text,numeric,numeric,jsonb,text) to service_role;
