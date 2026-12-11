-- Linkee — migration 103 : les Links déjà pris sont visibles de tous les Linkers de la ville, avec le prénom de celui qui l'a pris
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 051.
--
-- Avant : un Linker ne voyait que les Links encore proposés de sa ville + les siens.
-- Maintenant : il voit aussi les Links acceptés / collectés par les AUTRES Linkers de sa ville, avec uniquement
--   • le prénom + l'initiale du nom (« Marie D. »), le personnage et le level du Linker qui l'a pris ;
--   • le partenaire, le jour, l'horaire et les kilos.
-- Rien d'autre : ni téléphone, ni adresse (partenaire et association masquées), ni nom de l'association, ni photos.
-- (Rappel de la migration 036 : les coordonnées des Linkers restent réservées au Superadmin et à l'antenne.)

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
                            or (l.city_id = k.city_id and l.status = 'proposee')
                            or (l.city_id = k.city_id and l.status in ('acceptee', 'collectee') and l.window_date >= current_date))
    join public.partners p on p.id = l.partner_id and p.deleted_at is null
    left join public.beneficiaries b on b.id = l.beneficiary_id
    left join public.linkers tk on tk.id = l.linker_id
    left join public.profiles tp on tp.id = l.linker_id
   where k.id = auth.uid()
   order by l.window_date, l.window_from $$;

revoke all on function public.linker_links() from public;
grant execute on function public.linker_links() to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
