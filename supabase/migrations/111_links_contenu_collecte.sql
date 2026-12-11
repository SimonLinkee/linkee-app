-- Linkee — migration 111 : le Linker note ce qu'il a récupéré (denrée, produit, kg), comme le logisticien.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 110.

alter table public.links add column if not exists items jsonb;   -- [{ "denree": "Boulangerie", "name": "Pains spéciaux", "kg": 4.5 }, …]

create or replace function public.set_link_items(p_link_id uuid, p_items jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare it jsonb; clean jsonb := '[]'::jsonb; v_kg numeric;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then raise exception 'Liste invalide.'; end if;
  if jsonb_array_length(p_items) > 40 then raise exception 'Trop de lignes.'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    v_kg := round(coalesce(nullif(it ->> 'kg', '')::numeric, 0), 2);
    if v_kg <= 0 or v_kg > 1000 then raise exception 'Poids invalide.'; end if;
    clean := clean || jsonb_build_array(jsonb_build_object(
      'denree', left(coalesce(it ->> 'denree', 'Autres'), 60),
      'name', left(coalesce(it ->> 'name', ''), 120),
      'kg', v_kg));
  end loop;
  update public.links set items = clean
   where id = p_link_id and linker_id = auth.uid() and status in ('acceptee', 'collectee');
  if not found then raise exception 'Action impossible sur ce Link.'; end if;
end $$;
revoke all on function public.set_link_items(uuid, jsonb) from public;
grant execute on function public.set_link_items(uuid, jsonb) to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
