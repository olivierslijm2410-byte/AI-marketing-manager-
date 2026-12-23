-- Verwijderstatus in het eigendomsregister.
-- Een campagne telt pas als verwijderd wanneer Meta de verwijdering van DIT campagne-ID expliciet bevestigt.
-- De uitkomsten per object (campagne en onderdelen) worden apart bewaard, zodat handmatige controle
-- precies weet welke ID's nog open staan. De rij blijft staan voor audit en herstel.

alter table public.ads_meta_objecten
  add column if not exists verwijderd_bevestigd_at timestamptz,
  add column if not exists verwijder_uitkomsten jsonb not null default '[]'::jsonb;

-- Legt de verwijderuitkomst vast. Fout bij ontbrekende rij, zodat de aanroeper nooit ten onrechte succes ziet.
-- p_uitkomsten: [{ "id": "...", "label": "...", "bevestigd": true|false }, ...]
create or replace function public.ads_record_meta_deletion(
  p_user_id uuid, p_meta_campaign_id text, p_bevestigd boolean, p_uitkomsten jsonb
) returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  if p_meta_campaign_id is null or p_meta_campaign_id = '' or p_uitkomsten is null
     or jsonb_typeof(p_uitkomsten) <> 'array' then
    raise exception 'register_onbekend' using errcode = 'P0001';
  end if;

  update public.ads_meta_objecten set
    verwijderd_bevestigd_at = case when p_bevestigd then coalesce(verwijderd_bevestigd_at, now()) else verwijderd_bevestigd_at end,
    verwijder_uitkomsten = p_uitkomsten
  where meta_campaign_id = p_meta_campaign_id and user_id = p_user_id;

  get diagnostics n = row_count;
  if n <> 1 then raise exception 'register_onbekend' using errcode = 'P0001'; end if;
  return n;
end;
$$;

revoke all on function public.ads_record_meta_deletion(uuid, text, boolean, jsonb) from public, anon, authenticated;
grant execute on function public.ads_record_meta_deletion(uuid, text, boolean, jsonb) to service_role;
