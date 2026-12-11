-- Linkee — migration 104 : un Link demandé prévient TOUS les Linkers de la ville (plein écran), relance 15 min avant, Link fermé 5 min avant l'heure
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 100 (notify_ack) et 103.
--
-- • Dès qu'un Link est demandé (statut « proposée », personne dessus) : tous les Linkers de la ville reçoivent une notification
--   plein écran à confirmer (« OK, j'ai vu »), comme les demandes de collecte côté équipe. Elle part aussi en notification téléphone.
-- • Si le Link est pris par quelqu'un avant que le Linker l'ait vue, elle disparaît toute seule (elle n'est plus à confirmer).
-- • Le Link reste proposé jusqu'à 5 minutes avant le début de la fenêtre demandée ; après, on ne peut plus le prendre.
-- • 15 minutes avant le début, s'il est toujours libre : relance à tous les Linkers de la ville.
-- • S'il n'a toujours pas de Linker quand il se ferme : l'antenne et le Superadmin sont prévenus (ils peuvent l'attribuer).
-- Les heures de la fenêtre sont des heures de Paris.

alter table public.links add column if not exists reminded_at timestamptz;          -- relance « 15 min avant » envoyée
alter table public.links add column if not exists expired_notified_at timestamptz;  -- antenne prévenue « personne n'a pris ce Link »

-- Début de la fenêtre demandée, en vrai horodatage (heure de Paris)
create or replace function public.link_start_ts(l public.links) returns timestamptz
  language sql stable as $$ select (l.window_date + l.window_from) at time zone 'Europe/Paris' $$;

-- 1) Nouveau Link proposé → tous les Linkers actifs de la ville (à confirmer) -------------------------------------------
create or replace function public.notify_linkers_link(p_link public.links, p_title text) returns void
  language plpgsql security definer set search_path = public as $$
declare v_partner text; v_body text; u uuid;
begin
  select name into v_partner from public.partners where id = p_link.partner_id;
  v_body := coalesce(v_partner, 'Un partenaire') || ' — ' || p_link.kg_estime || ' kg, le ' || to_char(p_link.window_date, 'DD/MM')
            || ' de ' || replace(to_char(p_link.window_from, 'HH24:MI'), ':', 'h') || ' à ' || replace(to_char(p_link.window_to, 'HH24:MI'), ':', 'h')
            || '. Le premier qui le prend l''a !';
  for u in select k.id from public.linkers k join public.profiles pr on pr.id = k.id
            where k.city_id = p_link.city_id and pr.role = 'linker' and coalesce(pr.active, true) loop
    perform public.notify_ack(u, p_link.city_id, 'link', p_title, v_body, '/linker/link/' || p_link.id,
                              case when p_title like 'Rappel%' then 'linkremind:' else 'linknew:' end || p_link.id);
  end loop;
end $$;
revoke all on function public.notify_linkers_link(public.links, text) from public;

create or replace function public.trg_links_broadcast() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'proposee' and new.linker_id is null then
      perform public.notify_linkers_link(new, 'Un Link est demandé');
    end if;
  else
    -- le Link vient d'être pris (ou terminé / annulé) : les écrans « à confirmer » encore en attente disparaissent
    if old.status = 'proposee' and new.status <> 'proposee' then
      update public.notifications set ack_at = now(), read_at = coalesce(read_at, now())
       where key in ('linknew:' || new.id, 'linkremind:' || new.id) and ack_at is null;
    end if;
    -- un Linker se désiste / l'antenne retire l'attribution : le Link est de nouveau proposé à tous
    if old.status <> 'proposee' and new.status = 'proposee' and new.linker_id is null then
      perform public.notify_linkers_link(new, 'Un Link est de nouveau disponible');
    end if;
  end if;
  return null;
end $$;
drop trigger if exists links_broadcast on public.links;
create trigger links_broadcast after insert or update of status on public.links for each row execute function public.trg_links_broadcast();

-- 2) Prendre un Link : seulement s'il est de ma ville et jusqu'à 5 min avant l'heure demandée -------------------------
create or replace function public.accept_link(p_link_id uuid) returns public.links
language plpgsql security definer set search_path = public as $$
declare v_role public.user_role; v_row public.links%rowtype; v_city uuid;
begin
  select role into v_role from public.profiles where id = auth.uid();
  if v_role is distinct from 'linker' then raise exception 'Réservé aux Linkers.'; end if;
  select city_id into v_city from public.linkers where id = auth.uid();
  select * into v_row from public.links where id = p_link_id;
  if v_row.id is null or v_row.city_id is distinct from v_city then raise exception 'Link introuvable.'; end if;
  if v_row.status = 'proposee' and v_row.linker_id is null and public.link_start_ts(v_row) - interval '5 minutes' <= now() then
    raise exception 'Ce Link n''est plus proposé : il est trop proche de l''heure demandée.';
  end if;
  update public.links set status = 'acceptee', linker_id = auth.uid(), accepted_at = now()
    where id = p_link_id and status = 'proposee' and linker_id is null
    returning * into v_row;
  if v_row.id is null then raise exception 'Ce Link vient d''être pris par un autre Linker.'; end if;
  return v_row;
end $$;
revoke all on function public.accept_link(uuid) from public;
grant execute on function public.accept_link(uuid) to authenticated;

-- 3) Ce que voit le Linker : les Links proposés disparaissent 5 min avant l'heure (même fonction que la 103, une condition de plus)
drop function if exists public.linker_links();
create or replace function public.linker_links()
returns table(id uuid, status text, kg_estime numeric, is_fresh boolean, mode_required text, window_date date, window_from time,
              window_to time, asso_confirmed boolean, linker_id uuid, denree text, photo_paths text[],
              partner_name text, partner_address text, partner_allow_backpack boolean, partner_allow_car boolean, partner_access jsonb,
              beneficiary_name text, beneficiary_address text,
              partner_contacts jsonb, partner_access_note text, beneficiary_contacts jsonb, beneficiary_access_note text,
              taker_name text, taker_character text, taker_level int)
language sql stable security definer set search_path = public as $$
  select l.id, l.status, l.kg_estime, l.is_fresh, l.mode_required, l.window_date, l.window_from, l.window_to,
         l.asso_confirmed, l.linker_id, l.denree,
         case when l.linker_id is null or l.linker_id = k.id then l.photo_paths end,
         p.name,
         case when l.linker_id is null or l.linker_id = k.id then p.address end,
         p.allow_backpack, p.allow_car, coalesce(p.fiche->'access', p.access),
         case when l.linker_id is null or l.linker_id = k.id then b.name end,
         case when l.linker_id is null or l.linker_id = k.id then b.address end,
         case when l.linker_id = k.id and l.status in ('acceptee', 'collectee') then public.contacts_phones(coalesce(p.fiche->'contacts', p.contacts)) end,
         case when l.linker_id = k.id and l.status in ('acceptee', 'collectee') then coalesce(p.fiche->>'accessNote', p.access_note) end,
         case when l.linker_id = k.id and l.status in ('acceptee', 'collectee') then public.contacts_phones(coalesce(b.fiche->'contacts', b.contacts)) end,
         case when l.linker_id = k.id and l.status in ('acceptee', 'collectee') then coalesce(b.fiche->>'accessNote', b.access_note) end,
         case when l.linker_id is not null then
           coalesce(nullif(split_part(trim(tp.full_name), ' ', 1), ''), 'Un Linker')
           || case when position(' ' in trim(coalesce(tp.full_name, ''))) > 0
                   then ' ' || upper(left(trim(substr(trim(tp.full_name), position(' ' in trim(tp.full_name)) + 1)), 1)) || '.' else '' end
         end,
         case when l.linker_id is not null then tk.character end,
         case when l.linker_id is not null then tk.level end
    from public.linkers k
    join public.profiles pr on pr.id = k.id and pr.role = 'linker' and coalesce(pr.active, true)
    join public.links l on (l.linker_id = k.id
                            or (l.city_id = k.city_id and l.status = 'proposee' and l.linker_id is null
                                and public.link_start_ts(l) - interval '5 minutes' > now())
                            or (l.city_id = k.city_id and l.status in ('acceptee', 'collectee') and l.window_date >= current_date))
    join public.partners p on p.id = l.partner_id and p.deleted_at is null
    left join public.beneficiaries b on b.id = l.beneficiary_id
    left join public.linkers tk on tk.id = l.linker_id
    left join public.profiles tp on tp.id = l.linker_id
   where k.id = auth.uid()
   order by l.window_date, l.window_from $$;
revoke all on function public.linker_links() from public;
grant execute on function public.linker_links() to authenticated;

-- 4) Relances et alerte « personne n'a pris ce Link » (idempotent : peut être appelée aussi souvent qu'on veut) -------------
create or replace function public.run_link_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare l public.links%rowtype; n int := 0; u uuid; v_partner text;
begin
  -- relance : toujours libre, début dans moins de 15 min (mais plus de 5 min : après, il est fermé)
  for l in select * from public.links x
            where x.status = 'proposee' and x.linker_id is null and x.reminded_at is null
              and public.link_start_ts(x) - interval '15 minutes' <= now() and public.link_start_ts(x) - interval '5 minutes' > now() loop
    perform public.notify_linkers_link(l, 'Rappel : un Link attend un Linker');
    update public.links set reminded_at = now() where id = l.id;
    n := n + 1;
  end loop;
  -- fermé sans Linker : l'antenne et le Superadmin sont prévenus une fois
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
     where key in ('linknew:' || l.id, 'linkremind:' || l.id) and ack_at is null; -- plus à confirmer : le Link est fermé
    update public.links set expired_notified_at = now() where id = l.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.run_link_reminders() from public;
grant execute on function public.run_link_reminders() to authenticated;

-- 5) Tâche planifiée toutes les minutes, si l'extension pg_cron est disponible (sinon : l'appli appelle la fonction toutes les 30 s
--    quand un Linker ou un membre de l'équipe a l'appli ouverte)
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'link-reminders';
  perform cron.schedule('link-reminders', '* * * * *', 'select public.run_link_reminders()');
exception when others then
  raise notice 'pg_cron non activé (%) : les relances partiront quand l''appli est ouverte.', sqlerrm;
end $$;

notify pgrst, 'reload schema';
select 'ok' as resultat;
