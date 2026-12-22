-- Linkee — migration 124 : à Lille, les distributions ne sont plus créées automatiquement ; le Responsable d'antenne les crée.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque : la suppression n'a lieu que la première fois).
--
-- 1) La génération du planning (mensuelle, bouton « Compléter », modification d'une fiche) ne place plus de dépose dans un lieu
--    « Distribution Linkee » d'une ville réglée sur « à la main ». Les collectes partenaires et les autres déposes ne changent pas.
-- 2) À Lille, retire les distributions à partir de lundi de cette semaine. Une copie est gardée dans deleted_rows_backup.
--    Conservées : les distributions clôturées ou annulées, celles où quelque chose a déjà été saisi, et les déposes qui
--    viennent d'une sortie de stock.

alter table public.cities add column if not exists auto_distributions boolean not null default true;

create or replace function public.trg_skip_auto_distribution() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  -- auto_key n'est rempli que par la génération automatique : ce qui est ajouté à la main passe toujours
  if new.kind = 'dropoff' and new.auto_key is not null
     and exists (select 1 from public.cities where id = new.city_id and not auto_distributions)
     and exists (select 1 from public.beneficiaries b where b.id = new.beneficiary_id and (b.category = 'Distribution Linkee' or b.fiche->>'pinned' = 'true'))
  then
    return null;
  end if;
  return new;
end $$;
drop trigger if exists skip_auto_distribution on public.collectes;
create trigger skip_auto_distribution before insert on public.collectes for each row execute function public.trg_skip_auto_distribution();

-- copie de ce qui est supprimé (lisible uniquement depuis le SQL Editor)
create table if not exists public.deleted_rows_backup (
  id bigint generated always as identity primary key,
  batch text not null,
  table_name text not null,
  row_data jsonb not null,
  deleted_at timestamptz not null default now()
);
alter table public.deleted_rows_backup enable row level security;
revoke all on public.deleted_rows_backup from anon, authenticated;

do $$
declare
  v_city uuid;
  v_auto boolean;
  v_from date := date_trunc('week', now() at time zone 'Europe/Paris')::date; -- lundi de cette semaine
  v_places uuid[];
  v_drops uuid[];
  v_dists uuid[];
begin
  select id, auto_distributions into v_city, v_auto from public.cities where name = 'Lille';
  if v_city is null then raise exception 'Ville « Lille » introuvable'; end if;
  if not v_auto then return; end if; -- déjà fait : on ne retire pas ce que l'antenne a créé depuis

  select coalesce(array_agg(id), '{}') into v_places from public.beneficiaries
   where city_id = v_city and (category = 'Distribution Linkee' or fiche->>'pinned' = 'true');

  select coalesce(array_agg(id), '{}') into v_drops from public.collectes
   where city_id = v_city and source = 'planning' and kind = 'dropoff' and status = 'todo' and scheduled_date >= v_from
     and beneficiary_id = any (v_places) and coalesce(comment, '') not like '%Livraison du stock%';

  select coalesce(array_agg(d.id), '{}') into v_dists from public.distributions d
   where d.city_id = v_city and d.event_date >= v_from and d.status = 'prevue'
     and d.registered is null and d.baskets is null and d.volunteers_total is null and d.coordinators is null
     and coalesce(d.comment, '') = '' and cardinality(d.photo_paths) = 0 and cardinality(d.event_photo_paths) = 0
     and not exists (select 1 from public.distribution_lines l where l.distribution_id = d.id)
     and not exists (select 1 from public.distribution_interventions i where i.distribution_id = d.id);

  insert into public.deleted_rows_backup (batch, table_name, row_data)
  select '124-lille', 'collectes', to_jsonb(c) from public.collectes c where c.id = any (v_drops)
  union all
  select '124-lille', 'distributions', to_jsonb(d) from public.distributions d where d.id = any (v_dists);

  delete from public.collectes where id = any (v_drops);
  delete from public.distributions where id = any (v_dists);

  update public.cities set auto_distributions = false where id = v_city;
end $$;

notify pgrst, 'reload schema';

-- Bilan : ce qui a été retiré, ce qui reste à partir de cette semaine, et les lieux proposés à Lille
with lille as (select id from public.cities where name = 'Lille'),
     monday as (select date_trunc('week', now() at time zone 'Europe/Paris')::date as d)
select 'ok' as resultat,
  (select count(*) from public.deleted_rows_backup where batch = '124-lille' and table_name = 'collectes') as deposes_retirees,
  (select count(*) from public.deleted_rows_backup where batch = '124-lille' and table_name = 'distributions') as distributions_vides_retirees,
  (select count(*) from public.distributions x, lille, monday where x.city_id = lille.id and x.event_date >= monday.d) as distributions_conservees,
  (select count(*) from public.collectes c, lille, monday where c.city_id = lille.id and c.kind = 'dropoff' and c.source = 'planning' and c.scheduled_date >= monday.d
      and c.beneficiary_id in (select id from public.beneficiaries where category = 'Distribution Linkee' or fiche->>'pinned' = 'true')) as deposes_conservees,
  (select string_agg(b.name, ', ' order by b.name) from public.beneficiaries b, lille
     where b.city_id = lille.id and b.deleted_at is null and (b.category = 'Distribution Linkee' or b.fiche->>'pinned' = 'true')) as lieux_a_lille;
