-- Linkee — migration 127 : un reçu du GÉNÉRATEUR peut être rattaché à un partenaire et à des collectes.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 092, 094, 095, 113 et 126.
-- Si tu relances un jour la 126, relance aussi celle-ci juste après.
--
-- Circuit : généré (statut « generee », visible de l'équipe seulement) → validé par la Comptabilité (statut « emise », le partenaire
-- le voit dans « Mes Cerfa ») → envoyé par mail. Dès la génération, les collectes (et leurs justificatifs / déclarations) sont
-- réservées : la création automatique des Cerfa ne peut pas les compter une seconde fois.

do $$
begin
  perform public.can_issue_receipts(); -- migration 126
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'partner_declarations' and column_name = 'don_date') then
    raise exception 'Exécute d''abord les migrations 092 à 095';
  end if;
end $$;

alter table public.cerfa_receipts add column if not exists partner_id uuid references public.partners(id) on delete set null;
alter table public.cerfa_receipts add column if not exists request_id uuid references public.cerfa_requests(id) on delete set null;
create index if not exists cerfa_receipts_partner on public.cerfa_receipts (partner_id);

-- 1) Deux statuts de plus : « generee » (à valider) et « annulee » ------------------------------------------------------
alter table public.cerfa_requests drop constraint if exists cerfa_requests_status_check;
alter table public.cerfa_requests add constraint cerfa_requests_status_check check (status in ('generee', 'soumise', 'validee', 'emise', 'refusee', 'annulee'));

-- un reçu annulé ou refusé libère ce qu'il avait réservé
create or replace function public.trg_cerfa_release_docs() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    update public.cerfa_request_documents set active = (new.status not in ('refusee', 'annulee')) where request_id = new.id;
  end if;
  return new;
end $$;
create or replace function public.trg_cerfa_release_collectes() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    update public.cerfa_request_collectes set active = (new.status not in ('refusee', 'annulee')) where request_id = new.id;
  end if;
  return new;
end $$;
create or replace function public.trg_cerfa_release_declarations() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    update public.cerfa_request_declarations set active = (new.status not in ('refusee', 'annulee')) where request_id = new.id;
  end if;
  return new;
end $$;

-- 2) Le partenaire ne voit pas un reçu tant qu'il n'est pas validé ------------------------------------------------------
drop policy if exists cerfa_requests_read on public.cerfa_requests;
create policy cerfa_requests_read on public.cerfa_requests for select to authenticated
  using (public.antenne_in_city(city_id) or (public.owns_partner(partner_id) and status <> 'generee'));
create or replace function public.can_see_cerfa_request(p_request uuid) returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.cerfa_requests r
    where r.id = p_request and (public.antenne_in_city(r.city_id) or (public.owns_partner(r.partner_id) and r.status <> 'generee'))
  ) $$;

-- 3) Notifications : une demande n'est annoncée « à valider » à l'antenne que si elle est réellement soumise -------------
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
    if new.status <> 'soumise' then return null; end if; -- reçu du générateur : rien à demander à l'antenne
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
    -- refus ou annulation : aucun message automatique au partenaire
  end if;
  return null;
end $$;

-- 4) Ce qui est déjà compté dans un Cerfa --------------------------------------------------------------------------------
create or replace function public._cerfa_collecte_covered(p_collecte uuid) returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.cerfa_request_collectes x where x.collecte_id = p_collecte and x.active)
      or exists (
        select 1 from public.collectes c
          join public.documents d on d.partner_id = c.partner_id
           and ((d.don_amount is not null and d.doc_date = c.scheduled_date) or d.collecte_id = c.id
                or exists (select 1 from public.document_collectes dc where dc.document_id = d.id and dc.collecte_id = c.id))
          join public.cerfa_request_documents x on x.document_id = d.id and x.active
         where c.id = p_collecte)
      or exists (
        select 1 from public.collectes c
          join public.partner_declarations dc on dc.partner_id = c.partner_id
          left join public.collectes c2 on c2.id = dc.collecte_id
          join public.cerfa_request_declarations x on x.declaration_id = dc.id and x.active
         where c.id = p_collecte and coalesce(c2.scheduled_date, dc.don_date) = c.scheduled_date)
  $$;
revoke all on function public._cerfa_collecte_covered(uuid) from public, anon, authenticated;

create or replace function public.cerfa_covered_collectes(p_partner uuid) returns setof uuid
  language sql stable security definer set search_path = public as $$
  select c.id from public.collectes c
   where public.can_issue_receipts() and c.partner_id = p_partner and c.status = 'collecte' and public._cerfa_collecte_covered(c.id)
  $$;
revoke all on function public.cerfa_covered_collectes(uuid) from public, anon;
grant execute on function public.cerfa_covered_collectes(uuid) to authenticated;

-- La création automatique ignore les jours déjà couverts par un reçu du générateur (même si le justificatif arrive après)
create or replace function public._don_sources(p_partner uuid default null)
returns table(kind text, source_id uuid, partner_id uuid, city_id uuid, day date, amount numeric, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select 'doc'::text, d.id, d.partner_id, p.city_id, d.doc_date, d.don_amount, d.created_at
    from public.documents d join public.partners p on p.id = d.partner_id
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and d.don_amount is not null and (p_partner is null or d.partner_id = p_partner)
     and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
     and not exists (select 1 from public.cerfa_request_collectes x join public.collectes k on k.id = x.collecte_id
                      where x.active and k.partner_id = d.partner_id and k.scheduled_date = d.doc_date)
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
     and not exists (select 1 from public.cerfa_request_collectes x join public.collectes k on k.id = x.collecte_id
                      where x.active and k.partner_id = dc.partner_id and k.scheduled_date = coalesce(c.scheduled_date, dc.don_date))
$$;
revoke all on function public._don_sources(uuid) from public;

-- 5) Génération : le reçu, et pour un partenaire sa fiche Cerfa « à valider » avec les collectes réservées ----------------
create or replace function public.create_cerfa_receipt(p jsonb) returns public.cerfa_receipts
  language plpgsql security definer set search_path = public as $$
declare
  r public.cerfa_receipts;
  v_today date := (now() at time zone 'Europe/Paris')::date;
  v_month text := to_char((now() at time zone 'Europe/Paris')::date, 'YYYYMM');
  v_n int;
  v_name text := trim(coalesce(p->>'donorName', ''));
  v_siren text := regexp_replace(coalesce(p->>'siren', ''), '\s', '', 'g');
  v_amount numeric := round((p->>'amount')::numeric, 2);
  v_from date := nullif(p->>'dateFrom', '')::date;
  v_to date := nullif(p->>'dateTo', '')::date;
  v_partner uuid := nullif(p->>'partnerId', '')::uuid;
  v_city uuid;
  v_request uuid;
  v_ids uuid[] := '{}';
  v_days date[];
  v_bad date;
begin
  if not public.can_issue_receipts() then raise exception 'Accès refusé'; end if;
  if v_name = '' then raise exception 'Nom de l''entreprise manquant'; end if;
  if v_siren !~ '^\d{9}$' then raise exception 'Le SIREN doit contenir 9 chiffres'; end if;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999 then raise exception 'Montant invalide'; end if;
  if v_from is null then raise exception 'Date du don manquante'; end if;
  if v_to is not null and v_to < v_from then raise exception 'La date de fin est avant la date de début'; end if;

  if v_partner is not null then
    select city_id into v_city from public.partners where id = v_partner and deleted_at is null;
    if v_city is null then raise exception 'Partenaire introuvable'; end if;
    select coalesce(array_agg(distinct x::uuid), '{}') into v_ids from jsonb_array_elements_text(coalesce(p->'collecteIds', '[]'::jsonb)) x;
    perform 1 from public.collectes where id = any(v_ids) for update; -- deux générations en même temps : la seconde attend
    if (select count(*) from public.collectes where id = any(v_ids) and partner_id = v_partner and status = 'collecte') <> cardinality(v_ids) then
      raise exception 'Une des collectes choisies n''est pas (ou plus) une collecte réalisée de ce partenaire';
    end if;
    select min(c.scheduled_date) into v_bad from public.collectes c where c.id = any(v_ids) and public._cerfa_collecte_covered(c.id);
    if v_bad is not null then raise exception 'La collecte du % est déjà comptée dans un autre Cerfa', to_char(v_bad, 'DD/MM/YYYY'); end if;
    select coalesce(array_agg(distinct scheduled_date), '{}') into v_days from public.collectes where id = any(v_ids);
  end if;

  insert into public.cerfa_receipt_counters as c (month, last_no) values (v_month, case when v_month = '202612' then 100 else 1 end)
    on conflict (month) do update set last_no = c.last_no + 1
    returning c.last_no into v_n;
  if v_n > 999 then raise exception 'Plus de 999 reçus ce mois-ci : la numérotation doit être revue'; end if;

  if v_partner is not null then
    insert into public.cerfa_requests (partner_id, city_id, requested_by, total_value, status, period_start, period_end, auto)
      values (v_partner, v_city, auth.uid(), v_amount, 'generee', v_from, coalesce(v_to, v_from), false)
      returning id into v_request;
    insert into public.cerfa_request_collectes (request_id, collecte_id, value)
      select v_request, i, coalesce((p->'values'->>(i::text))::numeric, 0) from unnest(v_ids) i;
    insert into public.cerfa_request_documents (request_id, document_id)
      select v_request, d.id from public.documents d
       where d.partner_id = v_partner and d.don_amount is not null and d.doc_date = any(v_days)
         and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id and x.active);
    insert into public.cerfa_request_declarations (request_id, declaration_id, value)
      select v_request, dc.id, dc.value from public.partner_declarations dc
        left join public.collectes c on c.id = dc.collecte_id
       where dc.partner_id = v_partner and dc.value > 0 and coalesce(c.scheduled_date, dc.don_date) = any(v_days)
         and not exists (select 1 from public.cerfa_request_declarations x where x.declaration_id = dc.id and x.active);
  end if;

  insert into public.cerfa_receipts (number, issued_on, donor_name, legal_form, siren, addr_number, addr_street, postal_code, city,
                                     amount, kg, description, date_from, date_to, created_by, partner_id, request_id)
  values (v_month || lpad(v_n::text, 3, '0'), v_today, v_name, trim(coalesce(p->>'legalForm', '')), v_siren,
          trim(coalesce(p->>'addrNumber', '')), trim(coalesce(p->>'addrStreet', '')), trim(coalesce(p->>'postalCode', '')), trim(coalesce(p->>'city', '')),
          v_amount, nullif(p->>'kg', '')::numeric, coalesce(p->>'description', ''), v_from, v_to, auth.uid(), v_partner, v_request)
  returning * into r;
  return r;
end $$;
revoke all on function public.create_cerfa_receipt(jsonb) from public, anon;
grant execute on function public.create_cerfa_receipt(jsonb) to authenticated;

-- 6) Validation : le partenaire le retrouve dans « Mes Cerfa » ; il peut alors partir par mail ----------------------------
create or replace function public.validate_cerfa_receipt(p_id uuid, p_path text, p_name text) returns void
  language plpgsql security definer set search_path = public as $$
declare r public.cerfa_receipts; q public.cerfa_requests;
begin
  if not public.can_issue_receipts() then raise exception 'Accès refusé'; end if;
  select * into r from public.cerfa_receipts where id = p_id for update;
  if not found or r.status <> 'emis' then raise exception 'Reçu introuvable ou annulé'; end if;
  select * into q from public.cerfa_requests where id = r.request_id for update;
  if not found or q.status <> 'generee' then raise exception 'Ce reçu n''est pas en attente de validation'; end if;
  if p_path is null or left(p_path, length(q.partner_id::text) + 1) <> q.partner_id::text || '/' then raise exception 'Fichier invalide'; end if;
  update public.cerfa_requests
     set status = 'emise', cerfa_path = p_path, cerfa_name = p_name, reviewed_by = auth.uid(), reviewed_at = now(), issued_by = auth.uid(), issued_at = now()
   where id = q.id;
end $$;
revoke all on function public.validate_cerfa_receipt(uuid, text, text) from public, anon;
grant execute on function public.validate_cerfa_receipt(uuid, text, text) to authenticated;

-- 7) Annulation : avant validation, tout est libéré ; après, le partenaire voit « Annulée » -------------------------------
create or replace function public.cancel_cerfa_receipt(p_id uuid, p_reason text) returns void
  language plpgsql security definer set search_path = public as $$
declare r public.cerfa_receipts;
begin
  if not public.can_issue_receipts() then raise exception 'Accès refusé'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'Indique le motif de l''annulation'; end if;
  update public.cerfa_receipts set status = 'annule', cancel_reason = left(trim(p_reason), 300), cancelled_at = now(), cancelled_by = auth.uid()
   where id = p_id and status = 'emis' returning * into r;
  if not found then raise exception 'Reçu introuvable ou déjà annulé'; end if;
  if r.request_id is not null then
    -- jamais montré au partenaire : on retire la fiche d'attente, ses collectes redeviennent disponibles
    delete from public.cerfa_requests where id = r.request_id and status = 'generee';
    if not found then update public.cerfa_requests set status = 'annulee' where id = r.request_id; end if;
  end if;
end $$;
revoke all on function public.cancel_cerfa_receipt(uuid, text) from public, anon;
grant execute on function public.cancel_cerfa_receipt(uuid, text) to authenticated;

notify pgrst, 'reload schema';

select 'ok' as resultat;
