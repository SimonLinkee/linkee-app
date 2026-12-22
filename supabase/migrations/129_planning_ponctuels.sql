-- Linkee — migration 129 : créneaux « systématiques » ou « ponctuels », et véhicule de prédilection.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 107, 122 et 123.
--
-- • Un créneau systématique (le cas normal) continue d'être ajouté automatiquement au planning ; s'il y a des tournées,
--   il rejoint directement celle du véhicule de prédilection du partenaire (fiche.vehiculePrefere).
-- • Un créneau ponctuel (passage = 'aleatoire') n'est JAMAIS ajouté tout seul : le Planning le rappelle au responsable
--   logistique, qui appelle puis le place dans une tournée, ou l'écarte pour la journée (table planning_ecartes).

do $$ begin
  if to_regprocedure('public.day_tour_list(uuid, date)') is null or to_regprocedure('public.planner_in_city(uuid)') is null
     or to_regprocedure('public.gen_planning_stops(uuid, date, date, uuid, uuid)') is null then
    raise exception 'Il manque des migrations : exécute d''abord les 107, 122 et 123 (lance le diagnostic pour les repérer).';
  end if;
end $$;

-- La génération du planning ignore les créneaux ponctuels
create or replace function public.planning_slot_opens(p_creneaux jsonb, p_day date)
returns setof time
language sql immutable set search_path = public as $$
  with d as (
    select (array['lun','mar','mer','jeu','ven','sam','dim'])[extract(isodow from p_day)::int] as k,
           case when extract(week from p_day)::int % 2 = 0 then 'even' else 'odd' end as parity
  )
  select (s->>'open')::time
    from d, jsonb_array_elements(case when jsonb_typeof(p_creneaux -> d.k) = 'array' then p_creneaux -> d.k else '[]'::jsonb end) s
   where coalesce(s->>'open', '') <> ''
     and coalesce(s->>'passage', '') <> 'aleatoire'
     and (coalesce(s->>'weekParity', '') = '' or s->>'weekParity' = d.parity)
$$;

-- Les ponctuels écartés pour une journée (« pas de collecte aujourd'hui »)
create table if not exists public.planning_ecartes (
  city_id uuid not null references public.cities(id) on delete cascade,
  day date not null,
  partner_id uuid not null references public.partners(id) on delete cascade,
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (day, partner_id)
);
alter table public.planning_ecartes enable row level security;
drop policy if exists ecartes_read on public.planning_ecartes;
create policy ecartes_read on public.planning_ecartes for select to authenticated using (public.staff_in_city(city_id));
drop policy if exists ecartes_insert on public.planning_ecartes;
create policy ecartes_insert on public.planning_ecartes for insert to authenticated with check (public.planner_in_city(city_id));
drop policy if exists ecartes_delete on public.planning_ecartes;
create policy ecartes_delete on public.planning_ecartes for delete to authenticated using (public.planner_in_city(city_id));
grant select, insert, delete on public.planning_ecartes to authenticated;

-- Un arrêt généré rejoint la tournée dont le véhicule correspond à la préférence du partenaire
-- (par immatriculation, puis par nom, sinon « vélo cargo »). Sans correspondance, il reste hors tournée.
create or replace function public.trg_tour_prefere() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_pref text; v_norm text;
begin
  if new.auto_key is null or new.tour_no is not null or new.partner_id is null then return new; end if;
  select nullif(trim(fiche ->> 'vehiculePrefere'), '') into v_pref from public.partners where id = new.partner_id;
  if v_pref is null then return new; end if;
  v_norm := regexp_replace(lower(v_pref), '[^a-z0-9]', '', 'g');
  -- le véhicule désigné (immatriculation, puis nom) passe avant le simple « vélo cargo »
  select x.number into new.tour_no from (
    select t.number,
           case
             when length(regexp_replace(lower(coalesce(v.plate, '')), '[^a-z0-9]', '', 'g')) >= 5
                  and position(regexp_replace(lower(coalesce(v.plate, '')), '[^a-z0-9]', '', 'g') in v_norm) > 0 then 1
             when length(regexp_replace(lower(v.name), '[^a-z0-9]', '', 'g')) >= 5
                  and position(regexp_replace(lower(v.name), '[^a-z0-9]', '', 'g') in v_norm) > 0 then 2
             when v_pref ~* 'v[ée]lo' and (v.fiche ->> 'type' = 'Vélo cargo' or v.name ~* 'v[ée]lo') then 3
           end as rang
      from public.day_tour_list(new.city_id, new.scheduled_date) t
      join public.vehicles v on v.id = t.vehicle_id
  ) x
   where x.rang is not null
   order by x.rang, x.number
   limit 1;
  return new;
end $$;
drop trigger if exists tour_prefere on public.collectes;
create trigger tour_prefere before insert on public.collectes for each row execute function public.trg_tour_prefere();

notify pgrst, 'reload schema';
select 'ok' as resultat;
