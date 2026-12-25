-- Regressietests voor updated_at op ads_campaigns (optimistische lock bij bewerken).
-- Draait op de LOKALE testdatabase. Elke test gooit een fout bij mislukking.

\set ON_ERROR_STOP 1

insert into public.ads_killswitch (user_id, active) values ('00000000-0000-0000-0000-000000000001', false)
on conflict (user_id) do update set active = false;

-- U1: een nieuw voorstel zonder opgegeven updated_at krijgt automatisch een tijdstip.
insert into public.ads_campaigns (id, user_id, channel_id, name, objective, status, lifetime_budget, daily_budget, targeting_json)
values ('20000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
  'u1', 'bereik', 'voorstel', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}')
on conflict (id) do update set status = 'voorstel', updated_at = now();

do $$
begin
  if (select updated_at from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000e1') is null then
    raise exception 'U1 mislukt: updated_at is null bij een nieuw voorstel';
  end if;
  raise notice 'U1 ok: nieuw voorstel krijgt updated_at';
end $$;

-- U2: null in updated_at is niet meer toegestaan.
do $$
begin
  begin
    update public.ads_campaigns set updated_at = null where id = '20000000-0000-0000-0000-0000000000e1';
    raise exception 'U2 mislukt: updated_at null is toegestaan';
  exception when not_null_violation then
    raise notice 'U2 ok: null in updated_at wordt geweigerd';
  end;
end $$;

-- U3: opslaan met ongewijzigde waarden (met het actuele updated_at) slaagt.
do $$
declare cur timestamptz; res public.ads_campaigns;
begin
  select updated_at into cur from public.ads_campaigns where id = '20000000-0000-0000-0000-0000000000e1';
  res := public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', cur,
    'u1', 'bereik', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}'::jsonb, null);
  if res.updated_at is not distinct from cur then
    raise exception 'U3 mislukt: updated_at is niet ververst na opslaan';
  end if;
  raise notice 'U3 ok: ongewijzigd opslaan slaagt en ververst updated_at';
end $$;

-- U4: opslaan met een verouderd updated_at wordt geweigerd (lock blijft werken).
do $$
begin
  begin
    perform public.ads_update_proposal('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-0000000000e1', '2000-01-01'::timestamptz,
      'u1', 'bereik', 200, 20, '{"locatie":"Amsterdam","leeftijd_min":20,"leeftijd_max":40,"interesses":[]}'::jsonb, null);
    raise exception 'U4 mislukt: verouderd updated_at werd geaccepteerd';
  exception when others then
    if sqlerrm <> 'voorstel_gewijzigd' then raise; end if;
    raise notice 'U4 ok: verouderd updated_at wordt geweigerd';
  end;
end $$;
