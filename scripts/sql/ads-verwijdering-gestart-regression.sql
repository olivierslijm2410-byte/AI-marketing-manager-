-- Regressie: de cleanup-markering bestaat, is optioneel (NULL) en heeft geen default die cleanup veronderstelt.
\set ON_ERROR_STOP 1
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'ads_meta_objecten'
      and column_name = 'verwijdering_gestart_at' and is_nullable = 'YES' and column_default is null
  ) then
    raise exception 'G1 mislukt: markering verwijdering_gestart_at ontbreekt of heeft een default';
  end if;
  raise notice 'G1 ok: cleanup-markering bestaat en is leeg bij aanmaak';
end $$;
