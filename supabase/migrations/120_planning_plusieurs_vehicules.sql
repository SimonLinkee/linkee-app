-- Linkee — migration 120 : Planning avec plusieurs véhicules (ville test : Paris).
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque).
--
-- 1) Un arrêt peut être rattaché à un véhicule (collectes.vehicle_id). Sans véhicule = « point du jour » à affecter.
--    Le mode « plusieurs véhicules » ne s'active, côté appli, que pour une ville qui a au moins 2 véhicules « En service » dans Flotte :
--    les autres villes fonctionnent exactement comme avant (une seule tournée).
-- 2) Le conducteur d'un véhicule pour une journée précise (menu déroulant du Planning). Sans ligne pour ce jour-là, c'est le conducteur
--    habituel de la fiche du véhicule (vehicles.assigned_to) qui est proposé. Lecture : équipe de la ville ; écriture : administrateurs
--    de la ville (Superadmin, Comptabilité, Responsable d'antenne), comme pour le reste du Planning.
-- Le surnom du camion est le nom du véhicule dans Flotte.

alter table public.collectes add column if not exists vehicle_id uuid references public.vehicles(id) on delete set null;
create index if not exists collectes_vehicle_day on public.collectes (vehicle_id, scheduled_date);

create table if not exists public.vehicle_day_drivers (
  vehicle_id uuid not null references public.vehicles(id) on delete cascade,
  day date not null,
  driver_id uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (vehicle_id, day)
);
create index if not exists vehicle_day_drivers_day on public.vehicle_day_drivers (day);
alter table public.vehicle_day_drivers enable row level security;

drop policy if exists vdd_read on public.vehicle_day_drivers;
create policy vdd_read on public.vehicle_day_drivers for select to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_id and public.staff_in_city(v.city_id)));
drop policy if exists vdd_write on public.vehicle_day_drivers;
create policy vdd_write on public.vehicle_day_drivers for all to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_id and public.admin_in_city(v.city_id)))
  with check (exists (select 1 from public.vehicles v where v.id = vehicle_id and public.admin_in_city(v.city_id)));

-- 3) Le véhicule qu'un conducteur a ce jour-là (même règle que l'appli, voir src/lib/tournees.ts). Vide si la ville n'a qu'une
--    tournée ou si aucun véhicule ne lui est attribué. Usage interne à la base (fonction ci-dessous).
create or replace function public.driver_vehicle(p_driver uuid, p_city uuid, p_day date) returns uuid
  language sql stable security definer set search_path = public as $$
  with fleet as (
    select id, assigned_to, created_at from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service'
  ), jour as (
    select d.vehicle_id, d.driver_id from public.vehicle_day_drivers d join fleet f on f.id = d.vehicle_id where d.day = p_day
  )
  select f.id from fleet f left join jour j on j.vehicle_id = f.id
   where (select count(*) from fleet) >= 2
     and case when j.vehicle_id is not null then j.driver_id = p_driver
              else f.assigned_to = p_driver and not exists (select 1 from jour x where x.driver_id = p_driver) end
   order by f.created_at
   limit 1
$$;
revoke all on function public.driver_vehicle(uuid, uuid, date) from public, anon, authenticated;

-- 4) Sortie de stock planifiée par le conducteur (onglet Stock, migration 090) : les arrêts créés vont sur SA tournée,
--    sinon il ne les verrait pas. Seuls changements par rapport à la migration 090 : les lignes marquées (120).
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
  v_vehicle uuid; -- (120)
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
  v_vehicle := public.driver_vehicle(auth.uid(), p_city, p_day); -- (120)

  insert into public.collectes (city_id, kind, label, scheduled_date, scheduled_time, sort_order, status, duration_min, planned_items, comment, vehicle_id)
  values (p_city, 'stock', 'Sortie de stock — ' || v_dest, p_day, p_time, 98, 'todo', 15, items_clean,
          'À prendre au dépôt pour ' || v_dest || ' : ' || summary, v_vehicle);

  if p_dest_id is not null then
    select id, comment into dep from public.collectes
      where city_id = p_city and scheduled_date = p_day and kind = 'dropoff' and beneficiary_id = p_dest_id
        and source = 'planning' and status <> 'annule'
        and (v_vehicle is null or vehicle_id = v_vehicle) -- (120) on ne complète que la dépose de sa propre tournée
      order by sort_order limit 1;
    if found then
      update public.collectes set comment = case when dep.comment is null or dep.comment = '' then v_note else dep.comment || ' — ' || v_note end
        where id = dep.id;
      v_merged := true;
    end if;
  end if;

  if not v_merged then
    insert into public.collectes (city_id, kind, beneficiary_id, label, scheduled_date, scheduled_time, sort_order, status, duration_min, comment, vehicle_id)
    values (p_city, 'dropoff', p_dest_id, case when p_dest_id is null then v_dest else null end, p_day, p_time, 99, 'todo', 10, v_note, v_vehicle);
  end if;

  return jsonb_build_object('merged', v_merged, 'destination', v_dest, 'summary', summary);
end $$;
revoke all on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb) from public;
grant execute on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb) to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
