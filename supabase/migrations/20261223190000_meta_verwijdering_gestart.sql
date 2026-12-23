-- Duurzame markering dat een cleanup van een Meta-campagne is begonnen, vóór de eerste externe verwijderaanroep.
-- Een markering zonder verwijderbevestiging betekent: cleanup loopt of is onderbroken. De noodstop meldt dat nooit als volledig.
-- Geen rij-wijziging van bestaande data; NULL = geen cleanup gestart.
alter table public.ads_meta_objecten add column if not exists verwijdering_gestart_at timestamptz;
