-- Regressietests voor de atomische goedkeuring (ads_request_approval, ads_approve_campaign, ads_reject_approval).
-- Draait op de LOKALE testdatabase. Elke test gooit een fout bij mislukking.

\set ON_ERROR_STOP 1

-- Killswitch voor gebruiker 1 uit, zodat de goedkeuringstests niet door een eerdere test worden geblokkeerd.
insert into public.ads_killswitch (user_id, active) values ('00000000-0000-0000-0000-000000000001', false)
on conflict (user_id) do update set active = false;

insert into public.ads_campaigns (id, user_id, channel_id, name, objective, status, lifetime_budget, daily_budget, targeting_json, website_url) values
  ('20000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'f1', 'bereik', 'voorstel', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null),
  ('20000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'f2', 'bereik', 'voorstel', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null),
  ('20000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'f3', 'bereik', 'voorstel', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null),
  ('20000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'f4', 'bereik', 'voorstel', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null)
on conflict (id) do update set status = 'voorstel', lifetime_budget = 200, daily_budget = 20, targeting_json = excluded.targeting_json, website_url = null;

-- A1: aanvragen zet de campagne op wacht_op_goedkeuring en legt een snapshot vast.
do $$
declare snap jsonb; st text;
begin
  snap := public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a1', now() + interval '15 minutes');
  select status into st from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000f1';
  if st <> 'wacht_op_goedkeuring' then raise exception 'A1 mislukt: status % (moet wacht_op_goedkeuring zijn)', st; end if;
  if snap->>'lifetime_budget' <> '200' or snap->>'daily_budget' <> '20' then raise exception 'A1 mislukt: snapshot onjuist %', snap; end if;
  raise notice 'A1 ok: aanvraag zet wacht_op_goedkeuring en legt snapshot vast';
end $$;

-- A2: een nieuwe aanvraag maakt het eerdere, nog openstaande token ongeldig.
do $$
begin
  perform public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a2', now() + interval '15 minutes');
  if (select approval_expires_at > now() from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a1') then
    raise exception 'A2 mislukt: eerder token is nog geldig na een nieuwe aanvraag';
  end if;
  raise notice 'A2 ok: nieuwe aanvraag maakt eerder token ongeldig';
end $$;

-- A3: een verlopen token wordt geweigerd, de status blijft ongewijzigd.
do $$
begin
  perform public.ads_approve_campaign('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a1', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f1')));
  raise exception 'A3 mislukt: verlopen token is geaccepteerd';
exception when others then
  if sqlerrm <> 'token_verlopen' then raise; end if;
  if (select status from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000f1') <> 'wacht_op_goedkeuring' then
    raise exception 'A3 mislukt: status veranderd na geweigerd token';
  end if;
  raise notice 'A3 ok: verlopen token wordt geweigerd, status blijft wacht_op_goedkeuring';
end $$;

-- A4: gewijzigde versie wordt geweigerd: het voorstel is na de aanvraag aangepast (directe wijziging).
do $$
begin
  update public.ads_campaigns set daily_budget = 25 where id = '20000000-0000-0000-0000-0000000000f1';
  perform public.ads_approve_campaign('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a2', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f1')));
  raise exception 'A4 mislukt: gewijzigde versie is goedgekeurd';
exception when others then
  if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
  if (select approval_token_used_at from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a2') is not null then
    raise exception 'A4 mislukt: token is verbruikt bij een geweigerde versie';
  end if;
  update public.ads_campaigns set daily_budget = 20 where id = '20000000-0000-0000-0000-0000000000f1';
  raise notice 'A4 ok: gewijzigde versie geweigerd, token niet verbruikt';
end $$;

-- A5: goedkeuren met de juiste versie is atomisch: status, token en auditregel tegelijk. Een tweede gebruik faalt.
do $$
declare v public.ads_campaigns; n int;
begin
  v := public.ads_approve_campaign('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a2', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f1')));
  if v.status <> 'goedgekeurd' then raise exception 'A5 mislukt: status % na goedkeuren', v.status; end if;
  if (select approval_token_used_at from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a2') is null then
    raise exception 'A5 mislukt: token niet verbruikt na goedkeuren';
  end if;
  select count(*) into n from public.ads_audit_log
    where ads_campaign_id = '20000000-0000-0000-0000-0000000000f1' and action = 'goedgekeurd' and result = 'success';
  if n <> 1 then raise exception 'A5 mislukt: goedkeuringsregel ontbreekt (%)', n; end if;
  raise notice 'A5 ok: goedkeuring atomisch (status, token en audit)';
end $$;

do $$
begin
  perform public.ads_approve_campaign('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f1',
    '30000000-0000-0000-0000-0000000000a2', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f1')));
  raise exception 'A5b mislukt: token tweemaal gebruikt';
exception when others then
  if sqlerrm not in ('token_gebruikt', 'status_onjuist') then raise; end if;
  raise notice 'A5b ok: token kan niet tweemaal worden gebruikt';
end $$;

-- A6: killswitch midden in de goedkeuring: de hele transactie rolt terug, token blijft onverbruikt.
do $$
begin
  perform public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f2',
    '30000000-0000-0000-0000-0000000000a3', now() + interval '15 minutes');
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  begin
    perform public.ads_approve_campaign('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f2',
      '30000000-0000-0000-0000-0000000000a3', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f2')));
    raise exception 'A6 mislukt: goedkeuring toegelaten met actieve killswitch';
  exception when others then
    if sqlerrm not like '%killswitch_actief%' then raise; end if;
  end;
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', false);
  if (select status from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000f2') <> 'wacht_op_goedkeuring' then
    raise exception 'A6 mislukt: status veranderd door geblokkeerde goedkeuring';
  end if;
  if (select approval_token_used_at from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a3') is not null then
    raise exception 'A6 mislukt: token verbruikt door geblokkeerde goedkeuring';
  end if;
  raise notice 'A6 ok: killswitch blokkeert goedkeuring zonder gedeeltelijke staat';
end $$;

-- A7: afwijzen is atomisch en zet de campagne terug naar voorstel; het token is daarna verbruikt.
do $$
declare v public.ads_campaigns;
begin
  v := public.ads_reject_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f2', '30000000-0000-0000-0000-0000000000a3');
  if v.status <> 'voorstel' then raise exception 'A7 mislukt: status % na afwijzen', v.status; end if;
  begin
    perform public.ads_reject_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f2', '30000000-0000-0000-0000-0000000000a3');
    raise exception 'A7b mislukt: token tweemaal gebruikt bij afwijzen';
  exception when others then
    if sqlerrm not in ('token_gebruikt', 'status_onjuist') then raise; end if;
  end;
  raise notice 'A7 ok: afwijzen atomisch, token niet herbruikbaar';
end $$;

-- Aanvraag voor A8 en A9 staat in een eigen blok: een DO-blok met EXCEPTION rolt bij een opgevangen fout alles terug.
do $$
begin
  perform public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f3',
    '30000000-0000-0000-0000-0000000000a4', now() + interval '15 minutes');
end $$;

-- A8: een token van een andere gebruiker wordt geweigerd (gebruiker 2 krijgt een inactieve vlag, zodat de tokencontrole wordt getest).
do $$
begin
  insert into public.ads_killswitch (user_id, active) values ('00000000-0000-0000-0000-000000000002', false)
  on conflict (user_id) do update set active = false;
  perform public.ads_approve_campaign('00000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-0000000000f3',
    '30000000-0000-0000-0000-0000000000a4', public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '20000000-0000-0000-0000-0000000000f3')));
  raise exception 'A8 mislukt: andere gebruiker kon goedkeuren';
exception when others then
  if sqlerrm <> 'token_ongeldig' then raise; end if;
  raise notice 'A8 ok: token van een andere gebruiker wordt geweigerd';
end $$;

-- A9: een verlopen token (tijd verstreken) wordt geweigerd bij afwijzen en goedkeuren.
do $$
begin
  update public.ads_audit_log set approval_expires_at = now() - interval '1 minute'
    where approval_token = '30000000-0000-0000-0000-0000000000a4';
  perform public.ads_reject_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f3', '30000000-0000-0000-0000-0000000000a4');
  raise exception 'A9 mislukt: verlopen token geaccepteerd bij afwijzen';
exception when others then
  if sqlerrm <> 'token_verlopen' then raise; end if;
  raise notice 'A9 ok: verlopen token geweigerd bij afwijzen';
end $$;

-- A10: de goedkeurings-RPC's zijn niet uitvoerbaar voor clientrollen.
do $$
begin
  if has_function_privilege('authenticated', 'public.ads_approve_campaign(uuid,uuid,uuid,jsonb)', 'execute')
     or has_function_privilege('authenticated', 'public.ads_reject_approval(uuid,uuid,uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.ads_request_approval(uuid,uuid,uuid,timestamptz)', 'execute') then
    raise exception 'A10 mislukt: authenticated mag goedkeuring-RPC uitvoeren';
  end if;
  raise notice 'A10 ok: goedkeuring-RPC''s alleen voor service_role';
end $$;

-- A11: afwijzen is toegestaan tijdens een actieve killswitch; token wordt verbruikt, campagne terug naar voorstel.
do $$
declare v public.ads_campaigns;
begin
  perform public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f4',
    '30000000-0000-0000-0000-0000000000a5', now() + interval '15 minutes');
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  v := public.ads_reject_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f4', '30000000-0000-0000-0000-0000000000a5');
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', false);
  if v.status <> 'voorstel' then raise exception 'A11 mislukt: status % na afwijzen tijdens killswitch', v.status; end if;
  if (select approval_token_used_at from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a5') is null then
    raise exception 'A11 mislukt: token niet verbruikt na afwijzen';
  end if;
  raise notice 'A11 ok: afwijzen werkt tijdens killswitch, token verbruikt, status voorstel';
end $$;

-- A12: afwijzen met een token van een andere eigenaar wordt ook tijdens killswitch geweigerd (eigenaarscontrole blijft).
do $$
begin
  perform public.ads_request_approval('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000f2',
    '30000000-0000-0000-0000-0000000000a6', now() + interval '15 minutes');
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', true);
  begin
    perform public.ads_reject_approval('00000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-0000000000f2', '30000000-0000-0000-0000-0000000000a6');
    raise exception 'A12 mislukt: andere eigenaar kon afwijzen';
  exception when others then
    if sqlerrm <> 'token_ongeldig' then raise; end if;
  end;
  perform public.ads_set_killswitch('00000000-0000-0000-0000-000000000001', false);
  if (select approval_token_used_at from public.ads_audit_log where approval_token = '30000000-0000-0000-0000-0000000000a6') is not null then
    raise exception 'A12 mislukt: token verbruikt door geweigerde afwijzing';
  end if;
  raise notice 'A12 ok: afwijzen door andere eigenaar geweigerd, ook tijdens killswitch';
end $$;
