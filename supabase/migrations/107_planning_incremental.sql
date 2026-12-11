-- Linkee — migration 107 : génération du planning INCRÉMENTALE.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 056.
--
-- Avant : le planning d'un mois n'était généré qu'une seule fois ; un partenaire ajouté ou dont les créneaux étaient renseignés
-- après la génération n'apparaissait qu'au mois suivant.
-- Maintenant :
--   • dès qu'une fiche partenaire (ou association) devient « Régulier » avec des créneaux, est activée, ou voit ses créneaux
--     modifiés, ses arrêts manquants sont créés automatiquement du jour même jusqu'à la fin du mois suivant ;
--   • un bouton « Compléter le planning du mois » ajoute les arrêts manquants de tout le mois, même déjà généré.
-- Jamais de doublon : un lieu déjà présent ce jour-là (même annulé) n'est pas recréé, et l'index unique de la 056 protège.
-- Un arrêt supprimé à la main peut revenir si on modifie à nouveau les créneaux de cette fiche.

-- 1) Moteur commun : crée les arrêts manquants entre deux dates (tout, ou un seul partenaire / une seule association)
create or replace function public.gen_planning_stops(p_city uuid, p_from date, p_to date, p_partner uuid, p_beneficiary uuid)
returns int
language plpgsql security definer set search_path = public as $$
declare
  n int := 0;
  v_all boolean := p_partner is null and p_beneficiary is null;
  v_lyon boolean;
begin
  if p_from > p_to then return 0; end if;
  select name = 'Lyon' into v_lyon from public.cities where id = p_city;
  perform set_config('linkee.generation', 'on', true);   -- pas de notification « planning modifié » arrêt par arrêt

  with days as (
    select d::date as day from generate_series(p_from, p_to, interval '1 day') d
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
       and (v_all or p.id = p_partner)
    union all
    select dy.day, 'dropoff', null, b.id, null, 'b:' || b.id, b.name, 10,
           (select min(t) from public.planning_slot_opens(b.fiche->'creneaux', dy.day) t)
      from days dy
      cross join public.beneficiaries b
     where b.city_id = p_city and b.active and b.deleted_at is null
       and (v_all or b.id = p_beneficiary)
    union all
    select dy.day, 'dechetterie', null, null, 'Déchetterie', 'dechetterie', 'Déchetterie', 60,
           case extract(isodow from dy.day)::int when 2 then time '09:00' when 3 then time '10:00' end
      from days dy
     where v_lyon and v_all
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
  return n;
end $$;
revoke all on function public.gen_planning_stops(uuid, date, date, uuid, uuid) from public, authenticated;

-- 2) Bouton « Compléter le planning du mois » : tout le mois (à partir d'aujourd'hui), même déjà généré
create or replace function public.complete_planning_month(p_city uuid, p_month date)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month - 1 day')::date;
  n int;
begin
  if auth.uid() is not null and not public.admin_in_city(p_city) then raise exception 'Accès refusé'; end if;
  n := public.gen_planning_stops(p_city, greatest(v_start, current_date), v_end, null, null);
  if n > 0 then
    insert into public.planning_generations (city_id, month, generated_by, stops_created)
    values (p_city, v_start, auth.uid(), n)
    on conflict (city_id, month) do update set stops_created = public.planning_generations.stops_created + excluded.stops_created;
  end if;
  return jsonb_build_object('stops_created', n);
end $$;
revoke all on function public.complete_planning_month(uuid, date) from public;
grant execute on function public.complete_planning_month(uuid, date) to authenticated, service_role;

-- 3) Automatique : fiche partenaire créée / activée / rythme ou créneaux modifiés → ses arrêts manquants sont créés
create or replace function public.trg_partner_planning() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.active and new.deleted_at is null and not new.benevole_only and new.fiche->>'rythme' = 'regulier'
     and (tg_op = 'INSERT'
          or old.active is distinct from new.active or old.benevole_only is distinct from new.benevole_only
          or old.fiche->>'rythme' is distinct from new.fiche->>'rythme'
          or old.fiche->'creneaux' is distinct from new.fiche->'creneaux') then
    begin
      perform public.gen_planning_stops(new.city_id, current_date, (date_trunc('month', current_date) + interval '2 month - 1 day')::date, new.id, null);
    exception when others then null;   -- ne jamais empêcher l'enregistrement de la fiche
    end;
  end if;
  return null;
end $$;
drop trigger if exists partner_planning on public.partners;
create trigger partner_planning after insert or update on public.partners for each row execute function public.trg_partner_planning();

-- 4) Idem pour les associations à créneau fixe (arrêts de dépose)
create or replace function public.trg_beneficiary_planning() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.active and new.deleted_at is null
     and (tg_op = 'INSERT' or old.active is distinct from new.active or old.fiche->'creneaux' is distinct from new.fiche->'creneaux') then
    begin
      perform public.gen_planning_stops(new.city_id, current_date, (date_trunc('month', current_date) + interval '2 month - 1 day')::date, null, new.id);
    exception when others then null;
    end;
  end if;
  return null;
end $$;
drop trigger if exists beneficiary_planning on public.beneficiaries;
create trigger beneficiary_planning after insert or update on public.beneficiaries for each row execute function public.trg_beneficiary_planning();

notify pgrst, 'reload schema';
select 'ok' as resultat;
