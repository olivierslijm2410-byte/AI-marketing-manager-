-- Atomische goedkeuring: token, exacte voorstelversie, campagnestatus en auditregel in één transactie.
-- Een token geldt alleen voor de snapshot waarvoor het is uitgegeven. Een nieuwe aanvraag maakt
-- eerdere, nog openstaande tokens ongeldig. Bij een fout rolt de hele transactie terug.

-- Snapshot van de voorstelversie. Enige bron van waarheid voor "welke versie is goedgekeurd".
create or replace function public.ads_proposal_snapshot(p_campaign public.ads_campaigns)
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object(
    'name', p_campaign.name,
    'objective', p_campaign.objective,
    'lifetime_budget', p_campaign.lifetime_budget,
    'daily_budget', p_campaign.daily_budget,
    'targeting_json', p_campaign.targeting_json,
    'website_url', p_campaign.website_url
  )
$$;

-- Aanvragen: zet de campagne op wacht_op_goedkeuring, maakt eerdere tokens ongeldig en legt de snapshot vast.
create or replace function public.ads_request_approval(
  p_user_id uuid, p_campaign_id uuid, p_token uuid, p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.ads_campaigns;
  snap jsonb;
begin
  perform public.ads_assert_killswitch_off(p_user_id);

  select * into v from public.ads_campaigns
    where id = p_campaign_id and user_id = p_user_id for update;
  if not found then raise exception 'campagne_onbekend' using errcode = 'P0001'; end if;
  if v.status not in ('voorstel', 'wacht_op_goedkeuring')
     or v.meta_campaign_id is not null or v.meta_create_claimed_at is not null then
    raise exception 'status_onjuist' using errcode = 'P0001';
  end if;

  -- Eerdere, nog openstaande tokens van deze campagne verlopen direct.
  update public.ads_audit_log set approval_expires_at = now()
    where ads_campaign_id = p_campaign_id and action = 'goedkeuring_aangevraagd'
      and approval_token_used_at is null and approval_expires_at > now();

  snap := public.ads_proposal_snapshot(v);
  update public.ads_campaigns set status = 'wacht_op_goedkeuring', updated_at = now()
    where id = p_campaign_id;
  insert into public.ads_audit_log (user_id, ads_campaign_id, action, proposed_value, approval_token, approval_expires_at, result)
    values (p_user_id, p_campaign_id, 'goedkeuring_aangevraagd', snap, p_token, p_expires_at, 'success');
  return snap;
end;
$$;

-- Goedkeuren: token, exacte versie en statusovergang in één transactie.
create or replace function public.ads_approve_campaign(
  p_user_id uuid, p_campaign_id uuid, p_token uuid, p_approved jsonb
) returns public.ads_campaigns
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a public.ads_audit_log;
  v public.ads_campaigns;
  snap jsonb;
begin
  perform public.ads_assert_killswitch_off(p_user_id);

  -- Lockvolgorde (overal gelijk): killswitch -> campagne -> auditrijen. Zie ads_request_approval.
  select * into v from public.ads_campaigns
    where id = p_campaign_id and user_id = p_user_id for update;
  if not found then raise exception 'token_ongeldig' using errcode = 'P0001'; end if;

  select * into a from public.ads_audit_log
    where approval_token = p_token and ads_campaign_id = p_campaign_id and user_id = p_user_id
      and action = 'goedkeuring_aangevraagd'
    for update;
  if not found then raise exception 'token_ongeldig' using errcode = 'P0001'; end if;
  if a.approval_token_used_at is not null then raise exception 'token_gebruikt' using errcode = 'P0001'; end if;
  if a.approval_expires_at is null or a.approval_expires_at <= now() then
    raise exception 'token_verlopen' using errcode = 'P0001';
  end if;
  if v.status <> 'wacht_op_goedkeuring' then
    raise exception 'status_onjuist' using errcode = 'P0001';
  end if;

  snap := public.ads_proposal_snapshot(v);
  if snap is distinct from a.proposed_value or p_approved is distinct from a.proposed_value then
    raise exception 'voorstel_gewijzigd' using errcode = 'P0001';
  end if;

  update public.ads_audit_log set approval_token_used_at = now() where id = a.id;
  update public.ads_campaigns set status = 'goedgekeurd', updated_at = now()
    where id = p_campaign_id returning * into v;
  insert into public.ads_audit_log (user_id, approved_by_user_id, ads_campaign_id, action, approved_value, result)
    values (p_user_id, p_user_id, p_campaign_id, 'goedgekeurd', a.proposed_value, 'success');
  return v;
end;
$$;

-- Afwijzen: zelfde tokencontrole, campagne terug naar voorstel.
create or replace function public.ads_reject_approval(
  p_user_id uuid, p_campaign_id uuid, p_token uuid
) returns public.ads_campaigns
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a public.ads_audit_log;
  v public.ads_campaigns;
begin
  -- Afwijzen is bewust toegestaan tijdens een actieve killswitch: het stopt alleen een voorstel en
  -- verhoogt geen uitgaven. Token-, eigenaar- en statuscontrole blijven gelden.
  -- Lockvolgorde (overal gelijk): campagne -> auditrijen.
  select * into v from public.ads_campaigns
    where id = p_campaign_id and user_id = p_user_id for update;
  if not found then raise exception 'token_ongeldig' using errcode = 'P0001'; end if;

  select * into a from public.ads_audit_log
    where approval_token = p_token and ads_campaign_id = p_campaign_id and user_id = p_user_id
      and action = 'goedkeuring_aangevraagd'
    for update;
  if not found then raise exception 'token_ongeldig' using errcode = 'P0001'; end if;
  if a.approval_token_used_at is not null then raise exception 'token_gebruikt' using errcode = 'P0001'; end if;
  if a.approval_expires_at is null or a.approval_expires_at <= now() then
    raise exception 'token_verlopen' using errcode = 'P0001';
  end if;
  if v.status <> 'wacht_op_goedkeuring' then
    raise exception 'status_onjuist' using errcode = 'P0001';
  end if;

  update public.ads_audit_log set approval_token_used_at = now() where id = a.id;
  update public.ads_campaigns set status = 'voorstel', updated_at = now()
    where id = p_campaign_id returning * into v;
  insert into public.ads_audit_log (user_id, approved_by_user_id, ads_campaign_id, action, old_value, result)
    values (p_user_id, p_user_id, p_campaign_id, 'afgewezen', a.proposed_value, 'success');
  return v;
end;
$$;

revoke all on function public.ads_proposal_snapshot(public.ads_campaigns) from public, anon, authenticated;
revoke all on function public.ads_request_approval(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.ads_approve_campaign(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.ads_reject_approval(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ads_request_approval(uuid, uuid, uuid, timestamptz) to service_role;
grant execute on function public.ads_approve_campaign(uuid, uuid, uuid, jsonb) to service_role;
grant execute on function public.ads_reject_approval(uuid, uuid, uuid) to service_role;
