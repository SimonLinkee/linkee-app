-- Linkee — migration 122 : nouveau rôle « Responsable logistique » (resp_logistique).
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 121.
--
-- Pour SA ville, il peut : modifier le Planning et les tournées (conducteurs compris), gérer le Stock et la Flotte, planifier une
-- sortie de stock sur le véhicule de son choix. Il reçoit les demandes, annulations et dons déclarés des partenaires.
-- Il n'a PAS accès aux fiches partenaires et associations en écriture, à la distribution, à la comptabilité, aux comptes.
-- Un conducteur, lui, ne planifie une sortie de stock que pour SON véhicule, et ne peut pas changer un arrêt de tournée.

alter type public.user_role add value if not exists 'resp_logistique';
-- (le nouveau rôle est comparé en texte dans tout ce script : Postgres n'autorise pas à l'utiliser dans la transaction qui le crée)

create or replace function public.logistics_in_city(c uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select coalesce(public.my_role()::text = 'resp_logistique' and public.my_city() = c, false) $$;

-- Qui planifie : les admins de la ville, plus le responsable logistique
create or replace function public.planner_in_city(c uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select coalesce(public.admin_in_city(c), false) or public.logistics_in_city(c) $$;

create or replace function public.staff_in_city(c uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select case
       when public.my_role()::text = 'admin_principal' then true
       when public.my_role()::text in ('admin_local', 'logisticien', 'resp_distribution', 'resp_logistique') then public.my_city() = c
       else false end $$;

create or replace function public.field_in_city(c uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select case
       when public.my_role()::text = 'admin_principal' then true
       when public.my_role()::text in ('admin_local', 'logisticien', 'resp_logistique') then public.my_city() = c
       else false end $$;

create or replace function public.stock_in_city(c uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select case
       when public.my_role()::text = 'admin_principal' then true
       when public.my_role()::text in ('admin_local', 'resp_logistique') then public.my_city() = c
       else false end $$;

-- Destinataires des nouvelles du planning : les admins, plus le responsable logistique de la ville
create or replace function public.planning_recipients(p_city uuid) returns setof uuid
  language sql stable security definer set search_path = public as $$
  select * from public.admin_recipients(p_city)
  union
  select id from public.profiles where active and role::text = 'resp_logistique' and city_id = p_city
$$;
revoke all on function public.planning_recipients(uuid) from public, anon, authenticated;

-- ---------- Droits d'écriture ----------
drop policy if exists collectes_insert on public.collectes;
create policy collectes_insert on public.collectes for insert to authenticated
  with check (public.planner_in_city(city_id));
drop policy if exists collectes_delete on public.collectes;
create policy collectes_delete on public.collectes for delete to authenticated
  using (public.planner_in_city(city_id));
drop policy if exists dset_write on public.day_settings;
create policy dset_write on public.day_settings for all to authenticated
  using (public.planner_in_city(city_id))
  with check (public.planner_in_city(city_id));
drop policy if exists tpl_write on public.checklist_templates;
create policy tpl_write on public.checklist_templates for all to authenticated
  using (public.planner_in_city(city_id))
  with check (public.planner_in_city(city_id));
drop policy if exists ovr_write on public.checklist_overrides;
create policy ovr_write on public.checklist_overrides for all to authenticated
  using (public.planner_in_city(city_id))
  with check (public.planner_in_city(city_id));
drop policy if exists vehicles_write on public.vehicles;
create policy vehicles_write on public.vehicles for all to authenticated
  using (public.planner_in_city(city_id))
  with check (public.planner_in_city(city_id));
drop policy if exists vev_delete on public.vehicle_events;
create policy vev_delete on public.vehicle_events for delete to authenticated
  using (created_by = auth.uid() or public.planner_in_city(city_id));
drop policy if exists vev_update_own on public.vehicle_events;
create policy vev_update_own on public.vehicle_events for update to authenticated
  using (created_by = auth.uid() or public.planner_in_city(city_id))
  with check (created_by = auth.uid() or public.planner_in_city(city_id));
drop policy if exists vdd_write on public.vehicle_day_drivers;
create policy vdd_write on public.vehicle_day_drivers for all to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_id and public.planner_in_city(v.city_id)))
  with check (exists (select 1 from public.vehicles v where v.id = vehicle_id and public.planner_in_city(v.city_id)));
drop policy if exists requests_admin on public.exceptional_requests;
create policy requests_admin on public.exceptional_requests for update to authenticated
  using (exists (select 1 from public.partners p where p.id = partner_id and public.planner_in_city(p.city_id)))
  with check (exists (select 1 from public.partners p where p.id = partner_id and public.planner_in_city(p.city_id)));
drop policy if exists storage_logistics_read on storage.objects;
create policy storage_logistics_read on storage.objects for select to authenticated
  using (bucket_id in ('documents', 'collecte-photos') and public.my_role()::text = 'resp_logistique');
drop policy if exists storage_logistics_photos on storage.objects;
create policy storage_logistics_photos on storage.objects for insert to authenticated
  with check (bucket_id = 'collecte-photos' and public.my_role()::text = 'resp_logistique');

-- ---------- Planning du mois (reprises des migrations 081 et 107, seul le contrôle d'accès change) ----------
create or replace function public.generate_planning_month(p_city uuid, p_month date)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month - 1 day')::date;
  v_from date;
  v_lyon boolean;
  v_label text;
  n int := 0;
  g public.planning_generations%rowtype;
  u uuid;
begin
  -- tâche automatique (pas d'utilisateur) ou Superadmin / Responsable d'antenne de la ville
  if auth.uid() is not null and not public.planner_in_city(p_city) then raise exception 'Accès refusé'; end if;

  select * into g from public.planning_generations where city_id = p_city and month = v_start;
  if found then
    return jsonb_build_object('already', true, 'generated_at', g.generated_at, 'stops_created', g.stops_created);
  end if;

  v_from := greatest(v_start, current_date);
  if v_from > v_end then return jsonb_build_object('already', false, 'stops_created', 0, 'reason', 'mois passé'); end if;
  select name = 'Lyon' into v_lyon from public.cities where id = p_city;
  perform set_config('linkee.generation', 'on', true);

  with days as (
    select d::date as day from generate_series(v_from, v_end, interval '1 day') d
  ),
  cand as (
    select dy.day, 'partner'::text as kind, p.id as partner_id, null::uuid as beneficiary_id, null::text as label,
           'p:' || p.id as auto_key, p.name as nm,
           coalesce(nullif(round((p.fiche->>'dureeCollecte')::numeric)::int, 0), 10) as dur,
           (select min(t) from public.planning_slot_opens(p.fiche->'creneaux', dy.day) t) as first_open
      from days dy
      cross join public.partners p
     where p.city_id = p_city and p.active and p.deleted_at is null and not p.benevole_only
       and p.fiche->>'rythme' = 'regulier'
    union all
    select dy.day, 'dropoff', null, b.id, null, 'b:' || b.id, b.name, 10,
           (select min(t) from public.planning_slot_opens(b.fiche->'creneaux', dy.day) t)
      from days dy
      cross join public.beneficiaries b
     where b.city_id = p_city and b.active and b.deleted_at is null
    union all
    select dy.day, 'dechetterie', null, null, 'Déchetterie', 'dechetterie', 'Déchetterie', 60,
           case extract(isodow from dy.day)::int when 2 then time '09:00' when 3 then time '10:00' end
      from days dy
     where v_lyon
  ),
  todo as (
    select c.*
      from cand c
     where c.first_open is not null
       and not exists (
         select 1 from public.collectes x
          where x.city_id = p_city and x.scheduled_date = c.day and x.source = 'planning'
            and (   (c.partner_id is not null and x.partner_id = c.partner_id)
                 or (c.beneficiary_id is not null and x.kind = 'dropoff' and x.beneficiary_id = c.beneficiary_id)
                 or (c.kind = 'dechetterie' and x.kind = 'dechetterie'))
       )
  ),
  ins as (
    insert into public.collectes (city_id, kind, partner_id, beneficiary_id, label, scheduled_date, scheduled_time,
                                  sort_order, status, duration_min, source, auto_key)
    select p_city, t.kind, t.partner_id, t.beneficiary_id, t.label, t.day, null,
           coalesce((select max(x.sort_order) + 1 from public.collectes x where x.city_id = p_city and x.scheduled_date = t.day), 0)
             + (row_number() over (partition by t.day order by t.first_open, t.nm))::int - 1,
           'todo', t.dur, 'planning', t.auto_key
      from todo t
    on conflict (city_id, scheduled_date, auto_key) where auto_key is not null do nothing
    returning 1
  )
  select count(*) into n from ins;

  perform set_config('linkee.generation', 'off', true);

  -- on ne marque le mois « généré » que s'il a produit quelque chose (une ville sans fiche pourra générer plus tard)
  if n > 0 then
    insert into public.planning_generations (city_id, month, generated_by, stops_created)
    values (p_city, v_start, auth.uid(), n)
    on conflict (city_id, month) do nothing;
  end if;

  return jsonb_build_object('already', false, 'stops_created', n, 'from', v_from, 'to', v_end);
end $$;

create or replace function public.complete_planning_month(p_city uuid, p_month date)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month - 1 day')::date;
  n int;
begin
  if auth.uid() is not null and not public.planner_in_city(p_city) then raise exception 'Accès refusé'; end if;
  n := public.gen_planning_stops(p_city, greatest(v_start, current_date), v_end, null, null);
  if n > 0 then
    insert into public.planning_generations (city_id, month, generated_by, stops_created)
    values (p_city, v_start, auth.uid(), n)
    on conflict (city_id, month) do update set stops_created = public.planning_generations.stops_created + excluded.stops_created;
  end if;
  return jsonb_build_object('stops_created', n);
end $$;

-- ---------- Un conducteur ne déplace pas un arrêt d'une tournée à l'autre (reprise de la migration 051) ----------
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
       or to_jsonb(new)->>'vehicle_id' is distinct from to_jsonb(old)->>'vehicle_id' then -- (122) un conducteur ne change pas de tournée un arrêt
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

-- ---------- Notifications (reprises des migrations 121 et 100) ----------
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
    elsif new.vehicle_id is distinct from old.vehicle_id or new.scheduled_date is distinct from old.scheduled_date then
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
    for u in select * from public.tour_drivers(new.city_id, new.scheduled_date, new.vehicle_id) loop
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

create or replace function public.trg_notify_request() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  v_city uuid; v_name text; u uuid; v_body text; v_via text; v_date text; v_when text;
  v_days text[] := array['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  v_months text[] := array['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
begin
  select city_id, name into v_city, v_name from public.partners where id = new.partner_id;
  v_via := case when coalesce(new.comment, '') ilike '%depuis le lien%' then 'via le QR code' else 'depuis son espace partenaire' end;
  v_date := v_days[extract(isodow from new.wished_date)::int] || ' ' || extract(day from new.wished_date)::int || ' ' || v_months[extract(month from new.wished_date)::int];
  v_when := v_date || coalesce(' à ' || replace(to_char(new.wished_time, 'HH24:MI'), ':', 'h'), '');
  v_body := coalesce(v_name, 'Un partenaire') || ' a demandé une collecte ' || v_via || ' pour le ' || v_when || '.'
    || coalesce(' Denrées : ' || new.denree || '.', '')
    || coalesce(' Volume estimé : ' || new.volume_kg || ' kg.', '');
  for u in select * from public.planning_recipients(v_city) loop
    perform public.notify_ack(u, v_city, 'request', 'Nouvelle demande de collecte', v_body, '/planning', 'request:' || new.id);
  end loop;
  for u in select id from public.profiles where active and role = 'logisticien' and city_id = v_city loop
    perform public.notify_ack(u, v_city, 'request', 'Nouvelle demande de collecte', v_body, '/journee', 'request:' || new.id);
  end loop;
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
  for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.vehicle_id) loop -- (121) le conducteur de la tournée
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
    for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.vehicle_id) loop
      perform public.notify(u, c.city_id, 'request', 'Don déclaré par un partenaire', v_body, '/journee', 'declaration:' || new.id);
    end loop;
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_declaration : %', sqlerrm;
  return null;
end $$;

-- ---------- Sortie de stock (reprise de la migration 121) ----------
create or replace function public.plan_stock_out(
  p_city uuid, p_day date, p_time time, p_dest_id uuid, p_dest_name text, p_planned jsonb, p_vehicle uuid default null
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
  v_vehicle uuid;  -- (121) véhicule qui charge (reste vide dans une ville à une seule tournée)
begin
  if auth.uid() is null then raise exception 'Non connecté'; end if;
  if not (public.field_in_city(p_city) or public.stock_in_city(p_city)) then raise exception 'Accès refusé'; end if;
  if p_day is null then raise exception 'Jour manquant'; end if;
  if p_day < current_date then raise exception 'Choisis aujourd''hui ou un jour à venir'; end if;
  if p_planned is null or jsonb_typeof(p_planned) <> 'array' or jsonb_array_length(p_planned) = 0 then
    raise exception 'Aucun produit à sortir';
  end if;

  -- (121) ville à plusieurs véhicules : on doit dire lequel charge
  select count(*) >= 2 into v_multi from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service';
  if v_multi then
    select id into v_vehicle from public.vehicles where id = p_vehicle and city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service';
    if v_vehicle is null then raise exception 'Choisis le véhicule qui doit charger'; end if;
    -- (122) un conducteur ne planifie que pour SON véhicule ; le responsable logistique et les admins choisissent librement
    if public.my_role()::text = 'logisticien' and not exists (select 1 from public.tour_drivers(p_city, p_day, v_vehicle) t where t = auth.uid()) then
      raise exception 'Tu peux planifier une sortie uniquement pour ton véhicule';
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

  insert into public.collectes (city_id, kind, label, scheduled_date, scheduled_time, sort_order, status, duration_min, planned_items, comment, vehicle_id)
  values (p_city, 'stock', 'Sortie de stock — ' || v_dest, p_day, p_time, 98, 'todo', 15, items_clean,
          'À prendre au dépôt pour ' || v_dest || ' : ' || summary, v_vehicle);

  if p_dest_id is not null then
    select id, comment into dep from public.collectes
      where city_id = p_city and scheduled_date = p_day and kind = 'dropoff' and beneficiary_id = p_dest_id
        and source = 'planning' and status <> 'annule'
        and (v_vehicle is null or vehicle_id is null or vehicle_id = v_vehicle) -- (121) pas une dépose d'un autre camion
      order by (vehicle_id = v_vehicle) desc nulls last, sort_order limit 1;
    if found then
      update public.collectes set comment = case when dep.comment is null or dep.comment = '' then v_note else dep.comment || ' — ' || v_note end,
             vehicle_id = coalesce(vehicle_id, v_vehicle) -- (121) la livraison suit le camion qui charge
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

notify pgrst, 'reload schema';
select 'ok' as resultat;
