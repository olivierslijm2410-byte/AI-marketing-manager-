-- Regressietests voor ads_record_meta_deletion (verwijderstatus in het eigendomsregister).
-- Draait op de LOKALE testdatabase. Elke test gooit een fout bij mislukking.
\set ON_ERROR_STOP 1

insert into public.ads_meta_objecten (meta_campaign_id, user_id, campaign_id) values
  ('M-DEL-1', '00000000-0000-0000-0000-000000000001', null),
  ('M-DEL-2', '00000000-0000-0000-0000-000000000001', null),
  ('M-DEL-3', '00000000-0000-0000-0000-000000000001', null)
on conflict (meta_campaign_id) do update set verwijderd_bevestigd_at = null, verwijder_uitkomsten = '[]'::jsonb;

-- R1: bevestigde verwijdering zet de tijd en slaat de uitkomsten per object op.
do $$
declare n int;
begin
  n := public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-DEL-1', true,
    '[{"id":"M-DEL-1","label":"campagne","bevestigd":true},{"id":"AS1","label":"advertentieset","bevestigd":true}]'::jsonb);
  if n <> 1 then raise exception 'R1 mislukt: %, verwacht 1 rij', n; end if;
  if (select verwijderd_bevestigd_at is null from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-1') then
    raise exception 'R1 mislukt: verwijderd_bevestigd_at niet gezet';
  end if;
  if (select jsonb_array_length(verwijder_uitkomsten) from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-1') <> 2 then
    raise exception 'R1 mislukt: uitkomsten niet opgeslagen';
  end if;
  raise notice 'R1 ok: bevestigde verwijdering wordt vastgelegd met uitkomsten per object';
end $$;

-- R2: onbevestigde verwijdering laat de tijd leeg, maar legt de uitkomst wel vast (handmatige controle).
do $$
begin
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-DEL-2', false,
    '[{"id":"M-DEL-2","label":"campagne","bevestigd":false}]'::jsonb);
  if (select verwijderd_bevestigd_at is not null from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-2') then
    raise exception 'R2 mislukt: onbevestigde verwijdering gezet als verwijderd';
  end if;
  if (select jsonb_array_length(verwijder_uitkomsten) from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-2') <> 1 then
    raise exception 'R2 mislukt: uitkomst niet opgeslagen';
  end if;
  raise notice 'R2 ok: onbevestigde verwijdering blijft onverwijderd, uitkomst wel vastgelegd';
end $$;

-- R3: onbekend campagne-ID geeft een fout (geen stille 0 rijen).
do $$
begin
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-ONBEKEND', true, '[]'::jsonb);
  raise exception 'R3 mislukt: onbekend ID geaccepteerd';
exception when others then
  if sqlerrm <> 'register_onbekend' then raise; end if;
  raise notice 'R3 ok: onbekend campagne-ID wordt geweigerd';
end $$;

-- R4: een andere gebruiker kan de verwijdering van andermans campagne niet vastleggen; de rij blijft ongewijzigd.
do $$
begin
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000002', 'M-DEL-3', true,
    '[{"id":"M-DEL-3","label":"campagne","bevestigd":true}]'::jsonb);
  raise exception 'R4 mislukt: andere gebruiker kon verwijdering vastleggen';
exception when others then
  if sqlerrm <> 'register_onbekend' then raise; end if;
  if (select verwijderd_bevestigd_at is not null from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-3') then
    raise exception 'R4 mislukt: rij gewijzigd door andere gebruiker';
  end if;
  raise notice 'R4 ok: verwijdering van een andere eigenaar wordt geweigerd, rij onveranderd';
end $$;

-- R5: uitkomsten die geen array zijn, worden geweigerd.
do $$
begin
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-DEL-3', true, '{"geen":"array"}'::jsonb);
  raise exception 'R5 mislukt: niet-array uitkomsten geaccepteerd';
exception when others then
  if sqlerrm <> 'register_onbekend' then raise; end if;
  raise notice 'R5 ok: ongeldige uitkomsten worden geweigerd';
end $$;

-- R6: herhaalde bevestiging behoudt het eerste verwijdermoment (coalesce).
do $$
declare eerste timestamptz; tweede timestamptz;
begin
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-DEL-1', true,
    '[{"id":"M-DEL-1","label":"campagne","bevestigd":true}]'::jsonb);
  select verwijderd_bevestigd_at into eerste from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-1';
  perform pg_sleep(0.01);
  perform public.ads_record_meta_deletion('00000000-0000-0000-0000-000000000001', 'M-DEL-1', true,
    '[{"id":"M-DEL-1","label":"campagne","bevestigd":true}]'::jsonb);
  select verwijderd_bevestigd_at into tweede from public.ads_meta_objecten where meta_campaign_id = 'M-DEL-1';
  if eerste <> tweede then raise exception 'R6 mislukt: verwijdermoment overschreven'; end if;
  raise notice 'R6 ok: herhaalde bevestiging overschrijft het moment niet';
end $$;

-- R7: alleen service_role mag de verwijderstatus vastleggen.
do $$
begin
  if has_function_privilege('authenticated', 'public.ads_record_meta_deletion(uuid,text,boolean,jsonb)', 'execute')
     or has_function_privilege('anon', 'public.ads_record_meta_deletion(uuid,text,boolean,jsonb)', 'execute') then
    raise exception 'R7 mislukt: client-rol mag verwijderstatus vastleggen';
  end if;
  raise notice 'R7 ok: verwijderstatus alleen voor service_role';
end $$;
