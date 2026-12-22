-- Linkee — migration 126 : GÉNÉRATEUR DE CERFA (Comptabilité). Reçus numérotés automatiquement et gardés dans un tableau.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 043 et 044.
--
-- Numéro : AAAAMM + 3 chiffres, selon le mois d'émission. Décembre 2026 commence à 202612100 ; chaque autre mois repart à 001.
-- Un numéro n'est jamais réutilisé : un reçu faux s'annule (il reste dans le tableau), il ne se supprime pas.

do $$ begin perform public.real_role(); end $$;

-- Comptabilité ou Superadmin, avec un compte actif
create or replace function public.can_issue_receipts() returns boolean
  language sql stable security definer set search_path = public as
  $$ select exists (select 1 from public.profiles where id = auth.uid() and active and role in ('comptabilite', 'admin_principal')) $$;

create table if not exists public.cerfa_receipts (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  issued_on date not null,
  donor_name text not null,
  legal_form text not null default '',
  siren text not null,
  addr_number text not null default '',
  addr_street text not null default '',
  postal_code text not null default '',
  city text not null default '',
  amount numeric(12,2) not null check (amount > 0),
  kg numeric(12,2),
  description text not null default '',
  date_from date not null,
  date_to date,
  status text not null default 'emis' check (status in ('emis', 'annule')),
  cancel_reason text,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists cerfa_receipts_issued on public.cerfa_receipts (issued_on desc, number desc);
alter table public.cerfa_receipts enable row level security;
drop policy if exists cerfa_receipts_read on public.cerfa_receipts;
create policy cerfa_receipts_read on public.cerfa_receipts for select to authenticated
  using (public.can_issue_receipts());
-- aucune écriture directe : tout passe par les deux fonctions ci-dessous

create table if not exists public.cerfa_receipt_counters (
  month text primary key, -- AAAAMM
  last_no int not null
);
alter table public.cerfa_receipt_counters enable row level security;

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
begin
  if not public.can_issue_receipts() then raise exception 'Accès refusé'; end if;
  if v_name = '' then raise exception 'Nom de l''entreprise manquant'; end if;
  if v_siren !~ '^\d{9}$' then raise exception 'Le SIREN doit contenir 9 chiffres'; end if;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999 then raise exception 'Montant invalide'; end if;
  if v_from is null then raise exception 'Date du don manquante'; end if;
  if v_to is not null and v_to < v_from then raise exception 'La date de fin est avant la date de début'; end if;

  insert into public.cerfa_receipt_counters as c (month, last_no) values (v_month, case when v_month = '202612' then 100 else 1 end)
    on conflict (month) do update set last_no = c.last_no + 1
    returning c.last_no into v_n;
  if v_n > 999 then raise exception 'Plus de 999 reçus ce mois-ci : la numérotation doit être revue'; end if;

  insert into public.cerfa_receipts (number, issued_on, donor_name, legal_form, siren, addr_number, addr_street, postal_code, city,
                                     amount, kg, description, date_from, date_to, created_by)
  values (v_month || lpad(v_n::text, 3, '0'), v_today, v_name, trim(coalesce(p->>'legalForm', '')), v_siren,
          trim(coalesce(p->>'addrNumber', '')), trim(coalesce(p->>'addrStreet', '')), trim(coalesce(p->>'postalCode', '')), trim(coalesce(p->>'city', '')),
          v_amount, nullif(p->>'kg', '')::numeric, coalesce(p->>'description', ''), v_from, v_to, auth.uid())
  returning * into r;
  return r;
end $$;
revoke all on function public.create_cerfa_receipt(jsonb) from public, anon;
grant execute on function public.create_cerfa_receipt(jsonb) to authenticated;

create or replace function public.cancel_cerfa_receipt(p_id uuid, p_reason text) returns void
  language plpgsql security definer set search_path = public as $$
begin
  if not public.can_issue_receipts() then raise exception 'Accès refusé'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'Indique le motif de l''annulation'; end if;
  update public.cerfa_receipts set status = 'annule', cancel_reason = left(trim(p_reason), 300), cancelled_at = now(), cancelled_by = auth.uid()
   where id = p_id and status = 'emis';
  if not found then raise exception 'Reçu introuvable ou déjà annulé'; end if;
end $$;
revoke all on function public.cancel_cerfa_receipt(uuid, text) from public, anon;
grant execute on function public.cancel_cerfa_receipt(uuid, text) to authenticated;

notify pgrst, 'reload schema';

select 'ok' as resultat,
  (select count(*) from public.cerfa_receipts) as recus_existants,
  exists (select 1 from storage.buckets where id = 'cerfa') as coffre_cerfa_present;
