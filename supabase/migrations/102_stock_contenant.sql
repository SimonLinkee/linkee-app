-- Linkee — migration 102 : type de contenant sur chaque ligne de stock (colis, palette, caisse, bac, sac…)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 071 et 098.
--
-- Pourquoi : pour une palette, compter « unités par colis × poids d'une unité » est trop compliqué. On saisit donc le NOMBRE de
-- contenants et le POIDS TOTAL d'un contenant. Le calcul du stock ne change pas : un contenant « au poids » est stocké comme
-- 1 unité (upc = 1) dont le poids (grammage, en g) est celui du contenant entier. Ainsi colis × upc × grammage = poids total,
-- et toutes les sorties, annulations et le planning continuent de fonctionner sans modification.
--   • « Colis »  : saisie détaillée (unités par colis × poids d'une unité), comme avant.
--   • tout autre contenant (Palette, Caisse, Bac, Sac, Autre) : poids total par contenant.

alter table public.stock_items add column if not exists container text not null default 'Colis';

-- Entrée de stock du terrain / de l'admin : la même fonction, avec le contenant en plus (dernier paramètre, facultatif)
drop function if exists public.add_stock_item(uuid, text, text, text, numeric, int, int, text, date, date);
create or replace function public.add_stock_item(
  p_city uuid, p_name text, p_category text, p_provenance text,
  p_grammage numeric, p_upc int, p_colis int, p_date_kind text, p_date date, p_day date default current_date,
  p_container text default 'Colis')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_name text := nullif(trim(p_name), '');
  v_cat text := nullif(trim(p_category), '');
  v_from text := nullif(trim(p_provenance), '');
  v_cont text := coalesce(nullif(trim(p_container), ''), 'Colis');
  v_g numeric;
  v_kg numeric;
  v_id uuid;
  v_mv uuid;
  v_items jsonb;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  if not (public.stock_in_city(p_city) or public.field_in_city(p_city)) then raise exception 'Accès refusé.'; end if;
  if v_name is null then raise exception 'Indiquez le nom du produit.'; end if;
  if v_cat is null then raise exception 'Indiquez la catégorie.'; end if;
  if v_from is null then raise exception 'Indiquez la provenance.'; end if;
  if p_grammage is null or p_grammage <= 0 then raise exception 'Indiquez le poids (d''une unité, ou total du contenant).'; end if;
  if p_upc is null or p_upc < 1 then raise exception 'Indiquez le nombre d''unités par colis.'; end if;
  if p_colis is null or p_colis < 1 then raise exception 'Indiquez le nombre de colis.'; end if;
  if p_date_kind is null or p_date_kind not in ('dlc', 'ddm') then raise exception 'Choisissez DLC ou DDM.'; end if;
  if p_date is null then raise exception 'Indiquez la date (DLC ou DDM).'; end if;
  v_g := round(p_grammage, 2);
  v_kg := round(p_colis * p_upc * v_g / 1000, 2);
  insert into public.stock_items (city_id, name, category, provenance, grammage, colis, upc, kg, ddm, dlc, container, updated_at)
  values (p_city, v_name, v_cat, v_from, v_g, p_colis, p_upc, v_kg,
          case when p_date_kind = 'ddm' then p_date end, case when p_date_kind = 'dlc' then p_date end, v_cont, now())
  returning id into v_id;
  v_items := jsonb_build_array(jsonb_build_object('id', v_id, 'produit', v_name, 'colis', p_colis, 'unites', p_colis * p_upc, 'kg', v_kg));
  insert into public.stock_movements (city_id, type, day, destination, items, created_by)
  values (p_city, 'entree', p_day, v_from, v_items, auth.uid())
  returning id into v_mv;
  return jsonb_build_object('movement_id', v_mv, 'id', v_id, 'total_kg', v_kg);
end $$;
revoke all on function public.add_stock_item(uuid, text, text, text, numeric, int, int, text, date, date, text) from public;
grant execute on function public.add_stock_item(uuid, text, text, text, numeric, int, int, text, date, date, text) to authenticated;

-- Compléter une référence : peut aussi changer le contenant (p_container vide = on garde celui de la ligne)
drop function if exists public.complete_stock_item(uuid, numeric, int, int, text, date);
create or replace function public.complete_stock_item(p_id uuid, p_grammage numeric, p_upc int, p_colis int, p_date_kind text default null, p_date date default null, p_container text default null)
returns public.stock_items
language plpgsql security definer set search_path = public as $$
declare it public.stock_items%rowtype; v_g numeric;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  select * into it from public.stock_items where id = p_id for update;
  if not found then raise exception 'Produit introuvable.'; end if;
  if not (public.stock_in_city(it.city_id) or public.field_in_city(it.city_id)) then raise exception 'Accès refusé.'; end if;
  if p_grammage is null or p_grammage <= 0 then raise exception 'Indiquez le poids (d''une unité, ou total du contenant).'; end if;
  if p_upc is null or p_upc < 1 then raise exception 'Indiquez le nombre d''unités par colis.'; end if;
  if p_colis is null or p_colis < 1 then raise exception 'Indiquez le nombre de colis.'; end if;
  if p_date_kind is null or p_date_kind not in ('dlc', 'ddm') then raise exception 'Choisissez DLC ou DDM.'; end if;
  if p_date is null then raise exception 'Indiquez la date (DLC ou DDM).'; end if;
  v_g := round(p_grammage, 2);
  update public.stock_items
     set grammage = v_g, upc = p_upc, colis = p_colis,
         kg = round(p_colis * p_upc * v_g / 1000, 2),
         dlc = case p_date_kind when 'dlc' then p_date else null end,
         ddm = case p_date_kind when 'ddm' then p_date else null end,
         container = coalesce(nullif(trim(p_container), ''), container),
         updated_at = now()
   where id = p_id returning * into it;
  return it;
end $$;
revoke all on function public.complete_stock_item(uuid, numeric, int, int, text, date, text) from public;
grant execute on function public.complete_stock_item(uuid, numeric, int, int, text, date, text) to authenticated;

select 'ok' as resultat;
