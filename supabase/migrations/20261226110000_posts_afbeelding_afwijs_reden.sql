-- Reden bij afwijzen van de afbeelding. Wordt door generate-image-prompt in de brief meegegeven.
-- Nog NIET toegepast op productie: eerst goedkeuren, daarna apply_migration.
alter table public.posts
  add column if not exists afbeelding_afwijs_reden text;
