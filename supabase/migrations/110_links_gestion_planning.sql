-- Linkee — migration 110 : gestion des Links citoyens depuis le Planning (annuler, supprimer, commenter, modifier),
-- avec ce que le Linker voit sur son appli : message de l'antenne, motif d'annulation, et prévenu des changements.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 104.

alter table public.links add column if not exists team_note text;   -- commentaire de l'équipe, visible par le Linker du Link

-- 1) Ce que voit le Linker : + message de l'équipe et motif d'annulation (seulement pour SES Links)
drop function if exists public.linker_links();
create or replace function public.linker_links()
returns table(id uuid, status text, kg_estime numeric, is_fresh boolean, mode_required text, window_date date, window_from time,
              window_to time, asso_confirmed boolean, linker_id uuid, denree text, photo_paths text[],
              partner_name text, partner_address text, partner_allow_backpack boolean, partner_allow_car boolean, partner_access jsonb,
              beneficiary_name text, beneficiary_address text,
              partner_contacts jsonb, partner_access_note text, beneficiary_contacts jsonb, beneficiary_access_note text,
              taker_name text, taker_character text, taker_level int, team_note text, motif text)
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
         case when l.linker_id is not null then tk.level end,
         case when l.linker_id = k.id then l.team_note end,
         case when l.linker_id = k.id then l.motif end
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

-- 2) Le Linker est prévenu quand l'équipe annule, commente ou modifie son Link
create or replace function public.trg_links_staff_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_partner text; v_what text;
begin
  if old.linker_id is null then return null; end if;
  select name into v_partner from public.partners where id = new.partner_id;
  v_partner := coalesce(v_partner, 'Un partenaire');
  if new.status = 'annulee' and old.status is distinct from 'annulee' then
    perform public.notify_ack(old.linker_id, new.city_id, 'link', 'Un de tes Links est annulé',
      v_partner || ' — le ' || to_char(new.window_date, 'DD/MM') || ' à ' || replace(to_char(new.window_from, 'HH24:MI'), ':', 'h') || coalesce(' : ' || nullif(new.motif, ''), '.'),
      '/linker/link/' || new.id, 'linkcancel:' || new.id);
  elsif new.status in ('acceptee', 'collectee') then
    if new.team_note is distinct from old.team_note and coalesce(new.team_note, '') <> '' then
      perform public.notify(old.linker_id, new.city_id, 'link', 'Message de l''antenne sur ton Link', v_partner || ' : ' || new.team_note, '/linker/link/' || new.id, 'linknote:' || new.id || ':' || md5(new.team_note));
    end if;
    if new.window_date is distinct from old.window_date or new.window_from is distinct from old.window_from or new.window_to is distinct from old.window_to
       or new.kg_estime is distinct from old.kg_estime or new.beneficiary_id is distinct from old.beneficiary_id then
      v_what := case when new.window_date is distinct from old.window_date or new.window_from is distinct from old.window_from or new.window_to is distinct from old.window_to then 'horaire' else 'détails' end;
      perform public.notify(old.linker_id, new.city_id, 'link', 'Ton Link a été modifié',
        v_partner || ' — le ' || to_char(new.window_date, 'DD/MM') || ' de ' || replace(to_char(new.window_from, 'HH24:MI'), ':', 'h') || ' à ' || replace(to_char(new.window_to, 'HH24:MI'), ':', 'h') || ', ' || new.kg_estime || ' kg. Vérifie la fiche.',
        '/linker/link/' || new.id, 'linkedit:' || new.id || ':' || extract(epoch from now())::bigint);
    end if;
  end if;
  return null;
end $$;
drop trigger if exists links_staff_change on public.links;
create trigger links_staff_change after update of status, team_note, window_date, window_from, window_to, kg_estime, beneficiary_id on public.links
  for each row execute function public.trg_links_staff_change();

-- 3) Suppression d'un Link déjà pris : le Linker est prévenu
create or replace function public.trg_links_deleted() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_partner text;
begin
  if old.linker_id is not null and old.status in ('acceptee', 'collectee') then
    select name into v_partner from public.partners where id = old.partner_id;
    perform public.notify_ack(old.linker_id, old.city_id, 'link', 'Un de tes Links est supprimé',
      coalesce(v_partner, 'Un partenaire') || ' — le ' || to_char(old.window_date, 'DD/MM') || ' à ' || replace(to_char(old.window_from, 'HH24:MI'), ':', 'h') || ' n''est plus à faire.',
      '/linker/accueil', 'linkdeleted:' || old.id);
  end if;
  return old;
end $$;
drop trigger if exists links_deleted on public.links;
create trigger links_deleted before delete on public.links for each row execute function public.trg_links_deleted();

notify pgrst, 'reload schema';
select 'ok' as resultat;
