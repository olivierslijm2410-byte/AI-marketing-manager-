-- Voorstellen kregen soms updated_at = null (campagne aangemaakt zonder tijdstip).
-- De bewerk-flow vergelijkt updated_at als optimistische lock; null blokkeerde elk opslaan.
-- Deze migratie vult bestaande rijen in, zet een default, en maakt de kolom verplicht.
-- Idempotent: opnieuw draaien verandert niets meer.

update public.ads_campaigns
  set updated_at = coalesce(created_at, now())
  where updated_at is null;

alter table public.ads_campaigns alter column updated_at set default now();
alter table public.ads_campaigns alter column updated_at set not null;
