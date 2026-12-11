-- 115 : tous les partenaires « Link citoyen » (benevole_only) autorisent le sac à dos, et le restent.
-- Sans « sac à dos autorisé », un Link n'est proposé à aucun Linker (filtre de l'appli bénévole).

update public.partners set allow_backpack = true where benevole_only and allow_backpack is distinct from true;

create or replace function public.trg_partners_citoyen_backpack() returns trigger
  language plpgsql as $$
begin
  if new.benevole_only then new.allow_backpack := true; end if;
  return new;
end $$;
drop trigger if exists partners_citoyen_backpack on public.partners;
create trigger partners_citoyen_backpack before insert or update of benevole_only, allow_backpack on public.partners
  for each row execute function public.trg_partners_citoyen_backpack();

notify pgrst, 'reload schema';
