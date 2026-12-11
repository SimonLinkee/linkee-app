-- Linkee — migration 108 : un compte Linker peut accepter automatiquement les Links de sa ville.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 105 et 106.
--
-- Un Link qui arrive (demande du partenaire ou Link récurrent) est attribué, dans l'ordre :
--   1) au Linker référent du partenaire (s'il y en a un, valide, dans la ville) ;
--   2) sinon à un Linker « acceptation automatique » de la ville (s'il y en a un) ;
--   3) sinon proposé à tous les Linkers de la ville (le premier qui le prend le garde).
-- Le Linker concerné reçoit l'écran plein écran « Un Link t'est attribué ».

alter table public.linkers add column if not exists auto_accept boolean not null default false;

-- Compte concerné : mtplinkcitoyen@linkee.co
update public.linkers set auto_accept = true
 where id in (select id from public.profiles where lower(email) = 'mtplinkcitoyen@linkee.co');

create or replace function public.trg_links_broadcast() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_ref uuid; v_dests jsonb; v_dest uuid; v_partner text; v_auto boolean := false; v_today date := (now() at time zone 'Europe/Paris')::date;
begin
  if tg_op = 'INSERT' then
    if new.status = 'proposee' and new.linker_id is null then
      select s.referent_linker_id, s.destinations into v_ref, v_dests from public.partner_link_settings s where s.partner_id = new.partner_id;
      begin
        v_dest := nullif(v_dests ->> ((extract(isodow from new.window_date)::int - 1)::text), '')::uuid;
      exception when others then v_dest := null; end;
      if v_dest is not null and exists (select 1 from public.beneficiaries b where b.id = v_dest and b.city_id = new.city_id and b.deleted_at is null) then
        update public.links set beneficiary_id = v_dest where id = new.id;
      end if;
      -- 1) Linker référent valide ?
      if v_ref is not null and not exists (
           select 1 from public.linkers k join public.profiles pr on pr.id = k.id
            where k.id = v_ref and k.city_id = new.city_id and pr.role = 'linker' and coalesce(pr.active, true)) then
        v_ref := null;
      end if;
      -- 2) sinon un Linker en acceptation automatique dans la ville
      if v_ref is null then
        select k.id into v_ref from public.linkers k join public.profiles pr on pr.id = k.id
         where k.city_id = new.city_id and k.auto_accept and pr.role = 'linker' and coalesce(pr.active, true)
         order by k.id limit 1;
        v_auto := v_ref is not null;
      end if;
      if v_ref is not null then
        update public.links set linker_id = v_ref, status = 'acceptee', accepted_at = now() where id = new.id;
        select name into v_partner from public.partners where id = new.partner_id;
        perform public.notify_ack(v_ref, new.city_id, 'link', 'Un Link t''est attribué',
          coalesce(v_partner, 'Un partenaire') || ' — ' || new.kg_estime || ' kg, le ' || to_char(new.window_date, 'DD/MM')
          || ' de ' || replace(to_char(new.window_from, 'HH24:MI'), ':', 'h') || ' à ' || replace(to_char(new.window_to, 'HH24:MI'), ':', 'h')
          || case when v_auto then '. Accepté automatiquement.' else '. Tu es le Linker référent de ce partenaire.' end,
          '/linker/link/' || new.id, 'linkassign:' || new.id);
        return null;
      end if;
      -- 3) récurrent créé à l'avance : les Linkers sont prévenus la veille (voir run_link_reminders)
      if new.recurring and new.window_date > v_today + 1 then return null; end if;
      perform public.notify_linkers_link(new, 'Un Link est demandé');
      update public.links set broadcasted_at = now() where id = new.id;
    end if;
  else
    if old.status = 'proposee' and new.status <> 'proposee' then
      update public.notifications set ack_at = now(), read_at = coalesce(read_at, now())
       where key in ('linknew:' || new.id, 'linkremind:' || new.id) and ack_at is null;
    end if;
    if old.status <> 'proposee' and new.status = 'proposee' and new.linker_id is null then
      perform public.notify_linkers_link(new, 'Un Link est de nouveau disponible');
    end if;
  end if;
  return null;
end $$;

notify pgrst, 'reload schema';
select 'ok' as resultat;
