-- Linkee — migration 112 : l'association de destination par défaut (jour par jour) s'applique aussi aux Links DÉJÀ créés.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 105.
--
-- Avant : la destination du jour n'était posée qu'à la CRÉATION d'un Link. Un Link créé avant que la destination du jour soit
-- réglée sur la fiche du partenaire (ou avant la migration 105) restait « sans destination ».
-- Maintenant : à chaque enregistrement des réglages d'un partenaire, ses Links à venir sans destination (à prendre ou pris,
-- pas encore livrés) reçoivent l'association du jour de la semaine correspondant. Rattrapage immédiat pour tous les partenaires.

create or replace function public.apply_default_destinations(p_partner uuid) returns int
language plpgsql security definer set search_path = public as $$
declare v_dests jsonb; v_city uuid; n int := 0; l record; v_dest uuid;
begin
  select s.destinations into v_dests from public.partner_link_settings s where s.partner_id = p_partner;
  if v_dests is null then return 0; end if;
  select city_id into v_city from public.partners where id = p_partner;
  for l in select id, window_date from public.links
            where partner_id = p_partner and beneficiary_id is null and status in ('proposee', 'acceptee') and window_date >= current_date loop
    begin
      v_dest := nullif(v_dests ->> ((extract(isodow from l.window_date)::int - 1)::text), '')::uuid;
    exception when others then v_dest := null; end;
    if v_dest is not null and exists (select 1 from public.beneficiaries b where b.id = v_dest and b.city_id = v_city and b.deleted_at is null) then
      update public.links set beneficiary_id = v_dest where id = l.id;
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.apply_default_destinations(uuid) from public, authenticated;

create or replace function public.trg_partner_destinations() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or old.destinations is distinct from new.destinations then
    begin
      perform public.apply_default_destinations(new.partner_id);
    exception when others then null;
    end;
  end if;
  return null;
end $$;
drop trigger if exists partner_destinations on public.partner_link_settings;
create trigger partner_destinations after insert or update on public.partner_link_settings for each row execute function public.trg_partner_destinations();

-- Rattrapage immédiat
select p.name, public.apply_default_destinations(s.partner_id) as links_completes
  from public.partner_link_settings s join public.partners p on p.id = s.partner_id
 where s.destinations is not null and s.destinations <> '{}'::jsonb;

notify pgrst, 'reload schema';
select 'ok' as resultat;
