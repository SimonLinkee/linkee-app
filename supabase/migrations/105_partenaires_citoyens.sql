-- Linkee — migration 105 : partenaires « camion » ou « citoyen », Linker référent, association par défaut par jour, Links récurrents
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 051, 062 et 104.
--
-- 1) Un partenaire est « camion » (tournée du logisticien) OU « citoyen » (Links, à pied / à vélo). Rien d'autre.
--    citoyen = la case « collecte bénévole » (benevole_only) ; le picto 🎒 (allow_backpack) est aligné dessus.
--    ⚠ Un partenaire qui avait activé le sac à dos lui-même SANS être « bénévole seulement » repasse en camion.
--    Le partenaire ne peut plus rien activer lui-même (c'est Linkee qui décide) et ne voit jamais le mot « bénévole ».
-- 2) Réglages cachés au partenaire (table à part, lisible par l'équipe seulement) :
--      • un Linker référent : ses Links lui sont attribués d'office, sans passer par la diffusion à tous ;
--      • une association de destination par défaut pour chaque jour de la semaine (0 = lundi … 6 = dimanche).
-- 3) Links récurrents : pour un partenaire citoyen « régulier », un Link est créé automatiquement pour aujourd'hui et demain
--    aux heures de son créneau (fiche partenaire).
-- 4) Les messages envoyés au partenaire ne parlent plus de Linker ni de bénévole.

-- 1) citoyen = benevole_only --------------------------------------------------------------------------------------------
update public.partners set allow_backpack = benevole_only where allow_backpack is distinct from benevole_only;

create or replace function public.guard_partner_update() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.admin_in_city(old.city_id) then
    if new.city_id is distinct from old.city_id
       or new.name is distinct from old.name
       or new.category is distinct from old.category
       or new.admin_slot is distinct from old.admin_slot
       or new.admin_volume_range is distinct from old.admin_volume_range
       or new.admin_comment is distinct from old.admin_comment
       or new.active is distinct from old.active
       or new.deleted_at is distinct from old.deleted_at
       or new.benevole_only is distinct from old.benevole_only
       or new.allow_backpack is distinct from old.allow_backpack
       or new.allow_car is distinct from old.allow_car
       or (new.fiche - array['contacts','access','accessNote','hours','denrees','cerfaFrequency'])
          is distinct from (old.fiche - array['contacts','access','accessNote','hours','denrees','cerfaFrequency']) then
      raise exception 'Ces champs sont définis par Linkee';
    end if;
  end if;
  return new;
end $$;

-- 2) Réglages cachés au partenaire --------------------------------------------------------------------------------------
create table if not exists public.partner_link_settings (
  partner_id uuid primary key references public.partners(id) on delete cascade,
  referent_linker_id uuid references public.linkers(id) on delete set null,
  destinations jsonb not null default '{}'::jsonb,   -- {"0": "<id association>", "3": "<id association>"} (0 = lundi)
  updated_at timestamptz not null default now()
);
alter table public.partner_link_settings enable row level security;
drop policy if exists pls_read on public.partner_link_settings;
create policy pls_read on public.partner_link_settings for select to authenticated
  using (exists (select 1 from public.partners p where p.id = partner_id and public.staff_in_city(p.city_id)));
drop policy if exists pls_write on public.partner_link_settings;
create policy pls_write on public.partner_link_settings for all to authenticated
  using (exists (select 1 from public.partners p where p.id = partner_id and public.admin_in_city(p.city_id)))
  with check (exists (select 1 from public.partners p where p.id = partner_id and public.admin_in_city(p.city_id)));

-- 3) À la création d'un Link : association du jour, puis Linker référent, sinon diffusion à tous (notification plein écran) ----
create or replace function public.trg_links_broadcast() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_ref uuid; v_dests jsonb; v_dest uuid; v_partner text;
begin
  if tg_op = 'INSERT' then
    if new.status = 'proposee' and new.linker_id is null then
      select s.referent_linker_id, s.destinations into v_ref, v_dests from public.partner_link_settings s where s.partner_id = new.partner_id;
      -- association de destination par défaut de ce jour de la semaine (prioritaire sur la plus proche)
      begin
        v_dest := nullif(v_dests ->> ((extract(isodow from new.window_date)::int - 1)::text), '')::uuid;
      exception when others then v_dest := null; end;
      if v_dest is not null and exists (select 1 from public.beneficiaries b where b.id = v_dest and b.city_id = new.city_id and b.deleted_at is null) then
        update public.links set beneficiary_id = v_dest where id = new.id;
      end if;
      -- Linker référent : attribué d'office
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
      perform public.notify_linkers_link(new, 'Un Link est demandé');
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

-- 4) Messages au partenaire : plus de « Linker » ni de « bénévole » ; message aux admins : « citoyen » ---------------------
create or replace function public.trg_notify_link() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_partner text; v_asso text; u uuid;
begin
  if tg_op = 'INSERT' and new.status = 'proposee' then
    select name into v_partner from public.partners where id = new.partner_id;
    for u in select id from public.profiles where active and (role = 'admin_principal' or (role = 'admin_local' and city_id = new.city_id)) loop
      perform public.notify(u, new.city_id, 'link', 'Nouveau Link citoyen',
        coalesce(v_partner, 'Un partenaire') || ' — ' || new.kg_estime || ' kg le ' || to_char(new.window_date, 'DD/MM'),
        '/links-benevoles', 'link:' || new.id);
    end loop;
    return null;
  end if;
  if tg_op = 'UPDATE' and new.status is distinct from old.status and new.status in ('acceptee', 'livree') then
    select name into v_asso from public.beneficiaries where id = new.beneficiary_id;
    for u in select pu.profile_id from public.partner_users pu where pu.partner_id = new.partner_id loop
      perform public.notify(u, new.city_id,
        'link',
        case when new.status = 'acceptee' then 'Ta collecte est prise en charge' else 'Ta collecte a été livrée' end,
        case when new.status = 'acceptee' then 'Quelqu''un va passer collecter tes invendus à l''heure demandée.'
             else coalesce(new.weight_actual::text || ' kg livrés à ' || coalesce(v_asso, 'l''association'), 'Livraison confirmée.') end,
        '/espace-partenaire', 'link:' || new.id || ':' || new.status);
    end loop;
  end if;
  return null;
end $$;

-- 5) Links récurrents des partenaires citoyens « réguliers » (aujourd'hui + demain, heure de Paris) -------------------------
create or replace function public.generate_recurring_links() returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; r record; v_today date := (now() at time zone 'Europe/Paris')::date; v_kg numeric;
begin
  for r in
    select p.id as partner_id, p.city_id, p.fiche, dy.day,
           (select min(t) from public.planning_slot_opens(p.fiche -> 'creneaux', dy.day) t) as t_open
      from public.partners p
      cross join (select v_today as day union all select v_today + 1) dy
     where p.benevole_only and p.active and p.deleted_at is null and p.fiche ->> 'rythme' = 'regulier'
  loop
    continue when r.t_open is null;
    continue when exists (select 1 from public.links x where x.partner_id = r.partner_id and x.window_date = r.day and x.status <> 'annulee');
    continue when ((r.day + r.t_open) at time zone 'Europe/Paris') - interval '5 minutes' <= now(); -- déjà fermé : on ne crée pas un Link qu'on ne peut plus prendre
    -- volume : premier nombre de « volume estimatif habituel » de la fiche (ex. « 10/20kg » → 10), 10 kg par défaut, 25 kg maximum
    v_kg := coalesce(nullif((regexp_match(coalesce(r.fiche ->> 'volumeRange', ''), '(\d+)'))[1], '')::numeric, 10);
    v_kg := least(25, greatest(1, v_kg));
    insert into public.links (city_id, partner_id, status, kg_estime, is_fresh, mode_required, window_date, window_from, window_to, denree)
    values (r.city_id, r.partner_id, 'proposee', v_kg, false, 'walk', r.day, r.t_open, least(r.t_open + interval '1 hour', time '23:59'), 'Collecte régulière');
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.generate_recurring_links() from public;

-- la fonction de relance (104) génère aussi les Links récurrents du jour
create or replace function public.run_link_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare l public.links%rowtype; n int := 0; u uuid; v_partner text;
begin
  n := public.generate_recurring_links();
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
