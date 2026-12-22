-- Linkee — migration 125 : REGISTRE DES TOURNÉES. Chaque tournée reçoit un numéro unique (ex. PAR-2026-0001) et une fiche qui
-- garde le jour, le conducteur, le véhicule et tous les arrêts avec leurs produits.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 120 à 123.
--
-- La fiche suit la tournée le jour même et le lendemain (saisies tardives), puis elle est FIGÉE : supprimer un véhicule, un
-- conducteur, un partenaire ou un arrêt ne la change plus. Elle n'est modifiable par personne depuis l'appli.

do $$ begin
  perform 1 from public.day_tours where false;
  perform public.planner_in_city(null::uuid);
end $$;

create table if not exists public.tour_records (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,                 -- le numéro de la tournée
  city_id uuid not null,                    -- volontairement sans clé étrangère : la fiche survit à tout le reste
  city_name text,
  day date not null,
  tour_no smallint not null,                -- la couleur (Tournée 1, 2, 3…)
  vehicle_id uuid,
  vehicle_name text,
  vehicle_plate text,
  driver_id uuid,
  driver_name text,
  started_at timestamptz,                   -- début et fin de journée du conducteur
  closed_at timestamptz,
  stops jsonb not null default '[]'::jsonb,
  stops_total int not null default 0,
  stops_done int not null default 0,
  stops_cancelled int not null default 0,
  kg_collected numeric(12,2) not null default 0,
  kg_delivered numeric(12,2) not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (city_id, day, tour_no)
);
create index if not exists tour_records_city_day on public.tour_records (city_id, day desc);
alter table public.tour_records enable row level security;
drop policy if exists tour_records_read on public.tour_records;
create policy tour_records_read on public.tour_records for select to authenticated
  using (public.planner_in_city(city_id) or driver_id = auth.uid());

create table if not exists public.tour_record_counters (
  code text not null,
  annee int not null,
  dernier int not null,
  primary key (code, annee)
);
alter table public.tour_record_counters enable row level security;

-- Crée ou met à jour la fiche d'une tournée
create or replace function public.refresh_tour_record(p_city uuid, p_day date, p_tour int) returns void
  language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Europe/Paris')::date;
  r public.tour_records%rowtype;
  v_exists boolean;
  v_city_name text;
  v_vehicle uuid; v_driver uuid; v_vehicle_name text; v_plate text; v_driver_name text;
  v_started timestamptz; v_closed timestamptz;
  v_stops jsonb; v_total int; v_done int; v_cancelled int; v_in numeric; v_out numeric;
  v_code text; v_year int; v_n int;
begin
  if p_city is null or p_day is null or p_tour is null then return; end if;
  perform pg_advisory_xact_lock(hashtext('tour_record:' || p_city::text || ':' || p_day::text || ':' || p_tour::text));
  select * into r from public.tour_records where city_id = p_city and day = p_day and tour_no = p_tour;
  v_exists := found;
  if v_exists and p_day < v_today - 1 then return; end if; -- figée

  select coalesce(jsonb_agg(s.j order by s.sort_order, s.scheduled_time, s.created_at), '[]'::jsonb),
         count(*),
         count(*) filter (where s.status = 'collecte'),
         count(*) filter (where s.status = 'annule'),
         coalesce(sum(s.kg) filter (where s.status = 'collecte' and s.kind in ('partner', 'exceptionnel', 'demande_client', 'mission')), 0),
         coalesce(sum(s.kg) filter (where s.status = 'collecte' and s.kind = 'dropoff'), 0)
    into v_stops, v_total, v_done, v_cancelled, v_in, v_out
    from (
      select c.sort_order, c.scheduled_time, c.created_at, c.status, c.kind, i.kg,
             jsonb_build_object(
               'id', c.id, 'type', c.kind,
               'nom', coalesce(p.name, b.name, c.label, case c.kind when 'pause' then 'Pause déjeuner' when 'dechetterie' then 'Déchetterie' else 'Arrêt' end),
               'adresse', coalesce(nullif(c.address, ''), p.address, b.address),
               'heure_prevue', left(c.scheduled_time::text, 5), 'heure_fixe', left(c.fixed_time::text, 5),
               'statut', c.status, 'fait_le', c.done_at, 'fait_par', pr.full_name,
               'motif', c.motif, 'commentaire', c.comment, 'message_equipe', c.team_note,
               'valeur_don', c.don_value, 'kg', i.kg, 'produits', i.list, 'produits_prevus', c.planned_items,
               'photos', c.photo_paths) as j
        from public.collectes c
        left join public.partners p on p.id = c.partner_id
        left join public.beneficiaries b on b.id = c.beneficiary_id
        left join public.profiles pr on pr.id = c.logisticien_id
        cross join lateral (
          select coalesce(sum(x.kg), 0) as kg,
                 coalesce(jsonb_agg(jsonb_build_object('categorie', x.denree, 'nom', x.name, 'kg', x.kg, 'quantite', x.quantity, 'unite', x.unit) order by x.created_at), '[]'::jsonb) as list
            from public.collecte_items x where x.collecte_id = c.id
        ) i
       where c.city_id = p_city and c.scheduled_date = p_day and c.tour_no = p_tour and c.source = 'planning'
    ) s;

  if not v_exists and v_total = 0 then return; end if; -- un numéro n'est attribué qu'à une tournée qui a des arrêts

  if v_exists and p_day < v_today and not exists (select 1 from public.day_tours where city_id = p_city and day = p_day) then
    -- la veille, sans choix enregistré : on ne recalcule pas avec les affectations d'aujourd'hui
    v_vehicle := r.vehicle_id; v_driver := r.driver_id;
    v_vehicle_name := r.vehicle_name; v_plate := r.vehicle_plate; v_driver_name := r.driver_name;
  else
    select t.vehicle_id, t.driver_id into v_vehicle, v_driver from public.day_tour_list(p_city, p_day) t where t.number = p_tour limit 1;
    select name, plate into v_vehicle_name, v_plate from public.vehicles where id = v_vehicle;
    select coalesce(nullif(full_name, ''), 'Sans nom') into v_driver_name from public.profiles where id = v_driver;
  end if;
  select started_at, closed_at into v_started, v_closed from public.day_sessions where logisticien_id = v_driver and day = p_day;

  if v_exists then
    update public.tour_records set
      vehicle_id = v_vehicle, vehicle_name = v_vehicle_name, vehicle_plate = v_plate, driver_id = v_driver, driver_name = v_driver_name,
      started_at = v_started, closed_at = v_closed, stops = v_stops, stops_total = v_total, stops_done = v_done,
      stops_cancelled = v_cancelled, kg_collected = v_in, kg_delivered = v_out, updated_at = now()
    where id = r.id;
    return;
  end if;

  select name into v_city_name from public.cities where id = p_city;
  v_code := upper(left(coalesce(v_city_name, 'XXX'), 3));
  v_year := extract(year from p_day)::int;
  insert into public.tour_record_counters as k (code, annee, dernier) values (v_code, v_year, 1)
    on conflict (code, annee) do update set dernier = k.dernier + 1
    returning k.dernier into v_n;

  insert into public.tour_records (ref, city_id, city_name, day, tour_no, vehicle_id, vehicle_name, vehicle_plate, driver_id, driver_name,
                                   started_at, closed_at, stops, stops_total, stops_done, stops_cancelled, kg_collected, kg_delivered)
  values (v_code || '-' || v_year || '-' || lpad(v_n::text, greatest(4, length(v_n::text)), '0'),
          p_city, v_city_name, p_day, p_tour, v_vehicle, v_vehicle_name, v_plate, v_driver, v_driver_name,
          v_started, v_closed, v_stops, v_total, v_done, v_cancelled, v_in, v_out);
end $$;
revoke all on function public.refresh_tour_record(uuid, date, int) from public, anon, authenticated;

-- ---------- Ce qui met la fiche à jour. Une erreur d'archivage ne doit jamais empêcher d'enregistrer. ----------
create or replace function public.trg_tour_record_collecte() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    perform public.refresh_tour_record(old.city_id, old.scheduled_date, old.tour_no);
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if (old.city_id, old.scheduled_date, old.tour_no) is distinct from (new.city_id, new.scheduled_date, new.tour_no) then
      perform public.refresh_tour_record(old.city_id, old.scheduled_date, old.tour_no);
    end if;
  end if;
  perform public.refresh_tour_record(new.city_id, new.scheduled_date, new.tour_no);
  return null;
exception when others then
  raise warning 'trg_tour_record_collecte : %', sqlerrm;
  return null;
end $$;
drop trigger if exists tour_record_collecte on public.collectes;
create trigger tour_record_collecte after insert or update or delete on public.collectes
  for each row execute function public.trg_tour_record_collecte();

create or replace function public.trg_tour_record_item() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_id uuid; c record;
begin
  if tg_op = 'DELETE' then v_id := old.collecte_id; else v_id := new.collecte_id; end if;
  select city_id, scheduled_date, tour_no into c from public.collectes where id = v_id;
  if found then perform public.refresh_tour_record(c.city_id, c.scheduled_date, c.tour_no); end if;
  return null;
exception when others then
  raise warning 'trg_tour_record_item : %', sqlerrm;
  return null;
end $$;
drop trigger if exists tour_record_item on public.collecte_items;
create trigger tour_record_item after insert or update or delete on public.collecte_items
  for each row execute function public.trg_tour_record_item();

create or replace function public.trg_tour_record_day_tour() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_tour_record(new.city_id, new.day, new.number);
  return null;
exception when others then
  raise warning 'trg_tour_record_day_tour : %', sqlerrm;
  return null;
end $$;
drop trigger if exists tour_record_day_tour on public.day_tours;
create trigger tour_record_day_tour after insert or update on public.day_tours
  for each row execute function public.trg_tour_record_day_tour();

create or replace function public.trg_tour_record_vehicle() returns trigger
  language plpgsql security definer set search_path = public as $$
declare r record; v_city uuid;
begin
  if tg_op = 'UPDATE' then
    if (new.name, new.plate, new.assigned_to, new.fiche->>'statut') is not distinct from (old.name, old.plate, old.assigned_to, old.fiche->>'statut') then
      return null;
    end if;
  end if;
  if tg_op = 'DELETE' then v_city := old.city_id; else v_city := new.city_id; end if;
  for r in select day, tour_no from public.tour_records where city_id = v_city and day >= (now() at time zone 'Europe/Paris')::date loop
    perform public.refresh_tour_record(v_city, r.day, r.tour_no);
  end loop;
  return null;
exception when others then
  raise warning 'trg_tour_record_vehicle : %', sqlerrm;
  return null;
end $$;
drop trigger if exists tour_record_vehicle on public.vehicles;
create trigger tour_record_vehicle after insert or update or delete on public.vehicles
  for each row execute function public.trg_tour_record_vehicle();

create or replace function public.trg_tour_record_session() returns trigger
  language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select city_id, day, tour_no from public.tour_records where driver_id = new.logisticien_id and day = new.day loop
    perform public.refresh_tour_record(r.city_id, r.day, r.tour_no);
  end loop;
  return null;
exception when others then
  raise warning 'trg_tour_record_session : %', sqlerrm;
  return null;
end $$;
drop trigger if exists tour_record_session on public.day_sessions;
create trigger tour_record_session after insert or update on public.day_sessions
  for each row execute function public.trg_tour_record_session();

-- ---------- Numéroter les tournées qui existent déjà (dans l'ordre des jours) ----------
do $$
declare r record;
begin
  -- essai à vide : arrête la migration ici si une requête de la fonction ne passe pas
  perform public.refresh_tour_record(id, date '2000-01-01', 20) from public.cities order by name limit 1;
  for r in select distinct city_id, scheduled_date as d, tour_no from public.collectes
            where source = 'planning' and tour_no is not null order by d, city_id, tour_no loop
    perform public.refresh_tour_record(r.city_id, r.d, r.tour_no);
  end loop;
end $$;

notify pgrst, 'reload schema';

select 'ok' as resultat, count(*) as tournees_numerotees, min(ref) as premier_numero, max(ref) as dernier_numero from public.tour_records;
