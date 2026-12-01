-- Linkee — migration 092 : Cerfa à partir des justificatifs de don (montant saisi par le partenaire, demande créée toute seule)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 044, 075, 087 et 091.
--
-- Circuit (partenaires qui ne sont PAS des boulangeries) :
--   1) Le partenaire dépose un « justificatif de don » (BL, facture…) en indiquant OBLIGATOIREMENT sa date de collecte et son montant.
--      Colonnes documents.doc_date (date de collecte) et documents.don_amount (montant ; non vide = justificatif de don).
--   2) Fréquence « ponctuel » : une demande de Cerfa est créée pour CHAQUE justificatif, dès que l'appli constate qu'une collecte de
--      ce partenaire ce jour-là a bien été VALIDÉE par le logisticien (sans collecte validée ce jour-là, le justificatif attend et
--      l'antenne est prévenue).
--      Fréquence mensuelle / trimestrielle / annuelle (annuelle par défaut quand rien n'est défini) : une seule demande par période
--      terminée, avec le total, le nombre et le nom des documents, créée quand toutes les collectes de la période sont validées.
--   3) Le Responsable d'antenne valide (ou refuse) ; la Comptabilité émet le Cerfa ; il part par mail (comme avant).
--   Un refus libère les documents mais ils ne repartent PAS tout seuls : l'antenne règle le sujet avec le partenaire
--   (aucune notification automatique au partenaire).
--
-- Boulangeries : toujours annuelles, au barème (Valorisation RSE), comme la migration 087. Les périodes avant 2026 ne génèrent rien.
--
-- Rien n'est créé dans le Planning : aucune collecte n'est ajoutée par ce circuit.

-- 1) Colonnes ---------------------------------------------------------------------------------------------------------
alter table public.documents add column if not exists don_amount numeric(12,2);
alter table public.documents drop constraint if exists documents_don_check;
alter table public.documents add constraint documents_don_check check (
  don_amount is null or (don_amount > 0 and doc_date is not null and partner_id is not null and category is null)
);
create index if not exists documents_don on public.documents (partner_id, doc_date) where don_amount is not null;

-- Un justificatif pris dans une demande active : son montant et sa date ne bougent plus (sauf correction par l'antenne ci-dessous).
create or replace function public.trg_guard_document_don() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('linkee.cerfa_edit', true), '') = 'on' then return new; end if;
  if (new.don_amount is distinct from old.don_amount or new.doc_date is distinct from old.doc_date)
     and exists (select 1 from public.cerfa_request_documents where document_id = old.id and active) then
    raise exception 'Ce document est dans une demande de Cerfa : son montant et sa date ne peuvent plus être modifiés (demandez à votre antenne).';
  end if;
  return new;
end $$;
drop trigger if exists guard_document_don on public.documents;
create trigger guard_document_don before update on public.documents
  for each row execute function public.trg_guard_document_don();

-- 2) Fréquence d'un partenaire : boulangerie = annuelle ; sinon celle de la fiche ; à défaut ANNUELLE --------------------
create or replace function public.cerfa_freq_of(p_fiche jsonb, p_category text) returns text
  language sql immutable set search_path = public as $$
  select case
    when coalesce(p_category, '') ~* 'boulang' then 'annuel'
    when p_fiche->>'cerfaFrequency' in ('mensuel', 'trimestriel', 'annuel', 'ponctuel') then p_fiche->>'cerfaFrequency'
    else 'annuel'
  end $$;

-- Les boulangeries existantes : fréquence annuelle inscrite sur leur fiche
update public.partners set fiche = coalesce(fiche, '{}'::jsonb) || '{"cerfaFrequency":"annuel"}'::jsonb
 where deleted_at is null and coalesce(category, '') ~* 'boulang' and coalesce(fiche->>'cerfaFrequency', '') <> 'annuel';

-- Aucune collecte de ce partenaire n'a été validée par le logisticien ce jour-là : le justificatif attend.
create or replace function public._don_blocked(p_partner uuid, p_day date) returns boolean
  language sql stable security definer set search_path = public as $$
  select not exists (
    select 1 from public.collectes c
     where c.partner_id = p_partner and c.scheduled_date = p_day and c.source = 'planning'
       and c.kind in ('partner', 'exceptionnel', 'demande_client') and c.status = 'collecte'
  ) $$;
revoke all on function public._don_blocked(uuid, date) from public;

-- Pourquoi il attend : « collecte_non_validee » (une collecte est prévue mais pas encore validée) ou « aucune_collecte » (rien ce jour-là : date à vérifier).
create or replace function public._don_reason(p_partner uuid, p_day date) returns text
  language sql stable security definer set search_path = public as $$
  select case when exists (
    select 1 from public.collectes c
     where c.partner_id = p_partner and c.scheduled_date = p_day and c.source = 'planning'
       and c.kind in ('partner', 'exceptionnel', 'demande_client') and c.status = 'todo'
  ) then 'collecte_non_validee' else 'aucune_collecte' end $$;
revoke all on function public._don_reason(uuid, date) from public;

-- 3) Notifications : demandes automatiques ; plus de message au partenaire quand l'antenne refuse -------------------------
create or replace function public.trg_notify_cerfa() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_partner text; v_amount text; u uuid; v_n int := 0; v_title text; v_period text;
begin
  select name into v_partner from public.partners where id = new.partner_id;
  v_amount := replace(trim(to_char(new.total_value, 'FM999999990.00')), '.', ',') || ' €';
  v_period := case
    when new.auto and new.period_start is not null and new.period_start = new.period_end then ' · collecte du ' || to_char(new.period_start, 'DD/MM/YYYY')
    when new.auto and new.period_start is not null then ' · du ' || to_char(new.period_start, 'DD/MM/YYYY') || ' au ' || to_char(new.period_end, 'DD/MM/YYYY')
    else '' end;
  v_title := case when new.auto then 'Cerfa automatique à valider' else 'Nouvelle demande de Cerfa à valider' end;

  if tg_op = 'INSERT' then
    for u in select id from public.profiles where active and role = 'admin_local' and city_id = new.city_id loop
      perform public.notify(u, new.city_id, 'cerfa', v_title,
        coalesce(v_partner, 'Un partenaire') || ' — ' || v_amount || v_period, '/comptabilite', 'cerfa:' || new.id || ':soumise');
      v_n := v_n + 1;
    end loop;
    if v_n = 0 then -- aucune antenne dans cette ville : la Comptabilité voit la demande plutôt que de la laisser dormir
      for u in select id from public.profiles where active and role = 'comptabilite' loop
        perform public.notify(u, new.city_id, 'cerfa', v_title || ' (aucune antenne pour la valider)',
          coalesce(v_partner, 'Un partenaire') || ' — ' || v_amount || v_period, '/comptabilite', 'cerfa:' || new.id || ':soumise');
      end loop;
    end if;
    return null;
  end if;

  if new.status is distinct from old.status then
    if new.status = 'validee' then
      for u in select id from public.profiles where active and role = 'comptabilite' loop
        perform public.notify(u, new.city_id, 'cerfa', 'Cerfa à émettre',
          coalesce(v_partner, 'Un partenaire') || ' — ' || v_amount || ' (demande validée)' || v_period, '/comptabilite', 'cerfa:' || new.id || ':validee');
      end loop;
    elsif new.status = 'emise' then
      for u in select profile_id from public.partner_users where partner_id = new.partner_id loop
        perform public.notify(u, new.city_id, 'cerfa', 'Votre Cerfa est disponible',
          'Téléchargez-le dans « Mes documents », bloc « Mes Cerfa ».', '/espace-partenaire', 'cerfa:' || new.id || ':emise');
      end loop;
    end if;
    -- refus : aucun message automatique au partenaire, l'antenne gère avec lui
  end if;
  return null;
end $$;

-- 4) Création des demandes à partir des justificatifs ---------------------------------------------------------------------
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

  -- a) fréquence « ponctuel » : une demande par justificatif, dès que sa collecte est validée
  for pr in
    select d.id as doc_id, d.partner_id, p.city_id, d.don_amount, d.doc_date
      from public.documents d join public.partners p on p.id = d.partner_id
     where p.deleted_at is null and p.active and d.don_amount is not null
       and (p_partner is null or d.partner_id = p_partner)
       and public.cerfa_freq_of(p.fiche, p.category) = 'ponctuel'
       and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
     order by d.doc_date, d.created_at
  loop
    if public._don_blocked(pr.partner_id, pr.doc_date) then
      insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
        values (pr.partner_id, pr.doc_date, pr.doc_date, pr.city_id, 'attente',
                jsonb_build_array(jsonb_build_object('date', pr.doc_date, 'reason', public._don_reason(pr.partner_id, pr.doc_date))), now())
        on conflict (partner_id, period_start) do update set status = 'attente', missing = excluded.missing, checked_at = now(), request_id = null;
      v_wait := v_wait + 1;
      continue;
    end if;
    insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, period_start, period_end, auto)
      values (pr.partner_id, pr.city_id, null, round(pr.don_amount, 2), pr.doc_date, pr.doc_date, true) returning id into v_req;
    insert into public.cerfa_request_documents (request_id, document_id) values (v_req, pr.doc_id);
    v_created := v_created + 1;
  end loop;

  -- b) mensuel / trimestriel / annuel (annuel par défaut) : une demande par période TERMINÉE, tous les justificatifs regroupés
  for pr in
    select p.id as partner_id, p.city_id, public.cerfa_freq_of(p.fiche, p.category) as freq
      from public.partners p
     where p.deleted_at is null and p.active and (p_partner is null or p.id = p_partner)
       and coalesce(p.category, '') !~* 'boulang'
       and public.cerfa_freq_of(p.fiche, p.category) in ('mensuel', 'trimestriel', 'annuel')
  loop
    v_len := case pr.freq when 'mensuel' then 1 when 'trimestriel' then 3 else 12 end;
    for per in
      select s.ps, ((s.ps + make_interval(months => v_len))::date - 1) as pe
        from (
          select distinct (case v_len when 1 then date_trunc('month', d.doc_date::timestamp) when 3 then date_trunc('quarter', d.doc_date::timestamp) else date_trunc('year', d.doc_date::timestamp) end)::date as ps
            from public.documents d
           where d.partner_id = pr.partner_id and d.don_amount is not null
             and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
        ) s
       where (s.ps + make_interval(months => v_len))::date <= p_today
       order by s.ps
    loop
      -- collectes de la période pas encore validées : la période attend
      select coalesce(jsonb_agg(jsonb_build_object('date', t.dd, 'reason', public._don_reason(pr.partner_id, t.dd)) order by t.dd), '[]'::jsonb) into v_missing
        from (
          select distinct d.doc_date as dd from public.documents d
           where d.partner_id = pr.partner_id and d.don_amount is not null and d.doc_date between per.ps and per.pe
             and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
             and public._don_blocked(pr.partner_id, d.doc_date)
        ) t;
      if jsonb_array_length(v_missing) > 0 then
        insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
          values (pr.partner_id, per.ps, per.pe, pr.city_id, 'attente', v_missing, now())
          on conflict (partner_id, period_start) do update set status = 'attente', missing = excluded.missing, checked_at = now(), request_id = null;
        v_wait := v_wait + 1;
        continue;
      end if;

      select count(*), coalesce(sum(d.don_amount), 0) into v_nb, v_total
        from public.documents d
       where d.partner_id = pr.partner_id and d.don_amount is not null and d.doc_date between per.ps and per.pe
         and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id);
      if v_nb = 0 or v_total <= 0 then continue; end if;

      insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, period_start, period_end, auto)
        values (pr.partner_id, pr.city_id, null, round(v_total, 2), per.ps, per.pe, true) returning id into v_req;
      insert into public.cerfa_request_documents (request_id, document_id)
        select v_req, d.id from public.documents d
         where d.partner_id = pr.partner_id and d.don_amount is not null and d.doc_date between per.ps and per.pe
           and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id and x.request_id <> v_req);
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

-- Dès qu'un justificatif est déposé, ou qu'une collecte est validée, on essaie tout de suite (sans jamais bloquer l'action en cours).
create or replace function public.trg_don_after_document() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  begin perform public.generate_don_requests(current_date, new.partner_id); exception when others then null; end;
  return null;
end $$;
drop trigger if exists don_after_document on public.documents;
create trigger don_after_document after insert on public.documents
  for each row when (new.don_amount is not null) execute function public.trg_don_after_document();

create or replace function public.trg_don_after_collecte() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.partner_id is not null then
    begin perform public.generate_don_requests(current_date, new.partner_id); exception when others then null; end;
  end if;
  return null;
end $$;
drop trigger if exists don_after_collecte on public.collectes;
create trigger don_after_collecte after update of status on public.collectes
  for each row when (new.status = 'collecte' and old.status is distinct from new.status) execute function public.trg_don_after_collecte();

-- 5) Génération du matin : boulangeries (barème, annuelle) + justificatifs (migration 087 adaptée) ---------------------------
create or replace function public.generate_auto_cerfa(p_today date default current_date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  pr record; v_missing jsonb; v_total numeric; v_nb int; v_req uuid;
  v_created int := 0; v_wait int := 0; v_empty int := 0; c record; u uuid; v_don jsonb;
  v_since constant date := date '2026-01-01'; -- aucune période avant 2026 ne génère de demande automatique
begin
  -- une demande de boulangerie refusée par l'antenne : sa période est recalculée
  update public.cerfa_periods p set status = 'attente'
   where p.status = 'creee' and exists (select 1 from public.cerfa_requests r where r.id = p.request_id and r.status = 'refusee')
     and exists (select 1 from public.partners pa where pa.id = p.partner_id and coalesce(pa.category, '') ~* 'boulang');

  for pr in
    with cur as (
      select p.id, p.city_id, date_trunc('year', p_today::timestamp)::date as s
        from public.partners p
       where p.deleted_at is null and p.active and coalesce(p.category, '') ~* 'boulang'
    )
    select cur.id as partner_id, cur.city_id, (cur.s - interval '12 months')::date as ps, (cur.s - 1) as pe from cur
     where (cur.s - interval '12 months')::date >= v_since
    union
    select pe.partner_id, pe.city_id, pe.period_start, pe.period_end from public.cerfa_periods pe
      join public.partners pa on pa.id = pe.partner_id and pa.deleted_at is null and coalesce(pa.category, '') ~* 'boulang'
     where pe.status = 'attente' and pe.period_start >= v_since
  loop
    if exists (select 1 from public.cerfa_periods x where x.partner_id = pr.partner_id and x.period_start = pr.ps and x.status in ('creee', 'vide')) then
      continue;
    end if;

    -- ce qui empêche d'émettre : collecte pas renseignée, sans ligne de poids, ou ligne sans valeur
    select coalesce(jsonb_agg(jsonb_build_object('collecte_id', t.id, 'date', t.scheduled_date, 'reason', t.reason) order by t.scheduled_date), '[]'::jsonb)
      into v_missing
      from (
        select c2.id, c2.scheduled_date,
               case when c2.status = 'todo' then 'non_saisie'
                    when not exists (select 1 from public.collecte_items i where i.collecte_id = c2.id) then 'sans_ligne'
                    else 'valeur_manquante' end as reason
          from public.collectes c2
         where c2.partner_id = pr.partner_id and c2.source = 'planning'
           and c2.kind in ('partner', 'exceptionnel', 'demande_client')
           and c2.scheduled_date between pr.ps and pr.pe and c2.status <> 'annule'
           and not exists (select 1 from public.cerfa_request_collectes x where x.collecte_id = c2.id and x.active)
           and (c2.status = 'todo'
                or not exists (select 1 from public.collecte_items i where i.collecte_id = c2.id)
                or exists (select 1 from public.collecte_items i where i.collecte_id = c2.id and i.value_snapshot is null))
      ) t;

    if jsonb_array_length(v_missing) > 0 then
      insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
        values (pr.partner_id, pr.ps, pr.pe, pr.city_id, 'attente', v_missing, now())
        on conflict (partner_id, period_start) do update set status = 'attente', missing = excluded.missing, checked_at = now(), request_id = null;
      v_wait := v_wait + 1;
      continue;
    end if;

    select count(distinct c3.id), coalesce(sum(i.value_snapshot), 0) into v_nb, v_total
      from public.collectes c3 join public.collecte_items i on i.collecte_id = c3.id
     where c3.partner_id = pr.partner_id and c3.source = 'planning' and c3.status = 'collecte'
       and c3.kind in ('partner', 'exceptionnel', 'demande_client')
       and c3.scheduled_date between pr.ps and pr.pe
       and not exists (select 1 from public.cerfa_request_collectes x where x.collecte_id = c3.id and x.active);

    if v_nb = 0 or v_total <= 0 then
      insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, checked_at)
        values (pr.partner_id, pr.ps, pr.pe, pr.city_id, 'vide', '[]', now())
        on conflict (partner_id, period_start) do update set status = 'vide', missing = '[]', checked_at = now(), request_id = null;
      v_empty := v_empty + 1;
      continue;
    end if;

    insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, period_start, period_end, auto)
      values (pr.partner_id, pr.city_id, null, round(v_total, 2), pr.ps, pr.pe, true) returning id into v_req;
    insert into public.cerfa_request_collectes (request_id, collecte_id, value)
      select v_req, c4.id, round(sum(i.value_snapshot), 2)
        from public.collectes c4 join public.collecte_items i on i.collecte_id = c4.id
       where c4.partner_id = pr.partner_id and c4.source = 'planning' and c4.status = 'collecte'
         and c4.kind in ('partner', 'exceptionnel', 'demande_client')
         and c4.scheduled_date between pr.ps and pr.pe
         and not exists (select 1 from public.cerfa_request_collectes x where x.collecte_id = c4.id and x.active)
       group by c4.id;
    insert into public.cerfa_periods (partner_id, period_start, period_end, city_id, status, missing, request_id, checked_at)
      values (pr.partner_id, pr.ps, pr.pe, pr.city_id, 'creee', '[]', v_req, now())
      on conflict (partner_id, period_start) do update set status = 'creee', missing = '[]', request_id = v_req, checked_at = now();
    v_created := v_created + 1;
  end loop;

  -- tous les autres partenaires : justificatifs de don
  v_don := public.generate_don_requests(p_today, null);
  v_created := v_created + coalesce((v_don->>'created')::int, 0);
  v_wait := v_wait + coalesce((v_don->>'waiting')::int, 0);

  -- rappel à l'antenne : UNE notification par ville et par semaine pour les demandes qui attendent
  for c in select city_id, count(*) as n from public.cerfa_periods where status = 'attente' group by city_id loop
    for u in select * from public.admin_recipients(c.city_id) loop
      perform public.notify(u, c.city_id, 'cerfa', 'Cerfa en attente : des collectes à compléter',
        c.n || ' demande(s) de Cerfa attendent une collecte à valider (ou une date de justificatif à vérifier) ou des valeurs à compléter avant d''être créées. Voir l''onglet Cerfa.',
        '/comptabilite', 'cerfa-wait:' || c.city_id || ':' || to_char(p_today, 'IYYY-IW'));
    end loop;
  end loop;

  return jsonb_build_object('created', v_created, 'waiting', v_wait, 'empty', v_empty);
end $$;
revoke all on function public.generate_auto_cerfa(date) from public;
grant execute on function public.generate_auto_cerfa(date) to service_role;

-- 6) Dates de collecte d'une demande (nom du PDF émis) : la date saisie sur le justificatif d'abord -------------------------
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
        from public.cerfa_request_documents rd
        join public.documents doc on doc.id = rd.document_id
       where rd.request_id = p_id and rd.active and doc.doc_date is not null
      union
      select c.scheduled_date
        from public.cerfa_request_documents rd
        join public.documents doc on doc.id = rd.document_id
        join public.collectes c on c.id = doc.collecte_id
       where rd.request_id = p_id and rd.active and doc.doc_date is null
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

-- 7) Écran de l'antenne : ce que contient une demande, et ce qui manque ------------------------------------------------------
-- docs : les justificatifs (nom, montant, date, état de la collecte de ce jour-là : validee / a_valider / annulee / aucune)
-- collectes_sans_document : collectes de la période, non annulées, sans justificatif ce jour-là (avertissement, ne bloque rien)
create or replace function public.cerfa_request_checks(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  r public.cerfa_requests%rowtype; v_docs jsonb; v_cols jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  if not public.can_see_cerfa_request(p_id) then raise exception 'Accès refusé.'; end if;
  select * into r from public.cerfa_requests where id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'name', d.name, 'amount', d.don_amount, 'date', d.doc_date,
           'collecte', coalesce((
             select case c.status when 'collecte' then 'validee' when 'todo' then 'a_valider' else 'annulee' end
               from public.collectes c
              where c.partner_id = d.partner_id and c.scheduled_date = d.doc_date and c.source = 'planning'
                and c.kind in ('partner', 'exceptionnel', 'demande_client')
              order by (c.status = 'collecte') desc limit 1), 'aucune')
         ) order by d.doc_date, d.name), '[]'::jsonb)
    into v_docs
    from public.cerfa_request_documents rd join public.documents d on d.id = rd.document_id
   where rd.request_id = p_id and rd.active;

  if jsonb_array_length(v_docs) > 0 and r.period_start is not null then
    select coalesce(jsonb_agg(jsonb_build_object('date', c.scheduled_date, 'status', c.status) order by c.scheduled_date), '[]'::jsonb)
      into v_cols
      from public.collectes c
     where c.partner_id = r.partner_id and c.source = 'planning' and c.kind in ('partner', 'exceptionnel', 'demande_client')
       and c.status <> 'annule' and c.scheduled_date between r.period_start and r.period_end
       and not exists (select 1 from public.documents d where d.partner_id = c.partner_id and d.don_amount is not null and d.doc_date = c.scheduled_date);
  end if;

  return jsonb_build_object('docs', v_docs, 'collectes_sans_document', v_cols);
end $$;
revoke all on function public.cerfa_request_checks(uuid) from public;
grant execute on function public.cerfa_request_checks(uuid) to authenticated;

-- L'antenne corrige le montant d'un justificatif tant que la demande est « soumise » ; le total de la demande suit.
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
  update public.cerfa_requests
     set total_value = (select coalesce(sum(d.don_amount), 0) from public.cerfa_request_documents rd join public.documents d on d.id = rd.document_id where rd.request_id = p_request and rd.active)
   where id = p_request returning * into v_row;
  return v_row;
end $$;
revoke all on function public.antenne_set_doc_amount(uuid, uuid, numeric) from public;
grant execute on function public.antenne_set_doc_amount(uuid, uuid, numeric) to authenticated;

select 'ok' as resultat;
