-- Linkee — migration 131 : mémoire du planning. À chaque « Ta tournée est prête », la tournée validée est photographiée
-- (véhicule, conducteur, arrêts dans l'ordre, ponctuels retenus ou écartés), pour proposer plus tard des plannings.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 130.

do $$ begin
  if to_regclass('public.tour_published') is null then
    raise exception 'Il manque la migration 130 : exécute-la d''abord.';
  end if;
end $$;

create table if not exists public.planning_snapshots (
  id uuid primary key default gen_random_uuid(),
  city_id uuid not null,            -- volontairement sans clé étrangère : la mémoire survit aux suppressions
  day date not null,
  tour_no int not null,
  sent_at timestamptz not null default clock_timestamp(),
  sent_by uuid,
  vehicle_id uuid,
  vehicle_name text,
  vehicle_type text,
  driver_id uuid,
  driver_name text,
  stops jsonb not null default '[]'::jsonb,   -- dans l'ordre validé
  context jsonb not null default '{}'::jsonb  -- ce jour-là : points hors tournée, ponctuels écartés ou non traités
);
create index if not exists planning_snapshots_city_day on public.planning_snapshots (city_id, day, tour_no, sent_at);
alter table public.planning_snapshots enable row level security;
drop policy if exists planning_snapshots_read on public.planning_snapshots;
create policy planning_snapshots_read on public.planning_snapshots for select to authenticated using (public.planner_in_city(city_id));
grant select on public.planning_snapshots to authenticated; -- personne n'écrit depuis l'appli

create or replace function public.trg_planning_snapshot() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  v_key text := (array['lun','mar','mer','jeu','ven','sam','dim'])[extract(isodow from new.day)::int];
  v_stops jsonb; v_context jsonb; v_vehicle uuid;
begin
  select coalesce(jsonb_agg(s.j order by s.sort_order, s.created_at), '[]'::jsonb) into v_stops
    from (
      select c.sort_order, c.created_at,
             jsonb_build_object(
               'partner_id', c.partner_id, 'beneficiary_id', c.beneficiary_id, 'type', c.kind,
               'nom', coalesce(p.name, b.name, c.label), 'adresse', coalesce(nullif(c.address, ''), p.address, b.address),
               'statut', c.status, 'heure_fixe', left(c.fixed_time::text, 5),
               'creneaux', coalesce(p.fiche, b.fiche) -> 'creneaux' -> v_key,
               'vehicule_prefere', p.fiche ->> 'vehiculePrefere',
               'ajoute_a_la_main', c.auto_key is null) as j
        from public.collectes c
        left join public.partners p on p.id = c.partner_id
        left join public.beneficiaries b on b.id = c.beneficiary_id
       where c.city_id = new.city_id and c.scheduled_date = new.day and c.source = 'planning' and c.tour_no = new.number
    ) s;

  select jsonb_build_object(
    'hors_tournee', coalesce((
      select jsonb_agg(jsonb_build_object('partner_id', c.partner_id, 'nom', coalesce(p.name, c.label)))
        from public.collectes c left join public.partners p on p.id = c.partner_id
       where c.city_id = new.city_id and c.scheduled_date = new.day and c.source = 'planning' and c.tour_no is null), '[]'::jsonb),
    'ponctuels_ecartes', coalesce((
      select jsonb_agg(jsonb_build_object('partner_id', e.partner_id, 'nom', p.name))
        from public.planning_ecartes e join public.partners p on p.id = e.partner_id
       where e.city_id = new.city_id and e.day = new.day), '[]'::jsonb),
    'ponctuels_non_traites', coalesce((
      select jsonb_agg(jsonb_build_object('partner_id', p.id, 'nom', p.name))
        from public.partners p
       where p.city_id = new.city_id and p.active and p.deleted_at is null
         and jsonb_typeof(p.fiche -> 'creneaux' -> v_key) = 'array' and jsonb_array_length(p.fiche -> 'creneaux' -> v_key) > 0
         and not exists (select 1 from jsonb_array_elements(p.fiche -> 'creneaux' -> v_key) x where coalesce(x ->> 'passage', '') <> 'aleatoire')
         and not exists (select 1 from public.collectes c where c.city_id = new.city_id and c.scheduled_date = new.day and c.partner_id = p.id)
         and not exists (select 1 from public.planning_ecartes e where e.day = new.day and e.partner_id = p.id)), '[]'::jsonb)
  ) into v_context;

  select t.vehicle_id into v_vehicle from public.day_tour_list(new.city_id, new.day) t where t.number = new.number limit 1;

  insert into public.planning_snapshots (city_id, day, tour_no, sent_by, vehicle_id, vehicle_name, vehicle_type, driver_id, driver_name, stops, context)
  select new.city_id, new.day, new.number, new.published_by, v_vehicle, v.name, v.fiche ->> 'type', new.driver_id, pr.full_name, v_stops, v_context
    from (select 1) one
    left join public.vehicles v on v.id = v_vehicle
    left join public.profiles pr on pr.id = new.driver_id;
  return null;
exception when others then
  -- la mémoire ne doit jamais empêcher d'envoyer une tournée
  raise warning 'trg_planning_snapshot : %', sqlerrm;
  return null;
end $$;
drop trigger if exists planning_snapshot on public.tour_published;
create trigger planning_snapshot after insert or update of published_at on public.tour_published
  for each row execute function public.trg_planning_snapshot();

notify pgrst, 'reload schema';
select 'ok' as resultat;
