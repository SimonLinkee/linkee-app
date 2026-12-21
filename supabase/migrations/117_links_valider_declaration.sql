-- Linkee — migration 117 : le Linker peut VALIDER ce que le partenaire a déclaré, ou compléter / corriger lui-même.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 089, 095 et 111.
--
-- Quand le Linker a récupéré les produits, il voit ce que le partenaire a déclaré depuis son lien (même jour : déclaration datée du jour
-- du Link, ou rattachée à une collecte de ce jour). Deux choix :
--   • « Je confirme » : les lignes du partenaire sont enregistrées telles quelles sur le Link (items_source = 'partenaire') et la valeur
--     déclarée par le partenaire devient la valeur du don du Link (si aucune n'est déjà saisie) ;
--   • « Je corrige » : il note lui-même ce qu'il a récupéré (items_source = 'linker'), comme avant.

alter table public.links add column if not exists items_source text check (items_source is null or items_source in ('partenaire', 'linker'));

-- Ce que le partenaire a déclaré pour ce Link (toutes ses déclarations du jour regroupées) ; rien si aucune. Seul le Linker du Link y a accès.
create or replace function public.link_declaration(p_link_id uuid)
returns table(declaration_ids uuid[], items jsonb, value numeric, note text, nb_files integer, last_at timestamptz)
language sql stable security definer set search_path = public as $$
  with m as (
    select d.* from public.links l
      join public.partner_declarations d on d.partner_id = l.partner_id
     where l.id = p_link_id and l.linker_id = auth.uid() and l.status in ('acceptee', 'collectee', 'livree')
       and (d.don_date = l.window_date
            or exists (select 1 from public.collectes c where c.id = d.collecte_id and c.scheduled_date = l.window_date))
  )
  select (select array_agg(m.id) from m),
         (select coalesce(jsonb_agg(e), '[]'::jsonb) from m, jsonb_array_elements(m.items) e),
         (select sum(m.value) from m),
         (select string_agg(m.note, ' · ') from m where nullif(trim(coalesce(m.note, '')), '') is not null),
         (select coalesce(sum(jsonb_array_length(coalesce(m.files, '[]'::jsonb))), 0)::int from m),
         (select max(m.created_at) from m)
   where exists (select 1 from m) $$;
revoke all on function public.link_declaration(uuid) from public;
grant execute on function public.link_declaration(uuid) to authenticated;

-- Enregistre ce que le Linker a récupéré ; p_validated = true : il confirme la déclaration du partenaire telle quelle
drop function if exists public.set_link_items(uuid, jsonb);
create or replace function public.set_link_items(p_link_id uuid, p_items jsonb, p_validated boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare it jsonb; clean jsonb := '[]'::jsonb; v_kg numeric; v_val numeric;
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
  if p_validated then
    select d.value into v_val from public.link_declaration(p_link_id) d;
    if not found then raise exception 'Aucune déclaration du partenaire à confirmer pour ce Link.'; end if;
  end if;
  update public.links set items = clean, items_source = case when p_validated then 'partenaire' else 'linker' end
   where id = p_link_id and linker_id = auth.uid() and status in ('acceptee', 'collectee');
  if not found then raise exception 'Action impossible sur ce Link.'; end if;
  -- la valeur du don déclarée par le partenaire devient celle du Link, sauf si l'antenne en a déjà saisi une
  if p_validated and coalesce(v_val, 0) > 0 then
    update public.links set don_value = v_val where id = p_link_id and don_value is null;
  end if;
end $$;
revoke all on function public.set_link_items(uuid, jsonb, boolean) from public;
grant execute on function public.set_link_items(uuid, jsonb, boolean) to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
