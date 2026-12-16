-- Vastlegging van de publish-due-posts cron-job en de trigger-functie.
--
-- Deze job en functie bestonden al in productie maar stonden niet in de repo.
-- Deze migratie legt ze vast, zodat een nieuwe omgeving ze ook krijgt.
--
-- Let op:
--   * Het anon-token staat NIET in deze SQL. De functie leest het uit Vault.
--     Het secret moet eenmalig worden aangemaakt vóór deze migratie draait
--     (zie de instructie onderaan). Ontbreekt het, dan gooit de functie een
--     duidelijke fout in plaats van stilletjes requests zonder auth te sturen.
--   * Het uitvoeren van deze migratie zet de cron-job AAN (schedule actief),
--     ook als hij in productie nu uit staat.
--   * Idempotent: opnieuw draaien vervangt de functie en de job, geen duplicaten.
--   * Vereist: de tabel public.posts met de kolommen status, scheduled_at en
--     claimed_at, en de eerdere migraties (o.a. 20260726140000_create_posts.sql,
--     20260727094311_add_posts_rejection_reason.sql en
--     20260728120000_add_image_generation_fields_to_posts.sql) moeten al zijn
--     uitgevoerd, zodat de tabel bestaat voordat deze migratie draait.
--   * Verlopen claims (ouder dan 10 minuten) worden NIET opnieuw gepubliceerd:
--     ze worden op 'mislukt' met error_code 'uitkomst_onbekend' gezet, zodat een
--     mens Instagram controleert voordat de post opnieuw wordt ingepland.

-- Publicatie-foutvelden en pogingen. Bestaan in productie al, maar stonden niet in de repo.
alter table public.posts add column if not exists error_code text;
alter table public.posts add column if not exists error_message text;
alter table public.posts add column if not exists retry_count integer default 0;
alter table public.posts add column if not exists last_attempted_at timestamptz;

-- claimed_at bestaat in productie al, maar niet in de repo. Deze kolom hoort
-- bij de claim-logica van publish-post en de cron-filter hieronder.
alter table public.posts add column if not exists claimed_at timestamptz;

create extension if not exists pg_cron;
create extension if not exists pg_net;
create extension if not exists supabase_vault;

create or replace function public.trigger_publish_due_posts()
returns void
language plpgsql
security definer
set search_path = public, extensions
as $function$
declare
  due_post record;
  anon_key text;
begin
  select ds.decrypted_secret
    into anon_key
    from vault.decrypted_secrets ds
   where ds.name = 'publish_post_anon_key'
   limit 1;

  if anon_key is null or anon_key = '' then
    raise exception 'Vault-secret publish_post_anon_key ontbreekt of is leeg';
  end if;

  -- Verlopen claims: de publicatie kan al half gedaan zijn. Niet opnieuw
  -- publiceren, maar naar handmatige controle. Zelfde regel als in publish-post.
  update public.posts
     set status = 'mislukt',
         error_code = 'uitkomst_onbekend',
         error_message = 'Publicatie onderbroken; controleer Instagram handmatig voordat je opnieuw plant.'
   where status = 'gepland'
     and claimed_at < now() - interval '10 minutes';

  for due_post in
    select id
      from public.posts
     where status = 'gepland'
       and scheduled_at <= now()
       and claimed_at is null
  loop
    perform net.http_post(
      url := 'https://wlnfouhqxihcinlshamm.supabase.co/functions/v1/publish-post',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || anon_key
      ),
      body := jsonb_build_object('post_id', due_post.id)
    );
  end loop;
end;
$function$;

-- Job (her)plannen: eerst een eventuele bestaande job met dezelfde naam verwijderen,
-- dan opnieuw aanmaken. Zo blijft de migratie veilig om opnieuw te draaien.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'publish-due-posts') then
    perform cron.unschedule('publish-due-posts');
  end if;
end
$$;

-- LET OP: cron.schedule activeert de job, ook als hij in productie uit stond.
-- Opnieuw uitvoeren van deze migratie activeert hem dus opnieuw.
select cron.schedule(
  'publish-due-posts',
  '*/5 * * * *',
  $cron$SELECT public.trigger_publish_due_posts();$cron$
);

-- Eenmalig handmatig vóór deze migratie (NIET in de repo zetten):
--   select vault.create_secret('<anon key uit Supabase Settings > API>', 'publish_post_anon_key');
