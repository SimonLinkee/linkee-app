-- Linkee — migration 109 : quand un Linker référent est défini pour un partenaire, les Links DÉJÀ ouverts de ce partenaire
-- (créés avant le réglage) lui sont attribués tout de suite. Avant : seuls les Links créés APRÈS le réglage l'étaient.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 105 et 106.

create or replace function public.assign_open_links_to_referent(p_partner uuid) returns int
language plpgsql security definer set search_path = public as $$
declare v_ref uuid; v_city uuid; v_name text; n int := 0; l record; v_first date;
begin
  select s.referent_linker_id into v_ref from public.partner_link_settings s where s.partner_id = p_partner;
  if v_ref is null then return 0; end if;
  select city_id, name into v_city, v_name from public.partners where id = p_partner;
  if not exists (
       select 1 from public.linkers k join public.profiles pr on pr.id = k.id
        where k.id = v_ref and k.city_id = v_city and pr.role = 'linker' and coalesce(pr.active, true)) then
    return 0;
  end if;
  for l in select x.* from public.links x
            where x.partner_id = p_partner and x.status = 'proposee' and x.linker_id is null
              and public.link_start_ts(x) - interval '5 minutes' > now() order by x.window_date, x.window_from loop
    update public.links set linker_id = v_ref, status = 'acceptee', accepted_at = now() where id = l.id;
    n := n + 1;
    v_first := coalesce(v_first, l.window_date);
  end loop;
  if n > 0 then
    perform public.notify_ack(v_ref, v_city, 'link', n || ' Link' || case when n > 1 then 's' else '' end || ' t''' || case when n > 1 then 'ont' else 'a' end || ' été attribué' || case when n > 1 then 's' else '' end,
      coalesce(v_name, 'Un partenaire') || ' — tu en es le Linker référent. Premier Link : le ' || to_char(v_first, 'DD/MM') || '. Retrouve-les dans « Mes Links à venir ».',
      '/linker/accueil', 'linkassignbulk:' || p_partner || ':' || to_char(now(), 'YYYYMMDDHH24MISS'));
  end if;
  return n;
end $$;
revoke all on function public.assign_open_links_to_referent(uuid) from public, authenticated;

create or replace function public.trg_partner_referent() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.referent_linker_id is not null and (tg_op = 'INSERT' or old.referent_linker_id is distinct from new.referent_linker_id) then
    begin
      perform public.assign_open_links_to_referent(new.partner_id);
    exception when others then null;   -- ne jamais empêcher l'enregistrement du réglage
    end;
  end if;
  return null;
end $$;
drop trigger if exists partner_referent on public.partner_link_settings;
create trigger partner_referent after insert or update on public.partner_link_settings for each row execute function public.trg_partner_referent();

-- Rattrapage immédiat : tous les référents déjà réglés
select public.assign_open_links_to_referent(partner_id) as links_attribues from public.partner_link_settings where referent_linker_id is not null;

notify pgrst, 'reload schema';
select 'ok' as resultat;
