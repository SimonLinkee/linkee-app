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

notify pgrst, 'reload schema';
select 'ok' as resultat;
