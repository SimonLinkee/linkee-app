-- Linkee — migration 091 : dates de collecte d'une demande de Cerfa (pour nommer le PDF émis)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 044 (087 si elle est passée : ses collectes sont comptées aussi).
--
-- Quand la comptabilité téléverse un Cerfa, l'app le nomme « Cerfa_N<n° d'ordre du reçu>_Linkee_<date de collecte>.pdf ».
-- Le numéro est lu dans le PDF ; la date, ce sont les collectes que le partenaire a choisies :
--   • demande manuelle : la collecte associée à chaque document coché (« Collecte associée »), ou à défaut la date du document ;
--   • Cerfa automatique (migration 087) : les collectes de la période rattachées à la demande.
-- Cette fonction renvoie ces dates (triées, sans doublon). Lecture seule, réservée à ceux qui peuvent voir la demande.

create or replace function public.cerfa_request_dates(p_id uuid)
returns date[]
language plpgsql stable security definer set search_path = public as $$
declare
  v date[];
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  if not public.can_see_cerfa_request(p_id) then raise exception 'Accès refusé.'; end if;

  select coalesce(array_agg(distinct d order by d), '{}'::date[]) into v
    from (
      select c.scheduled_date as d
        from public.cerfa_request_documents rd
        join public.documents doc on doc.id = rd.document_id
        join public.collectes c on c.id = doc.collecte_id
       where rd.request_id = p_id and rd.active
      union
      select doc.doc_date
        from public.cerfa_request_documents rd
        join public.documents doc on doc.id = rd.document_id
       where rd.request_id = p_id and rd.active and doc.collecte_id is null and doc.doc_date is not null
    ) x;

  -- Cerfa automatiques : table créée par la migration 087 (absente tant qu'elle n'est pas passée)
  if to_regclass('public.cerfa_request_collectes') is not null then
    execute 'select coalesce(array_agg(distinct d order by d), ''{}''::date[]) from (
               select unnest($1) as d
               union
               select c.scheduled_date
                 from public.cerfa_request_collectes rc
                 join public.collectes c on c.id = rc.collecte_id
                where rc.request_id = $2 and rc.active
             ) y'
       into v using v, p_id;
  end if;

  return v;
end $$;
revoke all on function public.cerfa_request_dates(uuid) from public;
grant execute on function public.cerfa_request_dates(uuid) to authenticated;
