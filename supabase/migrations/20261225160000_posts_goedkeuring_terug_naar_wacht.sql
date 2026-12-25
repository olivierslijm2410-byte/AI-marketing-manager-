-- Een goedgekeurde post die een nieuwe caption of afbeelding krijgt, gaat terug naar 'wacht_op_goedkeuring'.
-- Zo moeten caption en afbeelding opnieuw apart goedgekeurd worden.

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
    -- Een goedgekeurde post die weer wijzigt, moet opnieuw beoordeeld worden.
    if old.status = 'goedgekeurd'
       and (new.caption is distinct from old.caption or new.image_url is distinct from old.image_url)
       and new.status = 'goedgekeurd' then
      new.status := 'wacht_op_goedkeuring';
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
