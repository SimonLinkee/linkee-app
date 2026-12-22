-- Linkee — migration 123 : tournées NUMÉROTÉES (Tournée 1, 2, 3…). Le véhicule et le conducteur d'une tournée se choisissent
-- jour par jour et peuvent être échangés. Remplace l'organisation « une colonne par véhicule » des migrations 120 à 122.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 120, 121 et 122.
-- Ne pas relancer les migrations 120 à 122 après celle-ci.

-- Sécurité : s'arrête ici, sans rien changer, si les migrations 120 à 122 ne sont pas passées.
do $$ begin
  perform public.planner_in_city(null::uuid);
  perform public.planning_recipients(null::uuid);
  perform 1 from public.collectes where false and vehicle_id is null;
end $$;

alter table public.collectes add column if not exists tour_no smallint;
create index if not exists collectes_tour_idx on public.collectes (city_id, scheduled_date, tour_no);

-- Le choix du jour. Tant qu'une journée n'a aucune ligne : la tournée n° N a le N-ième véhicule en service et son conducteur habituel.
create table if not exists public.day_tours (
  city_id uuid not null references public.cities(id) on delete cascade,
  day date not null,
  number smallint not null check (number between 1 and 20),
  vehicle_id uuid references public.vehicles(id) on delete set null,
  driver_id uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (city_id, day, number)
);
alter table public.day_tours enable row level security;
drop policy if exists day_tours_read on public.day_tours;
create policy day_tours_read on public.day_tours for select to authenticated using (public.staff_in_city(city_id));
-- pas d'écriture directe : tout passe par set_day_tour, qui gère les échanges et les notifications

-- Les tournées d'un jour. Même règle que l'appli (dayTours dans src/lib/tournees.ts).
create or replace function public.day_tour_list(p_city uuid, p_day date) returns table (number int, vehicle_id uuid, driver_id uuid)
  language sql stable security definer set search_path = public as $$
  with fleet as (
    select v.id, v.assigned_to, row_number() over (order by v.created_at, v.id)::int as n
      from public.vehicles v where v.city_id = p_city and coalesce(v.fiche->>'statut', 'En service') = 'En service'
  ), saved as (
    select t.number::int as num, t.vehicle_id as vid, t.driver_id as did from public.day_tours t where t.city_id = p_city and t.day = p_day
  )
  select s.num, f.id, s.did from saved s left join fleet f on f.id = s.vid
  union all
  select f.n, null::uuid, null::uuid from fleet f where exists (select 1 from saved) and not exists (select 1 from saved s where s.num = f.n)
  union all
  select f.n, f.id, f.assigned_to from fleet f where not exists (select 1 from saved)
$$;
revoke all on function public.day_tour_list(uuid, date) from public, anon, authenticated;

-- Qui prévenir pour un arrêt (ville à une seule tournée : tous les logisticiens, comme avant)
drop function if exists public.tour_drivers(uuid, date, uuid);
create or replace function public.tour_drivers(p_city uuid, p_day date, p_tour int) returns setof uuid
  language sql stable security definer set search_path = public as $$
  select p.id from public.profiles p
   where p.active and p.role = 'logisticien' and p.city_id = p_city
     and ((select count(*) from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service') < 2
          or p.id in (select t.driver_id from public.day_tour_list(p_city, p_day) t where t.number = p_tour and t.driver_id is not null))
$$;
revoke all on function public.tour_drivers(uuid, date, int) from public, anon, authenticated;

-- Changer le véhicule ou le conducteur d'une tournée. S'il est déjà sur une autre tournée ce jour-là, les deux sont échangés.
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
      if r.driver_id is distinct from auth.uid() and exists (select 1 from public.profiles where id = r.driver_id and active) then
        perform public.notify(r.driver_id, p_city, 'planning', 'Tu fais la tournée ' || r.number,
          'Le ' || v_date || coalesce(' — ' || v_truck, ''), '/journee', 'tour-driver:' || p_day || ':' || r.driver_id);
      end if;
      if r.old_driver is distinct from auth.uid() and exists (select 1 from public.profiles where id = r.old_driver and active)
         and not exists (select 1 from public.day_tour_list(p_city, p_day) x where x.driver_id = r.old_driver) then
        perform public.notify(r.old_driver, p_city, 'planning', 'Changement de tournée',
          'Tu n''as plus de tournée le ' || v_date, '/journee', 'tour-driver:' || p_day || ':' || r.old_driver);
      end if;
    elsif r.vehicle_id is distinct from r.old_vehicle and r.driver_id is distinct from auth.uid()
          and exists (select 1 from public.profiles where id = r.driver_id and active) then
      perform public.notify(r.driver_id, p_city, 'planning', 'Changement de véhicule',
        'Tournée ' || r.number || ' le ' || v_date || ' : ' || coalesce(v_truck, 'véhicule à confirmer'), '/journee', 'tour-truck:' || p_day || ':' || r.driver_id);
    end if;
  end loop;
end $$;
revoke all on function public.set_day_tour(uuid, date, int, text, uuid) from public, anon;
grant execute on function public.set_day_tour(uuid, date, int, text, uuid) to authenticated;

-- ---------- Notifications (reprises des migrations 121 et 122, par tournée au lieu du véhicule) ----------
create or replace function public.notify_tour(r public.collectes, p_key text, p_title text, p_body text) returns void
  language plpgsql security definer set search_path = public as $$
declare v_today date := (now() at time zone 'Europe/Paris')::date; u uuid; v_key text := p_key; v_title text := p_title; v_body text := p_body;
begin
  if r.scheduled_date < v_today then return; end if;
  if r.scheduled_date > v_today then
    v_key := 'planning:' || r.scheduled_date;
    v_title := 'Ton planning a été modifié';
    v_body := 'Le planning du ' || to_char(r.scheduled_date, 'DD/MM') || ' vient d''être mis à jour par l''équipe.';
  end if;
  for u in select * from public.tour_drivers(r.city_id, r.scheduled_date, r.tour_no) loop
    if u is distinct from auth.uid() then
      perform public.notify(u, r.city_id, 'planning', v_title, v_body, '/journee', v_key);
    end if;
  end loop;
end $$;

create or replace function public.trg_notify_collecte() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  r public.collectes%rowtype;
  v_name text;
  u uuid;
begin
  r := case when tg_op = 'DELETE' then old else new end;
  if r.source = 'manual' then return null; end if;
  if current_setting('linkee.generation', true) = 'on' then return null; end if;
  select coalesce((select name from public.partners where id = r.partner_id),
                  (select name from public.beneficiaries where id = r.beneficiary_id), r.label,
                  case r.kind when 'pause' then 'Pause déjeuner' when 'dechetterie' then 'Déchetterie' else 'Un arrêt' end) into v_name;

  if public.is_admin() or public.my_role()::text = 'resp_logistique' then -- (122) le responsable logistique modifie aussi le planning
    if tg_op = 'INSERT' then
      perform public.notify_tour(new, 'tour:' || new.id || ':add', 'Ajouté à ta tournée', v_name);
    elsif tg_op = 'DELETE' then
      perform public.notify_tour(old, 'tour:' || old.id || ':remove', 'Retiré de ta tournée', v_name);
    elsif new.tour_no is distinct from old.tour_no or new.scheduled_date is distinct from old.scheduled_date then
      perform public.notify_tour(old, 'tour:' || old.id || ':remove', 'Retiré de ta tournée',
        v_name || case when new.scheduled_date is distinct from old.scheduled_date then ' (déplacé au ' || to_char(new.scheduled_date, 'DD/MM') || ')' else '' end);
      perform public.notify_tour(new, 'tour:' || new.id || ':add', 'Ajouté à ta tournée', v_name);
    else
      if new.status = 'annule' and old.status is distinct from 'annule' then
        perform public.notify_tour(new, 'tour:' || new.id || ':cancel', 'Arrêt annulé', v_name || coalesce(' — ' || nullif(new.motif, ''), ''));
      elsif old.status = 'annule' and new.status = 'todo' then
        perform public.notify_tour(new, 'tour:' || new.id || ':back', 'Arrêt rétabli', v_name);
      end if;
      if new.partner_id is distinct from old.partner_id or new.beneficiary_id is distinct from old.beneficiary_id then
        perform public.notify_tour(new, 'tour:' || new.id || ':who', 'Arrêt modifié', v_name);
      end if;
      if new.fixed_time is distinct from old.fixed_time then
        perform public.notify_tour(new, 'tour:' || new.id || ':time', 'Horaire modifié',
          v_name || case when new.fixed_time is null then ' : plus d''heure fixée' else ' : à ' || left(new.fixed_time::text, 5) end);
      end if;
      if coalesce(new.comment, '') is distinct from coalesce(old.comment, '') then
        perform public.notify_tour(new, 'tour:' || new.id || ':comment', 'Commentaire modifié', v_name || coalesce(' : ' || nullif(new.comment, ''), ''));
      end if;
      if coalesce(new.team_note, '') is distinct from coalesce(old.team_note, '') and coalesce(new.team_note, '') <> '' then
        perform public.notify_tour(new, 'tour:' || new.id || ':note', 'Message de l''équipe', v_name || ' : ' || new.team_note);
      end if;
      if new.team_files is distinct from old.team_files then
        perform public.notify_tour(new, 'tour:' || new.id || ':files', 'Fichiers joints modifiés', v_name);
      end if;
      if coalesce(new.address, '') is distinct from coalesce(old.address, '') then
        perform public.notify_tour(new, 'tour:' || new.id || ':address', 'Adresse modifiée', v_name || coalesce(' : ' || nullif(new.address, ''), ''));
      end if;
      if new.planned_items is distinct from old.planned_items then
        perform public.notify_tour(new, 'tour:' || new.id || ':load', 'Liste à charger modifiée', v_name);
      end if;
      if new.sort_order is distinct from old.sort_order then
        perform public.notify_tour(new, 'order:' || new.scheduled_date, 'L''ordre de ta tournée a changé', 'Vérifie l''ordre des arrêts.');
      end if;
    end if;
  elsif tg_op = 'UPDATE' and new.status = 'annule' and old.status is distinct from 'annule'
        and coalesce(new.motif, '') not like 'Annulée par le partenaire%' then
    for u in select * from public.planning_recipients(new.city_id) loop
      perform public.notify(u, new.city_id, 'cancel', 'Collecte annulée sur le terrain',
        v_name || ' — ' || coalesce(nullif(new.motif, ''), 'sans motif'), '/planning', 'cancel:' || new.id);
    end loop;
    -- les autres conducteurs de la même tournée (pas celui qui vient d'annuler)
    for u in select * from public.tour_drivers(new.city_id, new.scheduled_date, new.tour_no) loop
      if u is distinct from auth.uid() then
        perform public.notify(u, new.city_id, 'cancel', 'Collecte annulée sur le terrain',
          v_name || ' — ' || coalesce(nullif(new.motif, ''), 'sans motif'), '/journee', 'cancel:' || new.id);
      end if;
    end loop;
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_collecte : %', sqlerrm;
  return null;
end $$;

create or replace function public.cancel_collecte_for_partner(p_partner uuid, p_collecte uuid, p_motif text) returns void
language plpgsql security definer set search_path = public as $$
declare
  c public.collectes%rowtype; v_at timestamptz; v_name text; v_motif text; u uuid; v_body text; v_when text;
  v_days text[] := array['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  v_months text[] := array['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
begin
  v_motif := left(trim(coalesce(p_motif, '')), 300);
  if length(v_motif) < 3 then raise exception 'Indiquez le motif de l''annulation.'; end if;
  select * into c from public.collectes where id = p_collecte for update;
  if not found or c.partner_id is distinct from p_partner then raise exception 'Cette collecte n''est pas la vôtre.'; end if;
  if c.kind not in ('partner', 'exceptionnel', 'demande_client') or c.source is distinct from 'planning' then
    raise exception 'Cette collecte ne peut pas être annulée ici : écrivez-nous au 07 87 65 42 60.';
  end if;
  if c.status = 'annule' then raise exception 'Cette collecte est déjà annulée.'; end if;
  if c.status <> 'todo' then raise exception 'Cette collecte a déjà eu lieu.'; end if;
  v_at := (c.scheduled_date + coalesce(c.scheduled_time, time '00:00')) at time zone 'Europe/Paris';
  if now() > v_at - interval '1 hour' then
    raise exception 'Il est trop tard pour annuler en ligne (moins d''1 heure avant la collecte) : écrivez-nous au 07 87 65 42 60.';
  end if;

  update public.collectes set status = 'annule', motif = 'Annulée par le partenaire : ' || v_motif where id = c.id;

  select name into v_name from public.partners where id = c.partner_id;
  v_when := v_days[extract(isodow from c.scheduled_date)::int] || ' ' || extract(day from c.scheduled_date)::int || ' ' || v_months[extract(month from c.scheduled_date)::int]
            || coalesce(' à ' || replace(left(c.scheduled_time::text, 5), ':', 'h'), '');
  v_body := coalesce(v_name, 'Un partenaire') || ' a annulé sa collecte du ' || v_when || '. Motif : ' || v_motif || '.';
  for u in select * from public.planning_recipients(c.city_id) loop
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/planning', 'cancel:' || c.id);
  end loop;
  for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.tour_no) loop -- (121) le conducteur de la tournée
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/journee', 'cancel:' || c.id);
  end loop;
end $$;

create or replace function public.trg_notify_declaration() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_name text; u uuid; v_kg numeric; v_body text; c public.collectes%rowtype;
begin
  select name into v_name from public.partners where id = new.partner_id;
  select coalesce(sum((i->>'kg')::numeric), 0) into v_kg from jsonb_array_elements(new.items) i;
  v_body := coalesce(v_name, 'Un partenaire')
    || case when v_kg > 0 then ' — ' || round(v_kg, 1) || ' kg déclarés' else ' — fichier joint' end
    || case when new.value is not null and new.value > 0 then ' · valeur ' || round(new.value, 2) || ' €' else '' end;
  for u in select * from public.planning_recipients(new.city_id) loop
    perform public.notify(u, new.city_id, 'request', 'Don déclaré par un partenaire', v_body, '/planning', 'declaration:' || new.id);
  end loop;
  select * into c from public.collectes where id = new.collecte_id;
  if found and c.status = 'todo' and c.scheduled_date >= (now() at time zone 'Europe/Paris')::date then
    for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.tour_no) loop
      perform public.notify(u, c.city_id, 'request', 'Don déclaré par un partenaire', v_body, '/journee', 'declaration:' || new.id);
    end loop;
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_declaration : %', sqlerrm;
  return null;
end $$;

create or replace function public.trg_notify_fiche() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_today date := (now() at time zone 'Europe/Paris')::date; v_what text[] := '{}'; c record; u uuid;
begin
  if coalesce(new.address, '') is distinct from coalesce(old.address, '') then v_what := array_append(v_what, 'adresse'); end if;
  if coalesce(new.fiche->'access', '{}') is distinct from coalesce(old.fiche->'access', '{}')
     or coalesce(new.fiche->>'accessNote', '') is distinct from coalesce(old.fiche->>'accessNote', '') then v_what := array_append(v_what, 'accès'); end if;
  if coalesce(new.fiche->'contacts', '[]') is distinct from coalesce(old.fiche->'contacts', '[]')
     or coalesce(new.fiche->>'tel', '') is distinct from coalesce(old.fiche->>'tel', '') then v_what := array_append(v_what, 'contacts'); end if;
  if coalesce(new.fiche->'passage', '{}') is distinct from coalesce(old.fiche->'passage', '{}') then v_what := array_append(v_what, 'checklist de passage'); end if;
  if cardinality(v_what) = 0 then return null; end if;

  for c in
    select distinct city_id, tour_no from public.collectes
     where source = 'planning' and status = 'todo' and scheduled_date = v_today
       and case when tg_table_name = 'partners' then partner_id = new.id else beneficiary_id = new.id end
  loop
    for u in select * from public.tour_drivers(c.city_id, v_today, c.tour_no) loop
      if u is distinct from auth.uid() then
        perform public.notify(u, c.city_id, 'planning', 'Fiche mise à jour', new.name || ' : ' || array_to_string(v_what, ', '),
          '/journee', 'fiche:' || new.id || ':' || v_today);
      end if;
    end loop;
  end loop;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_fiche : %', sqlerrm;
  return null;
end $$;

-- l'ancien choix « conducteur du véhicule » n'est plus utilisé
drop trigger if exists notify_driver_day on public.vehicle_day_drivers;
drop function if exists public.trg_notify_driver_day();

-- ---------- Un conducteur ne déplace pas un arrêt d'une tournée à l'autre ----------
create or replace function public.guard_collectes_logisticien() returns trigger
  language plpgsql set search_path = public as $$
begin
  if current_user = 'authenticated' and public.real_role() = 'logisticien' then
    if new.city_id is distinct from old.city_id
       or new.kind is distinct from old.kind
       or new.partner_id is distinct from old.partner_id
       or new.beneficiary_id is distinct from old.beneficiary_id
       or new.scheduled_date is distinct from old.scheduled_date
       or new.scheduled_time is distinct from old.scheduled_time
       or to_jsonb(new)->>'vehicle_id' is distinct from to_jsonb(old)->>'vehicle_id'
       or to_jsonb(new)->>'tour_no' is distinct from to_jsonb(old)->>'tour_no' then -- (123) un conducteur ne change pas de tournée un arrêt
      raise exception 'Le planning est géré par le responsable d''antenne';
    end if;
    if old.logisticien_id is not null and old.logisticien_id is distinct from auth.uid() then
      raise exception 'Cette collecte est attribuée à un autre logisticien';
    end if;
    if new.logisticien_id is not null and new.logisticien_id is distinct from auth.uid() then
      raise exception 'Une collecte ne peut être attribuée qu''à soi-même';
    end if;
  end if;
  return new;
end $$;

-- ---------- Sortie de stock : on choisit la tournée qui charge ----------
drop function if exists public.plan_stock_out(uuid, date, time, uuid, text, jsonb, uuid);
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
    if public.my_role()::text = 'logisticien' and not exists (select 1 from public.tour_drivers(p_city, p_day, v_tour) t where t = auth.uid()) then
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

-- ---------- Le responsable logistique peut aussi écrire un message ou joindre un fichier sur un arrêt (oubli de la migration 122) ----------
create or replace function public.trg_team_note() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.team_note is distinct from old.team_note then
    if auth.uid() is not null and not public.planner_in_city(new.city_id) then
      raise exception 'Seule l''équipe peut modifier ce commentaire';
    end if;
    if nullif(trim(coalesce(new.team_note, '')), '') is null then
      new.team_note := null; new.team_note_at := null; new.team_note_by := null;
    else
      new.team_note := trim(new.team_note); new.team_note_at := now(); new.team_note_by := auth.uid();
    end if;
  elsif new.team_note_at is distinct from old.team_note_at or new.team_note_by is distinct from old.team_note_by then
    new.team_note_at := old.team_note_at; new.team_note_by := old.team_note_by;   -- l'horodatage ne se modifie pas à la main
  end if;
  return new;
end $$;


create or replace function public.trg_team_files() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.team_files is distinct from old.team_files and auth.uid() is not null and not public.planner_in_city(new.city_id) then
    raise exception 'Seule l''équipe peut modifier les fichiers d''un arrêt';
  end if;
  return new;
end $$;


-- ---------- Reprise de ce qui était réparti par véhicule ----------
with fleet as (
  select id, city_id, assigned_to, row_number() over (partition by city_id order by created_at, id)::int as n
    from public.vehicles where coalesce(fiche->>'statut', 'En service') = 'En service'
), days as (
  select distinct f.city_id, d.day from public.vehicle_day_drivers d join fleet f on f.id = d.vehicle_id where d.day >= current_date
)
insert into public.day_tours (city_id, day, number, vehicle_id, driver_id)
select days.city_id, days.day, f.n, f.id,
       case when d.vehicle_id is not null then d.driver_id
            when exists (select 1 from public.vehicle_day_drivers x join fleet g on g.id = x.vehicle_id
                          where g.city_id = days.city_id and x.day = days.day and x.driver_id = f.assigned_to) then null
            else f.assigned_to end
  from days
  join fleet f on f.city_id = days.city_id
  left join public.vehicle_day_drivers d on d.vehicle_id = f.id and d.day = days.day
on conflict (city_id, day, number) do nothing;

with fleet as (
  select id, city_id, assigned_to, row_number() over (partition by city_id order by created_at, id)::int as n
    from public.vehicles where coalesce(fiche->>'statut', 'En service') = 'En service'
)
update public.collectes c set tour_no = f.n, vehicle_id = null from fleet f where c.vehicle_id = f.id and c.tour_no is null;

notify pgrst, 'reload schema';
select 'ok' as resultat;
