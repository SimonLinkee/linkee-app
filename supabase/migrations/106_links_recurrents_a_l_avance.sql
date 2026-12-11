-- Linkee — migration 106 : les Links récurrents des partenaires citoyens sont créés 7 jours à l'avance (visibles dans le Planning),
-- mais les Linkers ne sont prévenus (écran plein écran) que la veille.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 105.
--
-- Avant (105) : le Link récurrent n'était créé que pour aujourd'hui et demain → le lundi n'apparaissait qu'à partir du dimanche.
-- Maintenant : créé 7 jours avant (donc visible dans le Planning, et pris tout de suite par le Linker référent s'il y en a un) ;
-- la notification plein écran à tous les Linkers part la veille de la collecte.

alter table public.links add column if not exists recurring boolean not null default false;   -- créé automatiquement par le rythme du partenaire
alter table public.links add column if not exists broadcasted_at timestamptz;                  -- Linkers prévenus (pour les récurrents créés à l'avance)

create or replace function public.trg_links_broadcast() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_ref uuid; v_dests jsonb; v_dest uuid; v_partner text; v_today date := (now() at time zone 'Europe/Paris')::date;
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
      if v_ref is not null and exists (
           select 1 from public.linkers k join public.profiles pr on pr.id = k.id
            where k.id = v_ref and k.city_id = new.city_id and pr.role = 'linker' and coalesce(pr.active, true)) then
        update public.links set linker_id = v_ref, status = 'acceptee', accepted_at = now() where id = new.id;
        select name into v_partner from public.partners where id = new.partner_id;
        perform public.notify_ack(v_ref, new.city_id, 'link', 'Un Link t''est attribué',
          coalesce(v_partner, 'Un partenaire') || ' — ' || new.kg_estime || ' kg, le ' || to_char(new.window_date, 'DD/MM')
          || ' de ' || replace(to_char(new.window_from, 'HH24:MI'), ':', 'h') || ' à ' || replace(to_char(new.window_to, 'HH24:MI'), ':', 'h')
          || '. Tu es le Linker référent de ce partenaire.',
          '/linker/link/' || new.id, 'linkassign:' || new.id);
        return null;
      end if;
      -- récurrent créé à l'avance : les Linkers sont prévenus la veille (voir run_link_reminders)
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

create or replace function public.generate_recurring_links() returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; r record; v_today date := (now() at time zone 'Europe/Paris')::date; v_kg numeric;
begin
  for r in
    select p.id as partner_id, p.city_id, p.fiche, dy.day,
           (select min(t) from public.planning_slot_opens(p.fiche -> 'creneaux', dy.day) t) as t_open
      from public.partners p
      cross join (select (v_today + g)::date as day from generate_series(0, 7) g) dy
     where p.benevole_only and p.active and p.deleted_at is null and p.fiche ->> 'rythme' = 'regulier'
  loop
    continue when r.t_open is null;
    continue when exists (select 1 from public.links x where x.partner_id = r.partner_id and x.window_date = r.day and x.status <> 'annulee');
    continue when ((r.day + r.t_open) at time zone 'Europe/Paris') - interval '5 minutes' <= now();
    v_kg := coalesce(nullif((regexp_match(coalesce(r.fiche ->> 'volumeRange', ''), '(\d+)'))[1], '')::numeric, 10);
    v_kg := least(25, greatest(1, v_kg));
    insert into public.links (city_id, partner_id, status, kg_estime, is_fresh, mode_required, window_date, window_from, window_to, denree, recurring)
    values (r.city_id, r.partner_id, 'proposee', v_kg, false, 'walk', r.day, r.t_open, least(r.t_open + interval '1 hour', time '23:59'), 'Collecte régulière', true);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.generate_recurring_links() from public;

create or replace function public.run_link_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare l public.links%rowtype; n int := 0; u uuid; v_partner text; v_today date := (now() at time zone 'Europe/Paris')::date;
begin
  n := public.generate_recurring_links();
  -- récurrents créés à l'avance : les Linkers sont prévenus la veille
  for l in select * from public.links x
            where x.status = 'proposee' and x.linker_id is null and x.recurring and x.broadcasted_at is null
              and x.window_date <= v_today + 1 and public.link_start_ts(x) - interval '5 minutes' > now() loop
    perform public.notify_linkers_link(l, 'Un Link est demandé');
    update public.links set broadcasted_at = now() where id = l.id;
    n := n + 1;
  end loop;
  for l in select * from public.links x
            where x.status = 'proposee' and x.linker_id is null and x.reminded_at is null
              and public.link_start_ts(x) - interval '15 minutes' <= now() and public.link_start_ts(x) - interval '5 minutes' > now() loop
    perform public.notify_linkers_link(l, 'Rappel : un Link attend un Linker');
    update public.links set reminded_at = now() where id = l.id;
    n := n + 1;
  end loop;
  for l in select * from public.links x
            where x.status = 'proposee' and x.linker_id is null and x.expired_notified_at is null
              and public.link_start_ts(x) - interval '5 minutes' <= now() loop
    select name into v_partner from public.partners where id = l.partner_id;
    for u in select * from public.admin_recipients(l.city_id) loop
      perform public.notify(u, l.city_id, 'link', 'Personne n''a pris un Link',
        coalesce(v_partner, 'Un partenaire') || ' — ' || l.kg_estime || ' kg le ' || to_char(l.window_date, 'DD/MM') || ' à ' || replace(to_char(l.window_from, 'HH24:MI'), ':', 'h') || ' : attribue-le à un Linker depuis le Planning.',
        '/planning', 'linkexpired:' || l.id);
    end loop;
    update public.notifications set ack_at = now(), read_at = coalesce(read_at, now())
     where key in ('linknew:' || l.id, 'linkremind:' || l.id) and ack_at is null;
    update public.links set expired_notified_at = now() where id = l.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.run_link_reminders() from public;
grant execute on function public.run_link_reminders() to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
