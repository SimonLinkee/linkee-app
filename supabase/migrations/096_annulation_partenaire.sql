-- Linkee — migration 096 : le partenaire peut annuler lui-même une collecte, jusqu'à 1 heure avant, en indiquant un MOTIF
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque).
--
-- Règles :
--   • seule une collecte « à faire » du Planning (collecte régulière, exceptionnelle ou demande client) du partenaire peut être annulée ;
--   • jusqu'à 1 heure avant l'heure prévue (heure de Paris) ; sans heure prévue, jusqu'à minuit la veille ;
--   • le motif est OBLIGATOIRE (3 caractères minimum) : la collecte passe à « annulée » avec le motif « Annulée par le partenaire : … » ;
--     l'antenne est prévenue (cloche, comme pour une annulation sur le terrain) et les logisticiens de la ville aussi ;
--   • passé le délai : message « écrivez-nous au 07 87 65 42 60 ».
-- Deux entrées : le partenaire connecté (espace partenaire) et le lien / QR code (serveur, avec la clé de service).

-- anciennes versions sans motif (si une première version avait déjà été exécutée)
drop function if exists public.partner_cancel_collecte(uuid);
drop function if exists public.cancel_collecte_for_partner(uuid, uuid);

create or replace function public.cancel_collecte_for_partner(p_partner uuid, p_collecte uuid, p_motif text) returns void
language plpgsql security definer set search_path = public as $$
declare c public.collectes%rowtype; v_at timestamptz; v_name text; v_motif text; u uuid;
begin
  v_motif := left(trim(coalesce(p_motif, '')), 300);
  if length(v_motif) < 3 then raise exception 'Indiquez le motif de l''annulation.'; end if;
  select * into c from public.collectes where id = p_collecte for update;
  if not found or c.partner_id is distinct from p_partner then raise exception 'Cette collecte n''est pas la vôtre.'; end if;
  if c.kind not in ('partner', 'exceptionnel', 'demande_client') or c.source is distinct from 'planning' then
    raise exception 'Cette collecte ne peut pas être annulée ici : écrivez-nous au 07 87 65 42 60.';
  end if;
  if c.status = 'annule' then raise exception 'Cette collecte est déjà annulée.'; end if;
  if c.status <> 'todo' then raise exception 'Cette collecte a déjà eu lieu.'; end if;
  v_at := (c.scheduled_date + coalesce(c.scheduled_time, time '00:00')) at time zone 'Europe/Paris';
  if now() > v_at - interval '1 hour' then
    raise exception 'Il est trop tard pour annuler en ligne (moins d''1 heure avant la collecte) : écrivez-nous au 07 87 65 42 60.';
  end if;

  update public.collectes set status = 'annule', motif = 'Annulée par le partenaire : ' || v_motif where id = c.id;

  -- l'antenne est prévenue par le déclencheur d'annulation existant (avec le motif) ; on prévient aussi les logisticiens de la ville
  select name into v_name from public.partners where id = c.partner_id;
  for u in select id from public.profiles where active and role = 'logisticien' and city_id = c.city_id loop
    perform public.notify(u, c.city_id, 'planning', 'Collecte annulée par le partenaire',
      coalesce(v_name, 'Un partenaire') || ' — ' || to_char(c.scheduled_date, 'DD/MM') || coalesce(' à ' || left(c.scheduled_time::text, 5), '') || ' : ' || v_motif,
      '/journee', 'cancelp:' || c.id);
  end loop;
end $$;
revoke all on function public.cancel_collecte_for_partner(uuid, uuid, text) from public;
grant execute on function public.cancel_collecte_for_partner(uuid, uuid, text) to service_role;

-- Pour le partenaire connecté (espace partenaire)
create or replace function public.partner_cancel_collecte(p_collecte uuid, p_motif text) returns void
language plpgsql security definer set search_path = public as $$
declare v_partner uuid;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  select partner_id into v_partner from public.collectes where id = p_collecte;
  if v_partner is null or not public.owns_partner(v_partner) then raise exception 'Accès refusé.'; end if;
  perform public.cancel_collecte_for_partner(v_partner, p_collecte, p_motif);
end $$;
revoke all on function public.partner_cancel_collecte(uuid, text) from public;
grant execute on function public.partner_cancel_collecte(uuid, text) to authenticated;

select 'ok' as resultat;
