-- Linkee — migration 095 : une déclaration faite depuis le lien porte TOUJOURS une date de collecte
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 094.
--
-- Avant : « Autre date / dépôt direct » donnait une déclaration sans date, donc impossible à compter dans un Cerfa.
-- Maintenant le partenaire choisit une collecte OU saisit la date de la collecte (jamais dans le futur) : elle est gardée dans
-- partner_declarations.don_date. Comme pour un justificatif, le don compte quand le logisticien a validé une collecte ce jour-là.

alter table public.partner_declarations add column if not exists don_date date;

-- Les dons à compter : la date d'une déclaration = celle de sa collecte, ou la date saisie
create or replace function public._don_sources(p_partner uuid default null)
returns table(kind text, source_id uuid, partner_id uuid, city_id uuid, day date, amount numeric, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select 'doc'::text, d.id, d.partner_id, p.city_id, d.doc_date, d.don_amount, d.created_at
    from public.documents d join public.partners p on p.id = d.partner_id
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and d.don_amount is not null and (p_partner is null or d.partner_id = p_partner)
     and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
  union all
  select 'decl'::text, dc.id, dc.partner_id, p.city_id, coalesce(c.scheduled_date, dc.don_date), dc.value, dc.created_at
    from public.partner_declarations dc
    join public.partners p on p.id = dc.partner_id
    left join public.collectes c on c.id = dc.collecte_id and c.partner_id = dc.partner_id
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and dc.value is not null and dc.value > 0
     and (c.id is null or c.status <> 'annule')
     and coalesce(c.scheduled_date, dc.don_date) is not null
     and (p_partner is null or dc.partner_id = p_partner)
     and not exists (select 1 from public.cerfa_request_declarations x where x.declaration_id = dc.id)
     and not exists (select 1 from public.documents d where d.partner_id = dc.partner_id and d.don_amount is not null and d.doc_date = coalesce(c.scheduled_date, dc.don_date))
$$;
revoke all on function public._don_sources(uuid) from public;

-- Contrôles de l'antenne : la date d'une déclaration tient compte de la date saisie
create or replace function public.cerfa_request_checks(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  r public.cerfa_requests%rowtype; v_docs jsonb; v_decl jsonb; v_cols jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  if not public.can_see_cerfa_request(p_id) then raise exception 'Accès refusé.'; end if;
  select * into r from public.cerfa_requests where id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'name', d.name, 'amount', d.don_amount, 'date', d.doc_date,
           'collecte', public._don_collecte_state(d.partner_id, d.doc_date)) order by d.doc_date, d.name), '[]'::jsonb)
    into v_docs
    from public.cerfa_request_documents rd join public.documents d on d.id = rd.document_id
   where rd.request_id = p_id and rd.active;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', dc.id, 'amount', rdc.value, 'date', coalesce(c.scheduled_date, dc.don_date), 'created_at', dc.created_at, 'note', dc.note,
           'collecte', public._don_collecte_state(dc.partner_id, coalesce(c.scheduled_date, dc.don_date))) order by coalesce(c.scheduled_date, dc.don_date), dc.created_at), '[]'::jsonb)
    into v_decl
    from public.cerfa_request_declarations rdc
    join public.partner_declarations dc on dc.id = rdc.declaration_id
    left join public.collectes c on c.id = dc.collecte_id
   where rdc.request_id = p_id and rdc.active;

  if (jsonb_array_length(v_docs) > 0 or jsonb_array_length(v_decl) > 0) and r.period_start is not null then
    select coalesce(jsonb_agg(jsonb_build_object('date', c.scheduled_date, 'status', c.status) order by c.scheduled_date), '[]'::jsonb)
      into v_cols
      from public.collectes c
     where c.partner_id = r.partner_id and c.source = 'planning' and c.kind in ('partner', 'exceptionnel', 'demande_client')
       and c.status <> 'annule' and c.scheduled_date between r.period_start and r.period_end
       and not exists (select 1 from public.documents d where d.partner_id = c.partner_id and d.don_amount is not null and d.doc_date = c.scheduled_date)
       and not exists (select 1 from public.partner_declarations x left join public.collectes c2 on c2.id = x.collecte_id
                        where x.partner_id = c.partner_id and x.value > 0 and coalesce(c2.scheduled_date, x.don_date) = c.scheduled_date);
  end if;

  return jsonb_build_object('docs', v_docs, 'declarations', v_decl, 'collectes_sans_document', v_cols);
end $$;
revoke all on function public.cerfa_request_checks(uuid) from public;
grant execute on function public.cerfa_request_checks(uuid) to authenticated;

-- Dates de collecte d'une demande (nom du PDF émis)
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
      select doc.doc_date as d
        from public.cerfa_request_documents rd join public.documents doc on doc.id = rd.document_id
       where rd.request_id = p_id and rd.active and doc.doc_date is not null
      union
      select c.scheduled_date
        from public.cerfa_request_documents rd
        join public.documents doc on doc.id = rd.document_id
        join public.collectes c on c.id = doc.collecte_id
       where rd.request_id = p_id and rd.active and doc.doc_date is null
      union
      select coalesce(c.scheduled_date, dc.don_date)
        from public.cerfa_request_declarations rdc
        join public.partner_declarations dc on dc.id = rdc.declaration_id
        left join public.collectes c on c.id = dc.collecte_id
       where rdc.request_id = p_id and rdc.active
    ) x
   where d is not null;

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

select 'ok' as resultat;
