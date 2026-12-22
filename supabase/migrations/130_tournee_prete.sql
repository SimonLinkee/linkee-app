-- Linkee — migration 130 : « Ta tournée est prête ».
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 122, 123 et 129.
--
-- Ville à plusieurs véhicules : le conducteur d'une tournée ne reçoit AUCUNE notification de planning tant que le
-- responsable logistique n'a pas cliqué « Ta tournée est prête » ; ensuite, ajouts, annulations et changements le
-- préviennent comme avant. Ville à un seul véhicule : rien ne change.
-- Aussi : choix du vélo (XL 03 / XL 04) et ordre de passage des arrêts générés.

do $$ begin
  if to_regprocedure('public.day_tour_list(uuid, date)') is null or to_regclass('public.planning_ecartes') is null
     or to_regprocedure('public.planning_recipients(uuid)') is null then
    raise exception 'Il manque des migrations : exécute d''abord les 122, 123 et 129 (lance le diagnostic pour les repérer).';
  end if;
end $$;

create table if not exists public.tour_published (
  city_id uuid not null references public.cities(id) on delete cascade,
  day date not null,
  number int not null,
  driver_id uuid references public.profiles(id) on delete set null,
  published_by uuid references public.profiles(id) on delete set null,
  published_at timestamptz not null default now(),
  primary key (city_id, day, number)
);
alter table public.tour_published enable row level security;
drop policy if exists tour_published_read on public.tour_published;
create policy tour_published_read on public.tour_published for select to authenticated using (public.staff_in_city(city_id));
grant select on public.tour_published to authenticated; -- écriture uniquement par publish_tour

-- Qui conduit la tournée (envoyée ou non) : sert aux droits
create or replace function public.tour_members(p_city uuid, p_day date, p_tour int) returns setof uuid
  language sql stable security definer set search_path = public as $$
  select p.id from public.profiles p
   where p.active and p.role = 'logisticien' and p.city_id = p_city
     and ((select count(*) from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service') < 2
          or p.id in (select t.driver_id from public.day_tour_list(p_city, p_day) t where t.number = p_tour and t.driver_id is not null))
$$;
revoke all on function public.tour_members(uuid, date, int) from public, anon, authenticated;

create or replace function public.tour_ready(p_city uuid, p_day date, p_tour int) returns boolean
  language sql stable security definer set search_path = public as $$
  select (select count(*) from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service') < 2
      or exists (select 1 from public.tour_published t where t.city_id = p_city and t.day = p_day and t.number = p_tour)
$$;
revoke all on function public.tour_ready(uuid, date, int) from public, anon, authenticated;

-- Qui prévenir : toutes les notifications de planning passent par ici
create or replace function public.tour_drivers(p_city uuid, p_day date, p_tour int) returns setof uuid
  language sql stable security definer set search_path = public as $$
  select m from public.tour_members(p_city, p_day, p_tour) m where public.tour_ready(p_city, p_day, p_tour)
$$;
revoke all on function public.tour_drivers(uuid, date, int) from public, anon, authenticated;

-- Le bouton « Ta tournée est prête »
create or replace function public.publish_tour(p_city uuid, p_day date, p_number int) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare t record; v_stops int; v_truck text;
begin
  if not coalesce(public.planner_in_city(p_city), false) then raise exception 'Accès refusé'; end if;
  if p_day < (now() at time zone 'Europe/Paris')::date then raise exception 'Cette journée est passée'; end if;
  perform pg_advisory_xact_lock(hashtext('day_tours:' || p_city::text || ':' || p_day::text));
  select * into t from public.day_tour_list(p_city, p_day) x where x.number = p_number limit 1;
  if not found then raise exception 'Tournée inconnue'; end if;
  if t.driver_id is null or not exists (select 1 from public.profiles where id = t.driver_id and active) then
    raise exception 'Choisis d''abord le conducteur de la tournée';
  end if;
  select count(*) into v_stops from public.collectes
   where city_id = p_city and scheduled_date = p_day and source = 'planning' and tour_no = p_number and status <> 'annule';
  if v_stops = 0 then raise exception 'Cette tournée n''a aucun arrêt'; end if;
  -- véhicule et conducteur du jour sont figés tels qu'ils sont envoyés
  insert into public.day_tours (city_id, day, number, vehicle_id, driver_id)
    select p_city, p_day, x.number, x.vehicle_id, x.driver_id from public.day_tour_list(p_city, p_day) x
    on conflict (city_id, day, number) do nothing;
  insert into public.tour_published (city_id, day, number, driver_id, published_by)
    values (p_city, p_day, p_number, t.driver_id, auth.uid())
    on conflict (city_id, day, number) do update set driver_id = excluded.driver_id, published_by = excluded.published_by, published_at = now();
  select name into v_truck from public.vehicles where id = t.vehicle_id;
  -- sans clé de regroupement : chaque envoi fait une nouvelle notification (et sonne sur le téléphone)
  perform public.notify(t.driver_id, p_city, 'planning', 'Ta tournée est prête',
    'Tournée ' || p_number || ' du ' || to_char(p_day, 'DD/MM') || ' : ' || v_stops || case when v_stops > 1 then ' arrêts' else ' arrêt' end
      || coalesce(' — ' || v_truck, ''), '/journee', null);
  return jsonb_build_object('stops', v_stops);
end $$;
revoke all on function public.publish_tour(uuid, date, int) from public, anon;
grant execute on function public.publish_tour(uuid, date, int) to authenticated;

-- ---------- Véhicule et conducteur : on ne prévient que si la tournée a été envoyée ----------
create or replace function public.set_day_tour(p_city uuid, p_day date, p_number int, p_field text, p_value uuid) returns void
  language plpgsql security definer set search_path = public as $$
declare
  v_before jsonb;
  v_old uuid;
  r record;
  v_date text;
  v_truck text;
begin
  if not coalesce(public.planner_in_city(p_city), false) then raise exception 'Accès refusé'; end if;
  if p_day is null or p_number is null or p_number < 1 or p_number > 20 then raise exception 'Tournée inconnue'; end if;
  if p_field = 'vehicle' then
    if p_value is not null and not exists (select 1 from public.vehicles where id = p_value and city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service')
      then raise exception 'Véhicule indisponible'; end if;
  elsif p_field = 'driver' then
    if p_value is not null and not exists (select 1 from public.profiles where id = p_value and city_id = p_city and active and role = 'logisticien')
      then raise exception 'Conducteur indisponible'; end if;
  else
    raise exception 'Choix inconnu';
  end if;
  perform pg_advisory_xact_lock(hashtext('day_tours:' || p_city::text || ':' || p_day::text));

  select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) into v_before from public.day_tour_list(p_city, p_day) t;
  -- la journée est figée telle qu'elle est affichée, puis modifiée
  insert into public.day_tours (city_id, day, number, vehicle_id, driver_id)
    select p_city, p_day, t.number, t.vehicle_id, t.driver_id from public.day_tour_list(p_city, p_day) t
    on conflict (city_id, day, number) do nothing;
  insert into public.day_tours (city_id, day, number) values (p_city, p_day, p_number) on conflict (city_id, day, number) do nothing;

  if p_field = 'vehicle' then
    select vehicle_id into v_old from public.day_tours where city_id = p_city and day = p_day and number = p_number;
    update public.day_tours set vehicle_id = v_old, updated_at = now() where city_id = p_city and day = p_day and number <> p_number and vehicle_id = p_value;
    update public.day_tours set vehicle_id = p_value, updated_at = now() where city_id = p_city and day = p_day and number = p_number;
  else
    select driver_id into v_old from public.day_tours where city_id = p_city and day = p_day and number = p_number;
    update public.day_tours set driver_id = v_old, updated_at = now() where city_id = p_city and day = p_day and number <> p_number and driver_id = p_value;
    update public.day_tours set driver_id = p_value, updated_at = now() where city_id = p_city and day = p_day and number = p_number;
  end if;

  -- prévenir les conducteurs concernés (journée en cours ou à venir)
  if p_day < (now() at time zone 'Europe/Paris')::date then return; end if;
  v_date := to_char(p_day, 'DD/MM');
  for r in
    select t.number, t.vehicle_id, t.driver_id, a.vehicle_id as old_vehicle, a.driver_id as old_driver
      from public.day_tour_list(p_city, p_day) t
      left join jsonb_to_recordset(v_before) as a(number int, vehicle_id uuid, driver_id uuid) on a.number = t.number
  loop
    select name into v_truck from public.vehicles where id = r.vehicle_id;
    if r.driver_id is distinct from r.old_driver then
      if public.tour_ready(p_city, p_day, r.number) and r.driver_id is distinct from auth.uid() and exists (select 1 from public.profiles where id = r.driver_id and active) then
        perform public.notify(r.driver_id, p_city, 'planning', 'Tu fais la tournée ' || r.number,
          'Le ' || v_date || coalesce(' — ' || v_truck, ''), '/journee', 'tour-driver:' || p_day || ':' || r.driver_id);
      end if;
      if public.tour_ready(p_city, p_day, r.number) and r.old_driver is distinct from auth.uid() and exists (select 1 from public.profiles where id = r.old_driver and active)
         and not exists (select 1 from public.day_tour_list(p_city, p_day) x where x.driver_id = r.old_driver) then
        perform public.notify(r.old_driver, p_city, 'planning', 'Changement de tournée',
          'Tu n''as plus de tournée le ' || v_date, '/journee', 'tour-driver:' || p_day || ':' || r.old_driver);
      end if;
    elsif r.vehicle_id is distinct from r.old_vehicle and public.tour_ready(p_city, p_day, r.number) and r.driver_id is distinct from auth.uid()
          and exists (select 1 from public.profiles where id = r.driver_id and active) then
      perform public.notify(r.driver_id, p_city, 'planning', 'Changement de véhicule',
        'Tournée ' || r.number || ' le ' || v_date || ' : ' || coalesce(v_truck, 'véhicule à confirmer'), '/journee', 'tour-truck:' || p_day || ':' || r.driver_id);
    end if;
  end loop;
end $$;
revoke all on function public.set_day_tour(uuid, date, int, text, uuid) from public, anon;
grant execute on function public.set_day_tour(uuid, date, int, text, uuid) to authenticated;

-- un conducteur garde le droit de planifier une sortie de stock pour sa tournée, envoyée ou non
create or replace function public.plan_stock_out(
  p_city uuid, p_day date, p_time time, p_dest_id uuid, p_dest_name text, p_planned jsonb, p_tour int default null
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
  v_multi boolean; -- (121)
  v_tour int;      -- (123) tournée qui charge (reste vide dans une ville à une seule tournée)
begin
  if auth.uid() is null then raise exception 'Non connecté'; end if;
  if not (public.field_in_city(p_city) or public.stock_in_city(p_city)) then raise exception 'Accès refusé'; end if;
  if p_day is null then raise exception 'Jour manquant'; end if;
  if p_day < current_date then raise exception 'Choisis aujourd''hui ou un jour à venir'; end if;
  if p_planned is null or jsonb_typeof(p_planned) <> 'array' or jsonb_array_length(p_planned) = 0 then
    raise exception 'Aucun produit à sortir';
  end if;

  -- (123) ville à plusieurs véhicules : on doit dire quelle tournée charge
  select count(*) >= 2 into v_multi from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service';
  if v_multi then
    select t.number into v_tour from public.day_tour_list(p_city, p_day) t where t.number = p_tour limit 1;
    if v_tour is null then raise exception 'Choisis la tournée qui doit charger'; end if;
    -- un conducteur ne planifie que pour SA tournée ; le responsable logistique et les admins choisissent librement
    if public.my_role()::text = 'logisticien' and not exists (select 1 from public.tour_members(p_city, p_day, v_tour) t where t = auth.uid()) then
      raise exception 'Tu peux planifier une sortie uniquement pour ta tournée';
    end if;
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

  insert into public.collectes (city_id, kind, label, scheduled_date, scheduled_time, sort_order, status, duration_min, planned_items, comment, tour_no)
  values (p_city, 'stock', 'Sortie de stock — ' || v_dest, p_day, p_time, 98, 'todo', 15, items_clean,
          'À prendre au dépôt pour ' || v_dest || ' : ' || summary, v_tour);

  if p_dest_id is not null then
    select id, comment into dep from public.collectes
      where city_id = p_city and scheduled_date = p_day and kind = 'dropoff' and beneficiary_id = p_dest_id
        and source = 'planning' and status <> 'annule'
        and (v_tour is null or tour_no is null or tour_no = v_tour) -- pas la dépose d'une autre tournée
      order by (tour_no = v_tour) desc nulls last, sort_order limit 1;
    if found then
      update public.collectes set comment = case when dep.comment is null or dep.comment = '' then v_note else dep.comment || ' — ' || v_note end,
             tour_no = coalesce(tour_no, v_tour) -- la livraison suit la tournée qui charge
        where id = dep.id;
      v_merged := true;
    end if;
  end if;

  if not v_merged then
    insert into public.collectes (city_id, kind, beneficiary_id, label, scheduled_date, scheduled_time, sort_order, status, duration_min, comment, tour_no)
    values (p_city, 'dropoff', p_dest_id, case when p_dest_id is null then v_dest else null end, p_day, p_time, 99, 'todo', 10, v_note, v_tour);
  end if;

  return jsonb_build_object('merged', v_merged, 'destination', v_dest, 'summary', summary);
end $$;
revoke all on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb, int) from public;
grant execute on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb, int) to authenticated;

-- ---------- Don déclaré : le conducteur est de nouveau prévenu (la 128 l'avait oublié) ----------
create or replace function public.trg_notify_declaration() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_name text; u uuid; v_kg numeric; v_body text; v_title text; c public.collectes%rowtype;
begin
  select name into v_name from public.partners where id = new.partner_id;
  select coalesce(sum((i->>'kg')::numeric), 0) into v_kg from jsonb_array_elements(new.items) i;
  v_title := case when to_jsonb(new)->>'declared_by' is null then 'Don déclaré par un partenaire' else 'Don saisi par un SuperCoordo' end;
  v_body := coalesce(v_name, 'Un partenaire')
    || case when v_kg > 0 then ' — ' || round(v_kg, 1) || ' kg déclarés' else ' — fichier joint' end
    || case when new.value is not null and new.value > 0 then ' · valeur ' || round(new.value, 2) || ' €' else '' end;
  for u in select * from public.planning_recipients(new.city_id) loop
    perform public.notify(u, new.city_id, 'request', v_title, v_body, '/planning', 'declaration:' || new.id);
  end loop;
  select * into c from public.collectes where id = new.collecte_id;
  if found and c.status = 'todo' and c.scheduled_date >= (now() at time zone 'Europe/Paris')::date then
    for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.tour_no) loop
      perform public.notify(u, c.city_id, 'request', v_title, v_body, '/journee', 'declaration:' || new.id);
    end loop;
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_declaration : %', sqlerrm;
  return null;
end $$;

-- ---------- Choix de la tournée d'un arrêt généré : « XL 04 » désigné, sinon immatriculation, nom, puis « vélo cargo » ----------
create or replace function public.tour_prefere(p_city uuid, p_day date, p_pref text) returns int
  language sql stable security definer set search_path = public as $$
  with p as (
    select regexp_replace(lower(coalesce(p_pref, '')), '[^a-z0-9]', '', 'g') as norm, substring(lower(coalesce(p_pref, '')) from 'xl[ -]*0*([0-9]+)') as xl,
           coalesce(p_pref, '') ~* 'v[ée]lo' as velo
  )
  select x.number from (
    select t.number,
           case
             when p.xl is not null and substring(lower(v.name || ' ' || coalesce(v.plate, '')) from 'xl[ -]*0*([0-9]+)') = p.xl then 1
             when length(regexp_replace(lower(coalesce(v.plate, '')), '[^a-z0-9]', '', 'g')) >= 5
                  and position(regexp_replace(lower(coalesce(v.plate, '')), '[^a-z0-9]', '', 'g') in p.norm) > 0 then 2
             when length(regexp_replace(lower(v.name), '[^a-z0-9]', '', 'g')) >= 5 and position(regexp_replace(lower(v.name), '[^a-z0-9]', '', 'g') in p.norm) > 0 then 3
             when p.velo and (v.fiche ->> 'type' = 'Vélo cargo' or v.name ~* 'v[ée]lo') then 4
           end as rang
      from p
      cross join public.day_tour_list(p_city, p_day) t
      join public.vehicles v on v.id = t.vehicle_id
  ) x
  where x.rang is not null
  order by x.rang, x.number
  limit 1
$$;
revoke all on function public.tour_prefere(uuid, date, text) from public, anon, authenticated;

-- L'ordre de passage (« ordre » du créneau du jour) place l'arrêt généré dans sa tournée
create or replace function public.trg_tour_prefere() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_pref text; v_creneaux jsonb; v_ordre int;
begin
  if new.auto_key is null or new.partner_id is null then return new; end if;
  select nullif(trim(fiche ->> 'vehiculePrefere'), ''), fiche -> 'creneaux' into v_pref, v_creneaux from public.partners where id = new.partner_id;
  if new.tour_no is null and v_pref is not null then
    new.tour_no := public.tour_prefere(new.city_id, new.scheduled_date, v_pref);
  end if;
  select min((s ->> 'ordre')::int) into v_ordre
    from jsonb_array_elements(coalesce(v_creneaux -> (array['lun','mar','mer','jeu','ven','sam','dim'])[extract(isodow from new.scheduled_date)::int], '[]'::jsonb)) s
   where s ->> 'ordre' ~ '^[0-9]+$';
  if v_ordre is not null then new.sort_order := v_ordre; end if;
  return new;
end $$;

notify pgrst, 'reload schema';
select 'ok' as resultat;
