-- Regressietests voor de killswitch-database-laag. Draait op de LOKALE testdatabase.
-- Elke test gooit een fout bij mislukking; psql met ON_ERROR_STOP=1 maakt het script dan rood.

\set ON_ERROR_STOP 1

-- Testdata: twee gebruikers, een kanaal en campagnes in verschillende statussen.
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000001', 'a@test.local'),
  ('00000000-0000-0000-0000-000000000002', 'b@test.local')
on conflict (id) do nothing;

insert into public.channels (id, user_id, platform, facebook_page_id, instagram_ads_account_id)
values ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'instagram', 'fb1', 'ig1')
on conflict (id) do nothing;

-- Vlag-rijen: gebruiker A inactief, gebruiker B bewust zonder rij (fail-closed-test).
insert into public.ads_killswitch (user_id, active) values ('00000000-0000-0000-0000-000000000001', false)
on conflict (user_id) do update set active = false;
delete from public.ads_killswitch where user_id = '00000000-0000-0000-0000-000000000002';

-- Campagnes van gebruiker A.
insert into public.ads_campaigns (id, user_id, channel_id, name, status, lifetime_budget, daily_budget) values
  ('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'c1', 'voorstel', 100, 10),
  ('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'c2', 'wacht_op_goedkeuring', 100, 10),
  ('20000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'c3', 'goedgekeurd', 100, 10)
on conflict (id) do nothing;

-- T1: activatie werkt als de vlag uit staat.
do $$
declare r public.ads_campaigns;
begin
  r := public.ads_claim_activation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'voorstel', 'wacht_op_goedkeuring');
  if r.status <> 'wacht_op_goedkeuring' then raise exception 'T1 mislukt: status %', r.status; end if;
  raise notice 'T1 ok: activatie met vlag uit';
end $$;

-- T2: activatie wordt geweigerd als de vlag aan staat, en de status blijft ongewijzigd.
do $$
declare msg text; st text;
begin
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  begin
    perform public.ads_claim_activation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', 'wacht_op_goedkeuring', 'goedgekeurd');
    raise exception 'T2 mislukt: activatie is toegestaan met actieve vlag';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'killswitch_actief' then raise exception 'T2 mislukt: verkeerde fout %', msg; end if;
  end;
  select status into st from public.ads_campaigns where id = '20000000-0000-0000-0000-000000000002';
  if st <> 'wacht_op_goedkeuring' then raise exception 'T2 mislukt: status veranderd naar %', st; end if;
  raise notice 'T2 ok: activatie geblokkeerd door actieve vlag, status onveranderd';
end $$;

-- T3: ontbrekende vlag-rij is fail-closed (geweigerd met killswitch_ontbreekt).
do $$
declare msg text;
begin
  begin
    perform public.ads_claim_activation('00000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000003', 'goedgekeurd', 'actief');
    raise exception 'T3 mislukt: activatie zonder vlag-rij is toegestaan';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'killswitch_ontbreekt' then raise exception 'T3 mislukt: verkeerde fout %', msg; end if;
  end;
  raise notice 'T3 ok: ontbrekende vlag-rij blokkeert activatie';
end $$;

-- T4: statusconditie wordt afgedwongen; een verkeerde from-status geeft een fout, geen stille succes.
do $$
declare msg text;
begin
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', false);
  begin
    perform public.ads_claim_activation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'goedgekeurd', 'actief');
    raise exception 'T4 mislukt: activatie met verkeerde from-status geeft geen fout';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'status_onjuist' then raise exception 'T4 mislukt: verkeerde fout %', msg; end if;
  end;
  raise notice 'T4 ok: verkeerde from-status geeft een fout';
end $$;

-- T5: atomische Meta-claim. Tweede claim op dezelfde campagne faalt.
update public.ads_campaigns set status = 'goedgekeurd' where id = '20000000-0000-0000-0000-000000000003';
do $$
declare first public.ads_campaigns; msg text;
begin
  first := public.ads_claim_meta_creation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003');
  if first.meta_create_claimed_at is null then raise exception 'T5 mislukt: claim niet gezet'; end if;
  begin
    perform public.ads_claim_meta_creation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003');
    raise exception 'T5 mislukt: tweede claim is toegestaan (dubbele campagne mogelijk)';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'claim_mislukt' then raise exception 'T5 mislukt: verkeerde fout %', msg; end if;
  end;
  raise notice 'T5 ok: tweede Meta-claim geweigerd';
end $$;

-- T6: Meta-claim geblokkeerd door actieve killswitch.
update public.ads_campaigns set status = 'goedgekeurd', meta_create_claimed_at = null
 where id = '20000000-0000-0000-0000-000000000003';
do $$
declare msg text;
begin
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  begin
    perform public.ads_claim_meta_creation('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003');
    raise exception 'T6 mislukt: Meta-claim toegestaan met actieve killswitch';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'killswitch_actief' then raise exception 'T6 mislukt: verkeerde fout %', msg; end if;
  end;
  raise notice 'T6 ok: Meta-claim geblokkeerd door killswitch';
end $$;

-- T7: auditregel zonder campagne (killswitch-actie) is mogelijk.
do $$
begin
  insert into public.ads_audit_log (user_id, approved_by_user_id, ads_campaign_id, action, result, new_value)
  values ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', null, 'kill_switch', 'success', '{"active": true}');
  raise notice 'T7 ok: audit zonder campagne-ID wordt geaccepteerd';
end $$;

-- T8: RLS. Een gebruiker ziet alleen de eigen vlag-rij.
do $$
declare n integer;
begin
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
  select count(*) into n from public.ads_killswitch;
  if n <> 1 then raise exception 'T8 mislukt: gebruiker A ziet % vlag-rijen (verwacht 1)', n; end if;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
  select count(*) into n from public.ads_killswitch;
  if n <> 0 then raise exception 'T8 mislukt: gebruiker B ziet % vlag-rijen (verwacht 0)', n; end if;
  reset role;
  raise notice 'T8 ok: RLS op ads_killswitch';
end $$;

-- T9: anon en authenticated mogen de RPC's niet aanroepen.
do $$
begin
  if has_function_privilege('authenticated', 'public.ads_set_killswitch(uuid, boolean)', 'EXECUTE') then
    raise exception 'T9 mislukt: authenticated mag ads_set_killswitch aanroepen';
  end if;
  if has_function_privilege('anon', 'public.ads_claim_activation(uuid, uuid, text, text)', 'EXECUTE') then
    raise exception 'T9 mislukt: anon mag ads_claim_activation aanroepen';
  end if;
  raise notice 'T9 ok: RPC-rechten dichtgezet';
end $$;

-- T10: voortgang in het eigendomsregister. Een herhaalde activering (al aan) behoudt de voortgang;
--      een overgang van uit naar aan reset haar.
insert into public.ads_meta_objecten (meta_campaign_id, user_id, bevestigd_gepauzeerd_at)
values ('META-T10', '00000000-0000-0000-0000-000000000001', now())
on conflict (meta_campaign_id) do update set bevestigd_gepauzeerd_at = now();
do $$
declare v timestamptz;
begin
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  select bevestigd_gepauzeerd_at into v from public.ads_meta_objecten where meta_campaign_id = 'META-T10';
  if v is null then raise exception 'T10 mislukt: herhaalde activering reset de voortgang'; end if;

  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', false);
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  select bevestigd_gepauzeerd_at into v from public.ads_meta_objecten where meta_campaign_id = 'META-T10';
  if v is not null then raise exception 'T10 mislukt: nieuwe activering reset de voortgang niet'; end if;
  raise notice 'T10 ok: voortgang blijft bij retry en wordt gereset bij nieuwe activering';
end $$;

-- T11: het eigendomsregister is niet leesbaar voor clientrollen (geen RLS-gat).
do $$
declare n integer; blocked boolean := false;
begin
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
  begin
    select count(*) into n from public.ads_meta_objecten;
  exception when insufficient_privilege then
    blocked := true;
  end;
  reset role;
  if not blocked then raise exception 'T11 mislukt: authenticated kan het eigendomsregister lezen'; end if;
  raise notice 'T11 ok: eigendomsregister niet leesbaar voor clientrollen';
end $$;

-- Opruimen van de testvlag, zodat een volgende run schoon begint.
update public.ads_killswitch set active = false where user_id = '00000000-0000-0000-0000-000000000001';
