-- Caption en afbeelding worden apart goedgekeurd.
-- Een post mag pas op 'goedgekeurd' als beide vlaggen waar zijn. Wijzigt de caption of de afbeelding,
-- dan vervalt de goedkeuring van dat onderdeel. Dit wordt afgedwongen in de database.

alter table public.posts
  add column if not exists caption_goedgekeurd boolean not null default false,
  add column if not exists afbeelding_goedgekeurd boolean not null default false;

-- Bestaande posts die al goedgekeurd, gepland of geplaatst zijn, behouden hun goedkeuring.
update public.posts
   set caption_goedgekeurd = true,
       afbeelding_goedgekeurd = true
 where status in ('goedgekeurd', 'gepland', 'geplaatst');

create or replace function public.posts_goedkeuring_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE' then
    if new.caption is distinct from old.caption then
      new.caption_goedgekeurd := false;
    end if;
    if new.image_url is distinct from old.image_url then
      new.afbeelding_goedgekeurd := false;
    end if;
  end if;

  if new.status = 'goedgekeurd' and (tg_op = 'INSERT' or old.status is distinct from 'goedgekeurd') then
    if not (new.caption_goedgekeurd and new.afbeelding_goedgekeurd) then
      raise exception 'Caption en afbeelding moeten apart goedgekeurd zijn voordat de post goedgekeurd kan worden'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists posts_goedkeuring_guard on public.posts;
create trigger posts_goedkeuring_guard
  before insert or update on public.posts
  for each row execute function public.posts_goedkeuring_guard();
