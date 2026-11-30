-- Linkee — migration 090 : le logisticien planifie une sortie de stock depuis « Ma journée » (onglet Stock)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 018, 047 et 071.
--
-- • Les ENTRÉES de stock du logisticien passent par add_stock (migration 071), déjà ouverte au terrain : rien à ajouter.
-- • Les SORTIES créent des arrêts dans le planning du jour choisi (une prise au stock + la dépose chez le destinataire).
--   Or le logisticien n'a pas le droit d'insérer dans « collectes » (réservé à l'admin) : cette fonction le fait à sa place,
--   après avoir tout vérifié côté base (sa ville, le destinataire, les produits et les colis réellement disponibles).
-- • Le stock ne baisse PAS à la planification : il baisse quand le logisticien confirme la prise dans sa journée (comme avant).
-- • Si le destinataire a déjà une dépose prévue ce jour-là, on n'ajoute que la prise au stock et on complète le commentaire.

create or replace function public.plan_stock_out(
  p_city uuid, p_day date, p_time time, p_dest_id uuid, p_dest_name text, p_planned jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  it jsonb;
  s public.stock_items%rowtype;
  n int;
  units int;
  items_clean jsonb := '[]'::jsonb;
  summary text := '';
  v_dest text;
  v_note text;
  dep record;
  v_merged boolean := false;
begin
  if auth.uid() is null then raise exception 'Non connecté'; end if;
  if not (public.field_in_city(p_city) or public.stock_in_city(p_city)) then raise exception 'Accès refusé'; end if;
  if p_day is null then raise exception 'Jour manquant'; end if;
  if p_day < current_date then raise exception 'Choisis aujourd''hui ou un jour à venir'; end if;
  if p_planned is null or jsonb_typeof(p_planned) <> 'array' or jsonb_array_length(p_planned) = 0 then
    raise exception 'Aucun produit à sortir';
  end if;

  if p_dest_id is not null then
    select name into v_dest from public.beneficiaries where id = p_dest_id and city_id = p_city and deleted_at is null;
    if v_dest is null then raise exception 'Destinataire inconnu'; end if;
  else
    v_dest := coalesce(nullif(trim(p_dest_name), ''), 'Autre bénéficiaire');
  end if;

  -- les produits et quantités sont relus dans le stock : on ne fait pas confiance aux poids envoyés par le téléphone
  for it in select * from jsonb_array_elements(p_planned) loop
    n := coalesce((it->>'colis')::int, 0);
    if n < 1 then raise exception 'Nombre de colis invalide'; end if;
    select * into s from public.stock_items where id = nullif(it->>'id', '')::uuid and city_id = p_city;
    if not found then raise exception 'Produit introuvable dans le stock'; end if;
    if n > s.colis then raise exception 'Il ne reste que % colis de « % »', s.colis, s.name; end if;
    units := n * s.upc;
    items_clean := items_clean || jsonb_build_array(jsonb_build_object(
      'id', s.id, 'name', s.name, 'category', coalesce(s.category, ''), 'colis', n, 'unites', units,
      'kg', round((units * s.grammage / 1000)::numeric, 2)));
    summary := summary || case when summary = '' then '' else ', ' end || s.name || ' (' || n || ' colis)';
  end loop;

  v_note := 'Livraison du stock : ' || summary;

  insert into public.collectes (city_id, kind, label, scheduled_date, scheduled_time, sort_order, status, duration_min, planned_items, comment)
  values (p_city, 'stock', 'Sortie de stock — ' || v_dest, p_day, p_time, 98, 'todo', 15, items_clean,
          'À prendre au dépôt pour ' || v_dest || ' : ' || summary);

  if p_dest_id is not null then
    select id, comment into dep from public.collectes
      where city_id = p_city and scheduled_date = p_day and kind = 'dropoff' and beneficiary_id = p_dest_id
        and source = 'planning' and status <> 'annule'
      order by sort_order limit 1;
    if found then
      update public.collectes set comment = case when dep.comment is null or dep.comment = '' then v_note else dep.comment || ' — ' || v_note end
        where id = dep.id;
      v_merged := true;
    end if;
  end if;

  if not v_merged then
    insert into public.collectes (city_id, kind, beneficiary_id, label, scheduled_date, scheduled_time, sort_order, status, duration_min, comment)
    values (p_city, 'dropoff', p_dest_id, case when p_dest_id is null then v_dest else null end, p_day, p_time, 99, 'todo', 10, v_note);
  end if;

  return jsonb_build_object('merged', v_merged, 'destination', v_dest, 'summary', summary);
end $$;
revoke all on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb) from public;
grant execute on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb) to authenticated;
