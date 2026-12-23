-- Regressietests voor ads_update_proposal (voorstel bewerken). Draait op de LOKALE testdatabase
-- na de killswitch-regressie. Elke test gooit een fout bij mislukking.

\set ON_ERROR_STOP 1

-- Eigen testdata (gebruiker 1 en kanaal 1 komen uit ads-killswitch-regression.sql).
insert into public.ads_campaigns (id, user_id, channel_id, name, objective, status, lifetime_budget, daily_budget, targeting_json, updated_at) values
  ('20000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'e1', 'bereik', 'voorstel', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":["koffie"]}', '2026-12-01T10:00:00Z'),
  ('20000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'e2', 'bereik', 'wacht_op_goedkeuring', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', '2026-12-01T10:00:00Z'),
  ('20000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'e3', 'bereik', 'goedgekeurd', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', '2026-12-01T10:00:00Z')
on conflict (id) do update set status = excluded.status, updated_at = excluded.updated_at;

-- E1: een voorstel bewerken werkt, zet de nieuwe waarden en schrijft een audit-regel.
do $$
declare r public.ads_campaigns; n int;
begin
  r := public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', '2026-12-01T10:00:00Z',
    'e1 nieuw', 'verkeer', 120, 12, '{"locatie":"Utrecht","leeftijd_min":25,"leeftijd_max":45,"interesses":["koffie","brood"]}', 'https://example.com/');
  if r.status <> 'voorstel' then raise exception 'E1 mislukt: status % (moet voorstel blijven)', r.status; end if;
  if r.objective <> 'verkeer' or r.website_url <> 'https://example.com/' or r.lifetime_budget <> 120 then
    raise exception 'E1 mislukt: nieuwe waarden niet opgeslagen';
  end if;
  select count(*) into n from public.ads_audit_log
    where ads_campaign_id = '20000000-0000-0000-0000-0000000000e1' and action = 'voorstel_gewijzigd' and result = 'success';
  if n <> 1 then raise exception 'E1 mislukt: audit-regel ontbreekt (%)', n; end if;
  raise notice 'E1 ok: voorstel bewerkt, status blijft voorstel, audit-regel aanwezig';
end $$;

-- E2: een campagne die al in afwachting van goedkeuring is, mag niet meer worden gewijzigd.
do $$
begin
  perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e2', '2026-12-01T10:00:00Z',
    'e2', 'bereik', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
  raise exception 'E2 mislukt: wijziging van wacht_op_goedkeuring is toegelaten';
exception when others then
  if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
  raise notice 'E2 ok: wacht_op_goedkeuring is niet bewerkbaar';
end $$;

-- E3: een goedgekeurde campagne (en dus al goedgekeurde instellingen) mag niet worden gewijzigd.
do $$
begin
  perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e3', '2026-12-01T10:00:00Z',
    'e3', 'bereik', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
  raise exception 'E3 mislukt: wijziging van goedgekeurd is toegelaten';
exception when others then
  if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
  raise notice 'E3 ok: goedgekeurde campagne is niet bewerkbaar';
end $$;

-- E4: een verouderde updated_at (iemand heeft het voorstel al gewijzigd) wordt geweigerd.
do $$
begin
  perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', '2026-12-01T10:00:00Z',
    'e1', 'bereik', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
  raise exception 'E4 mislukt: verouderde updated_at is toegelaten';
exception when others then
  if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
  raise notice 'E4 ok: verouderd voorstel wordt geweigerd';
end $$;

-- E5: een andere gebruiker kan het voorstel niet bewerken (eigenaarscheck).
do $$
begin
  perform public.ads_update_proposal('00000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-0000000000e1', (select updated_at from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000e1'),
    'hack', 'bereik', 100, 10, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
  raise exception 'E5 mislukt: andere gebruiker kon bewerken';
exception when others then
  if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
  raise notice 'E5 ok: andere gebruiker kan niet bewerken';
end $$;

-- E6: ongeldige invoer wordt geweigerd (dagbudget > lifetime, leeftijd < 18, verkeer zonder URL, http-URL, te veel interesses).
do $$
declare v_updated timestamptz;
begin
  select updated_at into v_updated from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000e1';
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', v_updated,
      'x', 'bereik', 10, 20, '{"locatie":"A","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
    raise exception 'E6a mislukt: dagbudget > lifetime toegelaten';
  exception when others then if sqlerrm <> 'ongeldige_invoer' then raise; end if; end;
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', v_updated,
      'x', 'bereik', 100, 10, '{"locatie":"A","leeftijd_min":17,"leeftijd_max":40,"interesses":[]}', null);
    raise exception 'E6b mislukt: leeftijd 17 toegelaten';
  exception when others then if sqlerrm <> 'ongeldige_invoer' then raise; end if; end;
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', v_updated,
      'x', 'verkeer', 100, 10, '{"locatie":"A","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', null);
    raise exception 'E6c mislukt: verkeer zonder URL toegelaten';
  exception when others then if sqlerrm <> 'ongeldige_invoer' then raise; end if; end;
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', v_updated,
      'x', 'bereik', 100, 10, '{"locatie":"A","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}', 'http://example.com');
    raise exception 'E6d mislukt: http-URL toegelaten';
  exception when others then if sqlerrm <> 'ongeldige_invoer' then raise; end if; end;
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', v_updated,
      'x', 'bereik', 100, 10, '{"locatie":"A","leeftijd_min":20,"leeftijd_max":40,"interesses":["a","b","c","d","e","f"]}', null);
    raise exception 'E6e mislukt: 6 interesses toegelaten';
  exception when others then if sqlerrm <> 'ongeldige_invoer' then raise; end if; end;
  raise notice 'E6 ok: ongeldige invoer wordt geweigerd';
end $$;

-- E7: de functie is alleen voor service_role uitvoerbaar, niet voor authenticated.
do $$
begin
  if has_function_privilege('authenticated', 'public.ads_update_proposal(uuid,uuid,timestamptz,text,text,numeric,numeric,jsonb,text)', 'execute') then
    raise exception 'E7 mislukt: authenticated mag ads_update_proposal uitvoeren';
  end if;
  if not has_function_privilege('service_role', 'public.ads_update_proposal(uuid,uuid,timestamptz,text,text,numeric,numeric,jsonb,text)', 'execute') then
    raise exception 'E7 mislukt: service_role mag ads_update_proposal niet uitvoeren';
  end if;
  raise notice 'E7 ok: alleen service_role mag bewerken';
end $$;
