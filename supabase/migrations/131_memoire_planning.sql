-- Linkee — migration 131 : mémoire du planning, pour proposer plus tard des plannings à partir des habitudes réelles.
--   1. planning_journal : chaque modification (ordre, changement de véhicule, ajout, retrait, annulation, ponctuel
--      confirmé ou écarté, collecte faite…), avec qui et quand ; plus une photo « base » du planning au moment de l'installation.
--   2. planning_snapshots : la tournée telle qu'elle est validée à chaque « Ta tournée est prête ».
-- Aucun numéro de téléphone n'y est copié.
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

-- ---------- Journal des modifications ----------
create table if not exists public.planning_journal (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  city_id uuid not null,            -- sans clé étrangère : le journal survit aux suppressions
  day date not null,                -- le jour planifié
  actor_id uuid,
  actor_name text,
  actor_role text,
  action text not null,             -- base, ordre, changement_tournee, ajout, ponctuel_confirme, retrait, ecarte, remis, annulation, retablissement, collecte, heure_fixee, deplacement_jour, affectation
  collecte_id uuid,
  partner_id uuid,
  nom text,
  tour_no int,                      -- 0 = hors tournée (ou ville à un seul véhicule)
  vehicle_name text,
  details jsonb not null default '{}'::jsonb
);
create index if not exists planning_journal_day on public.planning_journal (city_id, day, tour_no, id);
create index if not exists planning_journal_partner on public.planning_journal (partner_id, action);
alter table public.planning_journal enable row level security;
drop policy if exists planning_journal_read on public.planning_journal;
create policy planning_journal_read on public.planning_journal for select to authenticated using (public.planner_in_city(city_id));
grant select on public.planning_journal to authenticated; -- personne n'écrit depuis l'appli

-- le dernier ordre connu de chaque tournée : seul un vrai changement d'ordre est noté (pas une simple renumérotation)
create table if not exists public.planning_ordre (
  city_id uuid not null, day date not null, tour_no int not null, ids uuid[] not null,
  primary key (city_id, day, tour_no)
);
alter table public.planning_ordre enable row level security; -- aucune lecture depuis l'appli

create or replace function public.journal_vehicle(p_city uuid, p_day date, p_tour int) returns text
  language sql stable security definer set search_path = public as $$
  select v.name from public.day_tour_list(p_city, p_day) t join public.vehicles v on v.id = t.vehicle_id where t.number = p_tour limit 1
$$;

create or replace function public.journal_names(p_ids uuid[]) returns jsonb
  language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'partner_id', c.partner_id, 'nom', coalesce(p.name, b.name, c.label)) order by u.n), '[]'::jsonb)
    from unnest(p_ids) with ordinality u(id, n)
    join public.collectes c on c.id = u.id
    left join public.partners p on p.id = c.partner_id
    left join public.beneficiaries b on b.id = c.beneficiary_id
$$;

create or replace function public.journal_write(p_city uuid, p_day date, p_action text, p_collecte uuid, p_partner uuid, p_nom text, p_tour int, p_details jsonb) returns void
  language sql security definer set search_path = public as $$
  insert into public.planning_journal (city_id, day, actor_id, actor_name, actor_role, action, collecte_id, partner_id, nom, tour_no, vehicle_name, details)
  select p_city, p_day, auth.uid(), pr.full_name, pr.role::text, p_action, p_collecte, p_partner,
         coalesce(p_nom, (select name from public.partners where id = p_partner)), p_tour, public.journal_vehicle(p_city, p_day, p_tour), coalesce(p_details, '{}'::jsonb)
    from (select 1) one left join public.profiles pr on pr.id = auth.uid()
$$;

create or replace function public.journal_order(p_city uuid, p_day date, p_tour int) returns void
  language plpgsql security definer set search_path = public as $$
declare v_now uuid[]; v_before uuid[]; a uuid[]; b uuid[]; last record;
begin
  perform pg_advisory_xact_lock(hashtext('ordre:' || p_city::text || p_day::text || p_tour::text));
  select coalesce(array_agg(c.id order by c.sort_order, c.created_at, c.id), '{}') into v_now
    from public.collectes c where c.city_id = p_city and c.scheduled_date = p_day and c.source = 'planning' and coalesce(c.tour_no, 0) = p_tour;
  select ids into v_before from public.planning_ordre where city_id = p_city and day = p_day and tour_no = p_tour;
  insert into public.planning_ordre (city_id, day, tour_no, ids) values (p_city, p_day, p_tour, v_now)
    on conflict (city_id, day, tour_no) do update set ids = excluded.ids;
  if v_before is null or coalesce(current_setting('linkee.generation', true), '') = 'on' then return; end if;
  -- on ne compare que les arrêts présents avant et après : les ajouts et retraits sont notés à part
  a := array(select x from unnest(v_before) with ordinality u(x, n) where x = any(v_now) order by n);
  b := array(select x from unnest(v_now) with ordinality u(x, n) where x = any(v_before) order by n);
  if a = b then return; end if;
  -- un glisser-déposer envoie plusieurs enregistrements d'affilée : ils comptent pour une seule modification
  select id, details into last from public.planning_journal
   where city_id = p_city and day = p_day and tour_no = p_tour and action = 'ordre'
     and actor_id is not distinct from auth.uid() and at > clock_timestamp() - interval '15 seconds'
   order by id desc limit 1;
  if found then
    update public.planning_journal set details = jsonb_set(details, '{apres}', public.journal_names(b)), at = clock_timestamp() where id = last.id;
  else
    perform public.journal_write(p_city, p_day, 'ordre', null, null, null, p_tour,
      jsonb_build_object('avant', public.journal_names(a), 'apres', public.journal_names(b)));
  end if;
end $$;
revoke all on function public.journal_vehicle(uuid, date, int), public.journal_names(uuid[]),
  public.journal_write(uuid, date, text, uuid, uuid, text, int, jsonb), public.journal_order(uuid, date, int) from public, anon, authenticated;

create or replace function public.trg_journal_collecte() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  r public.collectes%rowtype;
  v_manual boolean := coalesce(current_setting('linkee.generation', true), '') <> 'on';
  v_ponctuel boolean;
  v_old int; v_new int;
begin
  r := case when tg_op = 'DELETE' then old else new end;
  if r.source <> 'planning' then return null; end if;
  if tg_op = 'INSERT' then
    if v_manual and new.auto_key is null then
      select coalesce(bool_and(coalesce(s ->> 'passage', '') = 'aleatoire'), false) into v_ponctuel
        from public.partners p,
             jsonb_array_elements(coalesce(p.fiche -> 'creneaux' -> (array['lun','mar','mer','jeu','ven','sam','dim'])[extract(isodow from new.scheduled_date)::int], '[]'::jsonb)) s
       where p.id = new.partner_id;
      perform public.journal_write(new.city_id, new.scheduled_date, case when v_ponctuel then 'ponctuel_confirme' else 'ajout' end,
        new.id, new.partner_id, new.label, coalesce(new.tour_no, 0), jsonb_build_object('type', new.kind));
    end if;
    perform public.journal_order(new.city_id, new.scheduled_date, coalesce(new.tour_no, 0));
  elsif tg_op = 'DELETE' then
    if v_manual then
      perform public.journal_write(old.city_id, old.scheduled_date, 'retrait', old.id, old.partner_id, old.label, coalesce(old.tour_no, 0),
        jsonb_build_object('type', old.kind, 'etait_automatique', old.auto_key is not null));
    end if;
    perform public.journal_order(old.city_id, old.scheduled_date, coalesce(old.tour_no, 0));
  else
    v_old := coalesce(old.tour_no, 0); v_new := coalesce(new.tour_no, 0);
    if v_manual and new.scheduled_date is distinct from old.scheduled_date then
      perform public.journal_write(new.city_id, old.scheduled_date, 'deplacement_jour', new.id, new.partner_id, new.label, v_old,
        jsonb_build_object('vers', new.scheduled_date));
    end if;
    if v_manual and v_old <> v_new then
      perform public.journal_write(new.city_id, new.scheduled_date, 'changement_tournee', new.id, new.partner_id, new.label, v_new,
        jsonb_build_object('de_tournee', v_old, 'de_vehicule', public.journal_vehicle(old.city_id, old.scheduled_date, v_old)));
    end if;
    if new.status is distinct from old.status and (new.status in ('annule', 'collecte') or old.status = 'annule') then
      perform public.journal_write(new.city_id, new.scheduled_date,
        case new.status when 'annule' then 'annulation' when 'collecte' then 'collecte' else 'retablissement' end,
        new.id, new.partner_id, new.label, v_new,
        jsonb_strip_nulls(jsonb_build_object('motif', case when new.status = 'annule' then new.motif end, 'fait_le', case when new.status = 'collecte' then new.done_at end)));
    end if;
    if v_manual and new.fixed_time is distinct from old.fixed_time then
      perform public.journal_write(new.city_id, new.scheduled_date, 'heure_fixee', new.id, new.partner_id, new.label, v_new,
        jsonb_build_object('de', old.fixed_time, 'a', new.fixed_time));
    end if;
    if new.sort_order is distinct from old.sort_order or v_old <> v_new or new.scheduled_date is distinct from old.scheduled_date then
      if v_old <> v_new or new.scheduled_date is distinct from old.scheduled_date then
        perform public.journal_order(old.city_id, old.scheduled_date, v_old);
      end if;
      perform public.journal_order(new.city_id, new.scheduled_date, v_new);
    end if;
  end if;
  return null;
exception when others then
  -- le journal ne doit jamais empêcher d'enregistrer le planning
  raise warning 'trg_journal_collecte : %', sqlerrm;
  return null;
end $$;
drop trigger if exists journal_collecte on public.collectes;
create trigger journal_collecte after insert or update or delete on public.collectes for each row execute function public.trg_journal_collecte();

-- ponctuels écartés (« Pas aujourd'hui ») ou remis
create or replace function public.trg_journal_ecarte() returns trigger
  language plpgsql security definer set search_path = public as $$
declare r public.planning_ecartes%rowtype;
begin
  r := case when tg_op = 'DELETE' then old else new end;
  perform public.journal_write(r.city_id, r.day, case tg_op when 'DELETE' then 'remis' else 'ecarte' end, null, r.partner_id, null, 0, '{}'::jsonb);
  return null;
exception when others then
  raise warning 'trg_journal_ecarte : %', sqlerrm;
  return null;
end $$;
drop trigger if exists journal_ecarte on public.planning_ecartes;
create trigger journal_ecarte after insert or delete on public.planning_ecartes for each row execute function public.trg_journal_ecarte();

-- véhicule ou conducteur d'une tournée changé
create or replace function public.trg_journal_affectation() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.vehicle_id is distinct from old.vehicle_id or new.driver_id is distinct from old.driver_id then
    perform public.journal_write(new.city_id, new.day, 'affectation', null, null, null, new.number::int, jsonb_build_object(
      'de_vehicule', (select name from public.vehicles where id = old.vehicle_id),
      'a_vehicule', (select name from public.vehicles where id = new.vehicle_id),
      'de_conducteur', (select full_name from public.profiles where id = old.driver_id),
      'a_conducteur', (select full_name from public.profiles where id = new.driver_id)));
  end if;
  return null;
exception when others then
  raise warning 'trg_journal_affectation : %', sqlerrm;
  return null;
end $$;
drop trigger if exists journal_affectation on public.day_tours;
create trigger journal_affectation after update on public.day_tours for each row execute function public.trg_journal_affectation();

-- ---------- La base de départ : le planning à venir tel qu'il est au moment de l'installation ----------
insert into public.planning_ordre (city_id, day, tour_no, ids)
  select c.city_id, c.scheduled_date, coalesce(c.tour_no, 0), array_agg(c.id order by c.sort_order, c.created_at, c.id)
    from public.collectes c where c.source = 'planning' and c.scheduled_date >= current_date
   group by 1, 2, 3
  on conflict (city_id, day, tour_no) do nothing;

insert into public.planning_journal (city_id, day, action, tour_no, vehicle_name, details)
  select o.city_id, o.day, 'base', o.tour_no, public.journal_vehicle(o.city_id, o.day, o.tour_no), jsonb_build_object('arrets', public.journal_names(o.ids))
    from public.planning_ordre o
   where o.day >= current_date
     and not exists (select 1 from public.planning_journal j where j.action = 'base' and j.city_id = o.city_id and j.day = o.day and j.tour_no = o.tour_no);

notify pgrst, 'reload schema';
select 'ok' as resultat, (select count(*) from public.planning_journal where action = 'base') as tournees_photographiees;
