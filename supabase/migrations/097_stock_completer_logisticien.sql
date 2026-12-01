-- Linkee — migration 097 : le logisticien complète une référence du stock (poids d'une unité, unités par colis, nombre de colis, DLC / DDM)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 071.
--
-- Une entrée de stock saisie depuis « Ma journée » ne donne que le nom et le poids total : le stock la range en « 1 colis de 1 unité ».
-- Cette fonction permet au logisticien (ou à l'équipe Stock) de la détailler :
--   • poids d'une unité (en grammes / millilitres) ; unités par colis ; nombre de colis en stock ;
--   • une date limite : soit DLC, soit DDM (l'une remplace l'autre).
-- Le poids total de la référence est recalculé : colis × unités par colis × poids d'une unité.

create or replace function public.complete_stock_item(p_id uuid, p_grammage numeric, p_upc int, p_colis int, p_date_kind text default null, p_date date default null)
returns public.stock_items
language plpgsql security definer set search_path = public as $$
declare it public.stock_items%rowtype; v_g numeric;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  select * into it from public.stock_items where id = p_id for update;
  if not found then raise exception 'Produit introuvable.'; end if;
  if not (public.stock_in_city(it.city_id) or public.field_in_city(it.city_id)) then raise exception 'Accès refusé.'; end if;
  if p_grammage is null or p_grammage <= 0 then raise exception 'Indiquez le poids d''une unité (en grammes).'; end if;
  if p_upc is null or p_upc < 1 then raise exception 'Indiquez le nombre d''unités par colis.'; end if;
  if p_colis is null or p_colis < 1 then raise exception 'Indiquez le nombre de colis.'; end if;
  if p_date_kind is not null and p_date_kind not in ('dlc', 'ddm') then raise exception 'Type de date invalide (DLC ou DDM).'; end if;
  if p_date_kind is not null and p_date is null then raise exception 'Indiquez la date.'; end if;
  v_g := round(p_grammage, 2);
  update public.stock_items
     set grammage = v_g, upc = p_upc, colis = p_colis,
         kg = round(p_colis * p_upc * v_g / 1000, 2),
         dlc = case p_date_kind when 'dlc' then p_date when 'ddm' then null else dlc end,
         ddm = case p_date_kind when 'ddm' then p_date when 'dlc' then null else ddm end,
         updated_at = now()
   where id = p_id returning * into it;
  return it;
end $$;
revoke all on function public.complete_stock_item(uuid, numeric, int, int, text, date) from public;
grant execute on function public.complete_stock_item(uuid, numeric, int, int, text, date) to authenticated;

select 'ok' as resultat;
