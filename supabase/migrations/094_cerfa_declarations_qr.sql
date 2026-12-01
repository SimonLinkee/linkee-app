-- Linkee — migration 094 : les déclarations faites depuis le lien / QR code comptent dans les Cerfa (partenaires hors boulangeries)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 085, 089, 092 et 093.
--
-- Deux chemins, un seul résultat :
--   • espace partenaire : un justificatif (document + date de collecte + montant) ;
--   • lien / QR code : une déclaration avec un MONTANT (sans fichier obligatoire) rattachée à une collecte.
-- Dans les deux cas, dès que la collecte est VALIDÉE par le logisticien, le don entre dans le total des Cerfa (ponctuel : une demande
-- par don ; mensuel / trimestriel / annuel : une demande par période). L'antenne valide toujours.
--   • Pas de doublon : si un justificatif existe pour la même date de collecte, il remplace la déclaration (c'est la preuve).
--   • Une déclaration sans collecte choisie (« autre date / dépôt direct ») ne compte pas : pas de date de collecte à vérifier.
--   • Boulangeries : inchangé, leur valeur vient de leurs produits (barème) au moment où le logisticien valide la collecte.

-- 1) Déclarations prises dans une demande ----------------------------------------------------------------------------------
create table if not exists public.cerfa_request_declarations (
  request_id uuid not null references public.cerfa_requests(id) on delete cascade,
  declaration_id uuid not null references public.partner_declarations(id) on delete cascade,
  value numeric(12,2) not null,
  active boolean not null default true,
  primary key (request_id, declaration_id)
);
create unique index if not exists cerfa_decl_one_active on public.cerfa_request_declarations (declaration_id) where active;
alter table public.cerfa_request_declarations enable row level security;
drop policy if exists cerfa_decl_read on public.cerfa_request_declarations;
create policy cerfa_decl_read on public.cerfa_request_declarations for select to authenticated
  using (public.can_see_cerfa_request(request_id));

-- Une demande refusée libère ses déclarations (elles ne repartent pas toutes seules : l'antenne gère avec le partenaire)
create or replace function public.trg_cerfa_release_declarations() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    update public.cerfa_request_declarations set active = (new.status <> 'refusee') where request_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists cerfa_release_declarations on public.cerfa_requests;
create trigger cerfa_release_declarations after update of status on public.cerfa_requests
  for each row execute function public.trg_cerfa_release_declarations();

-- Une déclaration prise dans une demande active ne peut plus être supprimée
create or replace function public.trg_guard_declaration_delete() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.cerfa_request_declarations where declaration_id = old.id and active) then
    raise exception 'Cette déclaration est utilisée dans une demande de Cerfa : elle ne peut pas être supprimée.';
  end if;
  return old;
end $$;
drop trigger if exists guard_declaration_delete on public.partner_declarations;
create trigger guard_declaration_delete before delete on public.partner_declarations
  for each row execute function public.trg_guard_declaration_delete();

-- 2) Les dons « à compter » : justificatifs + déclarations avec montant, pas encore dans une demande -------------------------
create or replace function public._don_sources(p_partner uuid default null)
returns table(kind text, source_id uuid, partner_id uuid, city_id uuid, day date, amount numeric, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select 'doc'::text, d.id, d.partner_id, p.city_id, d.doc_date, d.don_amount, d.created_at
    from public.documents d join public.partners p on p.id = d.partner_id
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and d.don_amount is not null and (p_partner is null or d.partner_id = p_partner)
     and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
  union all
  select 'decl'::text, dc.id, dc.partner_id, p.city_id, c.scheduled_date, dc.value, dc.created_at
    from public.partner_declarations dc
    join public.partners p on p.id = dc.partner_id
    join public.collectes c on c.id = dc.collecte_id and c.partner_id = dc.partner_id
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and dc.value is not null and dc.value > 0 and c.status <> 'annule'
     and (p_partner is null or dc.partner_id = p_partner)
     and not exists (select 1 from public.cerfa_request_declarations x where x.declaration_id = dc.id)
     and not exists (select 1 from public.documents d where d.partner_id = dc.partner_id and d.don_amount is not null and d.doc_date = c.scheduled_date)
$$;
revoke all on function public._don_sources(uuid) from public;

-- 3) Création des demandes (remplace la version de la migration 092 : justificatifs ET déclarations) --------------------------
create or replace function public.generate_don_requests(p_today date default current_date, p_partner uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  pr record; per record; v_req uuid; v_len int; v_total numeric; v_nb int; v_missing jsonb;
  v_created int := 0; v_wait int := 0;
begin
  -- les attentes de ces partenaires sont recalculées ci-dessous
  delete from public.cerfa_periods cp using public.partners p
   where cp.partner_id = p.id and cp.status = 'attente' and coalesce(p.category, '') !~* 'boulang'
     and (p_partner is null or cp.partner_id = p_partner);

  -- a) fréquence « ponctuel » : une demande par don, dès que sa collecte est validée
  for pr in
    select s.kind, s.source_id, s.partner_id, s.city_id, s.day, s.amount
      from public._don_sources(p_partner) s join public.partners p on p.id = s.partner_id
     where public.cerfa_freq_of(p.fiche, p.category) = 'ponctuel'
     order by s.day, s.created_at
  loop
    if public._don_blocked(pr.partner_id, pr.day) then
      insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
        values (pr.partner_id, pr.day, pr.day, pr.city_id, 'attente',
                jsonb_build_array(jsonb_build_object('date', pr.day, 'reason', public._don_reason(pr.partner_id, pr.day))), now())
        on conflict (partner_id, period_start) do update set status = 'attente', missing = excluded.missing, checked_at = now(), request_id = null;
      v_wait := v_wait + 1;
      continue;
    end if;
    insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, period_start, period_end, auto)
      values (pr.partner_id, pr.city_id, null, round(pr.amount, 2), pr.day, pr.day, true) returning id into v_req;
    if pr.kind = 'doc' then
      insert into public.cerfa_request_documents (request_id, document_id) values (v_req, pr.source_id);
    else
      insert into public.cerfa_request_declarations (request_id, declaration_id, value) values (v_req, pr.source_id, round(pr.amount, 2));
    end if;
    v_created := v_created + 1;
  end loop;

  -- b) mensuel / trimestriel / annuel (annuel par défaut) : une demande par période TERMINÉE, tous les dons regroupés
  for pr in
    select p.id as partner_id, p.city_id, public.cerfa_freq_of(p.fiche, p.category) as freq
      from public.partners p
     where p.deleted_at is null and p.active and (p_partner is null or p.id = p_partner)
       and coalesce(p.category, '') !~* 'boulang'
       and public.cerfa_freq_of(p.fiche, p.category) in ('mensuel', 'trimestriel', 'annuel')
  loop
    v_len := case pr.freq when 'mensuel' then 1 when 'trimestriel' then 3 else 12 end;
    for per in
      select x.ps, ((x.ps + make_interval(months => v_len))::date - 1) as pe
        from (
          select distinct (case v_len when 1 then date_trunc('month', s.day::timestamp) when 3 then date_trunc('quarter', s.day::timestamp) else date_trunc('year', s.day::timestamp) end)::date as ps
            from public._don_sources(pr.partner_id) s
        ) x
       where (x.ps + make_interval(months => v_len))::date <= p_today
       order by x.ps
    loop
      -- collectes de la période pas encore validées : la période attend
      select coalesce(jsonb_agg(jsonb_build_object('date', t.dd, 'reason', public._don_reason(pr.partner_id, t.dd)) order by t.dd), '[]'::jsonb) into v_missing
        from (
          select distinct s.day as dd from public._don_sources(pr.partner_id) s
           where s.day between per.ps and per.pe and public._don_blocked(pr.partner_id, s.day)
        ) t;
      if jsonb_array_length(v_missing) > 0 then
        insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
          values (pr.partner_id, per.ps, per.pe, pr.city_id, 'attente', v_missing, now())
          on conflict (partner_id, period_start) do update set status = 'attente', missing = excluded.missing, checked_at = now(), request_id = null;
        v_wait := v_wait + 1;
        continue;
      end if;

      select count(*), coalesce(sum(s.amount), 0) into v_nb, v_total
        from public._don_sources(pr.partner_id) s where s.day between per.ps and per.pe;
      if v_nb = 0 or v_total <= 0 then continue; end if;

      insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, period_start, period_end, auto)
        values (pr.partner_id, pr.city_id, null, round(v_total, 2), per.ps, per.pe, true) returning id into v_req;
      insert into public.cerfa_request_documents (request_id, document_id)
        select v_req, s.source_id from public._don_sources(pr.partner_id) s where s.kind = 'doc' and s.day between per.ps and per.pe;
      insert into public.cerfa_request_declarations (request_id, declaration_id, value)
        select v_req, s.source_id, round(s.amount, 2) from public._don_sources(pr.partner_id) s where s.kind = 'decl' and s.day between per.ps and per.pe;
      insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, request_id, checked_at)
        values (pr.partner_id, per.ps, per.pe, pr.city_id, 'creee', '[]', v_req, now())
        on conflict (partner_id, period_start) do update set status = 'creee', missing = '[]', request_id = v_req, checked_at = now();
      v_created := v_created + 1;
    end loop;
  end loop;

  return jsonb_build_object('created', v_created, 'waiting', v_wait);
end $$;
revoke all on function public.generate_don_requests(date, uuid) from public;
grant execute on function public.generate_don_requests(date, uuid) to service_role;

-- Dès qu'une déclaration avec montant arrive, on essaie tout de suite (sans jamais bloquer l'enregistrement)
create or replace function public.trg_don_after_declaration() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  begin perform public.generate_don_requests(current_date, new.partner_id); exception when others then null; end;
  return null;
end $$;
drop trigger if exists don_after_declaration on public.partner_declarations;
create trigger don_after_declaration after insert on public.partner_declarations
  for each row when (new.value is not null and new.value > 0) execute function public.trg_don_after_declaration();

-- 4) Outils de l'antenne ---------------------------------------------------------------------------------------------------------
create or replace function public._don_collecte_state(p_partner uuid, p_day date) returns text
  language sql stable security definer set search_path = public as $$
  select coalesce((
    select case c.status when 'collecte' then 'validee' when 'todo' then 'a_valider' else 'annulee' end
      from public.collectes c
     where c.partner_id = p_partner and c.scheduled_date = p_day and c.source = 'planning'
       and c.kind in ('partner', 'exceptionnel', 'demande_client')
     order by (c.status = 'collecte') desc limit 1), 'aucune') $$;
revoke all on function public._don_collecte_state(uuid, date) from public;

create or replace function public._cerfa_recompute_total(p_request uuid) returns void
  language sql security definer set search_path = public as $$
  update public.cerfa_requests
     set total_value = (
       select coalesce(sum(a), 0) from (
         select d.don_amount as a from public.cerfa_request_documents rd join public.documents d on d.id = rd.document_id where rd.request_id = p_request and rd.active
         union all
         select rdc.value from public.cerfa_request_declarations rdc where rdc.request_id = p_request and rdc.active
       ) z)
   where id = p_request $$;
revoke all on function public._cerfa_recompute_total(uuid) from public;

-- Ce que contient une demande : docs (justificatifs), declarations (déclarations par lien) et les collectes sans don déclaré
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
           'id', dc.id, 'amount', rdc.value, 'date', c.scheduled_date, 'created_at', dc.created_at, 'note', dc.note,
           'collecte', public._don_collecte_state(dc.partner_id, c.scheduled_date)) order by c.scheduled_date, dc.created_at), '[]'::jsonb)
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
       and not exists (select 1 from public.partner_declarations x join public.collectes c2 on c2.id = x.collecte_id
                        where x.partner_id = c.partner_id and x.value > 0 and c2.scheduled_date = c.scheduled_date);
  end if;

  return jsonb_build_object('docs', v_docs, 'declarations', v_decl, 'collectes_sans_document', v_cols);
end $$;
revoke all on function public.cerfa_request_checks(uuid) from public;
grant execute on function public.cerfa_request_checks(uuid) to authenticated;

-- Correction du montant d'un justificatif (reprend 092, le total tient maintenant compte aussi des déclarations)
create or replace function public.antenne_set_doc_amount(p_request uuid, p_document uuid, p_amount numeric)
returns public.cerfa_requests
language plpgsql security definer set search_path = public as $$
declare v_row public.cerfa_requests%rowtype;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  select * into v_row from public.cerfa_requests where id = p_request for update;
  if not found then raise exception 'Demande introuvable.'; end if;
  if public.my_role() not in ('admin_principal', 'admin_local') or not public.antenne_in_city(v_row.city_id) then
    raise exception 'Accès refusé.';
  end if;
  if v_row.status <> 'soumise' then raise exception 'Cette demande n''est plus modifiable.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Montant invalide.'; end if;
  if not exists (select 1 from public.cerfa_request_documents where request_id = p_request and document_id = p_document and active) then
    raise exception 'Ce document n''est pas dans cette demande.';
  end if;
  perform set_config('linkee.cerfa_edit', 'on', true);
  update public.documents set don_amount = round(p_amount, 2) where id = p_document;
  perform set_config('linkee.cerfa_edit', 'off', true);
  perform public._cerfa_recompute_total(p_request);
  select * into v_row from public.cerfa_requests where id = p_request;
  return v_row;
end $$;
revoke all on function public.antenne_set_doc_amount(uuid, uuid, numeric) from public;
grant execute on function public.antenne_set_doc_amount(uuid, uuid, numeric) to authenticated;

-- Même chose pour le montant d'une déclaration faite depuis le lien
create or replace function public.antenne_set_declaration_amount(p_request uuid, p_declaration uuid, p_amount numeric)
returns public.cerfa_requests
language plpgsql security definer set search_path = public as $$
declare v_row public.cerfa_requests%rowtype;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  select * into v_row from public.cerfa_requests where id = p_request for update;
  if not found then raise exception 'Demande introuvable.'; end if;
  if public.my_role() not in ('admin_principal', 'admin_local') or not public.antenne_in_city(v_row.city_id) then
    raise exception 'Accès refusé.';
  end if;
  if v_row.status <> 'soumise' then raise exception 'Cette demande n''est plus modifiable.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Montant invalide.'; end if;
  if not exists (select 1 from public.cerfa_request_declarations where request_id = p_request and declaration_id = p_declaration and active) then
    raise exception 'Cette déclaration n''est pas dans cette demande.';
  end if;
  update public.cerfa_request_declarations set value = round(p_amount, 2) where request_id = p_request and declaration_id = p_declaration;
  update public.partner_declarations set value = round(p_amount, 2) where id = p_declaration;
  perform public._cerfa_recompute_total(p_request);
  select * into v_row from public.cerfa_requests where id = p_request;
  return v_row;
end $$;
revoke all on function public.antenne_set_declaration_amount(uuid, uuid, numeric) from public;
grant execute on function public.antenne_set_declaration_amount(uuid, uuid, numeric) to authenticated;

-- 5) Dates de collecte d'une demande (nom du PDF) : justificatifs, déclarations, collectes des boulangeries -------------------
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
      select c.scheduled_date
        from public.cerfa_request_declarations rdc
        join public.partner_declarations dc on dc.id = rdc.declaration_id
        join public.collectes c on c.id = dc.collecte_id
       where rdc.request_id = p_id and rdc.active
    ) x;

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

-- 6) Alertes de retard : justificatifs ET déclarations restés sans demande 15 jours après la fin de leur période -----------------
create or replace function public._cerfa_late()
returns table(partner_id uuid, partner_name text, city_id uuid, frequency text, period_start date, period_end date, due_date date, doc_count integer)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.city_id, fr.freq, min(s.day), max(f.pe), max(f.pe) + 15, count(*)::int
    from public._don_sources(null) s
    join public.partners p on p.id = s.partner_id
   cross join lateral (select public.cerfa_freq_of(p.fiche, p.category) as freq) fr
   cross join lateral (
     select case fr.freq
              when 'ponctuel' then s.day
              when 'mensuel' then (date_trunc('month', s.day::timestamp) + interval '1 month')::date - 1
              when 'trimestriel' then (date_trunc('quarter', s.day::timestamp) + interval '3 months')::date - 1
              else (date_trunc('year', s.day::timestamp) + interval '1 year')::date - 1
            end as pe
   ) f
   where f.pe + 15 <= current_date
   group by p.id, p.name, p.city_id, fr.freq
$$;
revoke all on function public._cerfa_late() from public;

select 'ok' as resultat;
