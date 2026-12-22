-- Linkee — migration 121 : le conducteur est prévenu de ce qui change sur SA tournée ; une sortie de stock désigne le véhicule qui charge.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 120 (et 090, 101).
--
-- 1) Dans une ville à plusieurs véhicules, seuls le ou les conducteurs de la tournée concernée sont prévenus. Ville à un seul
--    véhicule : tous les logisticiens de la ville, comme avant.
-- 2) Pour la journée en cours, une notification par arrêt et par changement, avec le nom du partenaire. Pour les jours à venir,
--    une seule « Ton planning a été modifié » par jour. Les horaires estimés recalculés par le Planning ne notifient pas.
-- 3) Annulation par le partenaire, don déclaré, fiche modifiée (adresse, accès, contacts, checklist) : le conducteur de la tournée.
-- 4) Sortie de stock : on choisit le véhicule qui charge (le paramètre p_vehicle).
-- Les nouvelles demandes de collecte (pas encore sur une tournée) restent envoyées à tous les logisticiens de la ville.

-- Sécurité : s'arrête ici, sans rien changer, si une colonne utilisée plus bas manque (migrations 073, 074, 077 non passées).
do $$ begin
  perform 1 from public.collectes where false and (vehicle_id is null or fixed_time is null or team_note is null or team_files is null or address is null or planned_items is null);
end $$;

-- Qui prévenir pour un arrêt : la même règle de conducteur que l'appli (src/lib/tournees.ts).
create or replace function public.tour_drivers(p_city uuid, p_day date, p_vehicle uuid) returns setof uuid
  language sql stable security definer set search_path = public as $$
  with fleet as (
    select id, assigned_to from public.vehicles where city_id = p_city and coalesce(fiche->>'statut', 'En service') = 'En service'
  ), jour as (
    select d.vehicle_id, d.driver_id from public.vehicle_day_drivers d join fleet f on f.id = d.vehicle_id where d.day = p_day
  ), who as (
    select case when j.vehicle_id is not null then j.driver_id
                when exists (select 1 from jour x where x.driver_id = f.assigned_to) then null
                else f.assigned_to end as id
      from fleet f left join jour j on j.vehicle_id = f.id
     where f.id = p_vehicle
  )
  select p.id from public.profiles p
   where p.active and p.role = 'logisticien' and p.city_id = p_city
     and ((select count(*) from fleet) < 2 or p.id in (select id from who))
$$;
revoke all on function public.tour_drivers(uuid, date, uuid) from public, anon, authenticated;

-- Prévenir la tournée d'un arrêt d'un changement : détaillé si c'est aujourd'hui, regroupé si c'est plus tard, rien si c'est passé.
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
  for u in select * from public.tour_drivers(r.city_id, r.scheduled_date, r.vehicle_id) loop
    if u is distinct from auth.uid() then
      perform public.notify(u, r.city_id, 'planning', v_title, v_body, '/journee', v_key);
    end if;
  end loop;
end $$;
revoke all on function public.notify_tour(public.collectes, text, text, text) from public, anon, authenticated;

-- Changements du planning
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

  if public.is_admin() then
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
  elsif tg_op = 'INSERT' and new.kind = 'stock' then
    -- sortie de stock planifiée par un conducteur : celui du camion qui doit charger est prévenu
    perform public.notify_tour(new, 'tour:' || new.id || ':add', 'Stock à charger', v_name);
  elsif tg_op = 'UPDATE' and new.status = 'annule' and old.status is distinct from 'annule'
        and coalesce(new.motif, '') not like 'Annulée par le partenaire%' then
    for u in select * from public.admin_recipients(new.city_id) loop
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

-- Annulation par le partenaire (reprise de la migration 101, seuls les destinataires logisticiens changent)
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
  for u in select * from public.admin_recipients(c.city_id) loop
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/planning', 'cancel:' || c.id);
  end loop;
  for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.vehicle_id) loop -- (121) le conducteur de la tournée
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/journee', 'cancel:' || c.id);
  end loop;
end $$;
revoke all on function public.cancel_collecte_for_partner(uuid, uuid, text) from public;
grant execute on function public.cancel_collecte_for_partner(uuid, uuid, text) to service_role;

-- Don déclaré par un partenaire (reprise de la migration 089) : le conducteur de la tournée est prévenu aussi
create or replace function public.trg_notify_declaration() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_name text; u uuid; v_kg numeric; v_body text; c public.collectes%rowtype;
begin
  select name into v_name from public.partners where id = new.partner_id;
  select coalesce(sum((i->>'kg')::numeric), 0) into v_kg from jsonb_array_elements(new.items) i;
  v_body := coalesce(v_name, 'Un partenaire')
    || case when v_kg > 0 then ' — ' || round(v_kg, 1) || ' kg déclarés' else ' — fichier joint' end
    || case when new.value is not null and new.value > 0 then ' · valeur ' || round(new.value, 2) || ' €' else '' end;
  for u in select * from public.admin_recipients(new.city_id) loop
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

-- Fiche d'un partenaire ou d'une association modifiée alors qu'il est à collecter / livrer aujourd'hui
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
    select distinct city_id, vehicle_id from public.collectes
     where source = 'planning' and status = 'todo' and scheduled_date = v_today
       and case when tg_table_name = 'partners' then partner_id = new.id else beneficiary_id = new.id end
  loop
    for u in select * from public.tour_drivers(c.city_id, v_today, c.vehicle_id) loop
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
drop trigger if exists notify_fiche on public.partners;
create trigger notify_fiche after update on public.partners for each row execute function public.trg_notify_fiche();
drop trigger if exists notify_fiche on public.beneficiaries;
create trigger notify_fiche after update on public.beneficiaries for each row execute function public.trg_notify_fiche();

-- Changement de conducteur pour aujourd'hui ou plus tard
create or replace function public.trg_notify_driver_day() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v record; v_before uuid; v_day text;
begin
  if new.day < (now() at time zone 'Europe/Paris')::date then return null; end if;
  select name, city_id, assigned_to into v from public.vehicles where id = new.vehicle_id;
  if tg_op = 'UPDATE' then v_before := old.driver_id; else v_before := v.assigned_to; end if;
  if new.driver_id is not distinct from v_before then return null; end if;
  v_day := to_char(new.day, 'DD/MM');
  if exists (select 1 from public.profiles where id = new.driver_id and active) then
    perform public.notify(new.driver_id, v.city_id, 'planning', 'Une tournée t''est attribuée', v.name || ' — le ' || v_day,
      '/journee', 'driver:' || new.vehicle_id || ':' || new.day);
  end if;
  if exists (select 1 from public.profiles where id = v_before and active) then
    perform public.notify(v_before, v.city_id, 'planning', 'Changement de conducteur', 'Tu ne conduis plus ' || v.name || ' le ' || v_day,
      '/journee', 'driver-off:' || new.vehicle_id || ':' || new.day);
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_driver_day : %', sqlerrm;
  return null;
end $$;
drop trigger if exists notify_driver_day on public.vehicle_day_drivers;
create trigger notify_driver_day after insert or update on public.vehicle_day_drivers for each row execute function public.trg_notify_driver_day();

-- Sortie de stock (onglet Stock du conducteur, reprise de la migration 090) : on désigne le véhicule qui charge
drop function if exists public.plan_stock_out(uuid, date, time, uuid, text, jsonb);
drop function if exists public.driver_vehicle(uuid, uuid, date);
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
revoke all on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb, uuid) from public;
grant execute on function public.plan_stock_out(uuid, date, time, uuid, text, jsonb, uuid) to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
