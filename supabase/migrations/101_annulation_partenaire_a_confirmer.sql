-- Linkee — migration 101 : l'annulation d'une collecte par un partenaire est une notification « à confirmer » (plein écran)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 096 et 100.
--
-- Quand un partenaire annule une collecte (lien / QR code ou espace partenaire), le logisticien et le responsable d'antenne de la ville
-- et le Superadmin reçoivent l'écran plein écran « À confirmer » avec le motif, comme pour une demande de collecte.
-- Ils restent dans la cloche. (Les autres annulations sur le terrain gardent la notification habituelle.)

-- 1) Le déclencheur d'annulation habituel ignore les annulations faites par le partenaire (elles sont notifiées ci-dessous, une seule fois)
create or replace function public.trg_notify_collecte() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  r public.collectes%rowtype;
  v_name text;
  u uuid;
begin
  r := case when tg_op = 'DELETE' then old else new end;
  if r.source = 'manual' then return null; end if;
  if current_setting('linkee.generation', true) = 'on' then return null; end if;

  if public.is_admin() then
    if r.scheduled_date >= current_date then
      for u in select id from public.profiles where active and role = 'logisticien' and city_id = r.city_id loop
        perform public.notify(u, r.city_id, 'planning', 'Ton planning a été modifié',
          'Le planning du ' || to_char(r.scheduled_date, 'DD/MM') || ' vient d''être mis à jour par l''équipe.',
          '/journee', 'planning:' || r.scheduled_date);
      end loop;
    end if;
  elsif tg_op = 'UPDATE' and new.status = 'annule' and old.status is distinct from 'annule'
        and coalesce(new.motif, '') not like 'Annulée par le partenaire%' then
    select coalesce((select name from public.partners where id = new.partner_id),
                    (select name from public.beneficiaries where id = new.beneficiary_id), new.label, 'Un arrêt') into v_name;
    for u in select * from public.admin_recipients(new.city_id) loop
      perform public.notify(u, new.city_id, 'cancel', 'Collecte annulée sur le terrain',
        v_name || ' — ' || coalesce(nullif(new.motif, ''), 'sans motif'), '/planning', 'cancel:' || new.id);
    end loop;
    -- les autres logisticiens de la ville (pas celui qui vient d'annuler)
    for u in select id from public.profiles where active and role = 'logisticien' and city_id = new.city_id and id is distinct from auth.uid() loop
      perform public.notify(u, new.city_id, 'cancel', 'Collecte annulée sur le terrain',
        v_name || ' — ' || coalesce(nullif(new.motif, ''), 'sans motif'), '/journee', 'cancel:' || new.id);
    end loop;
  end if;
  return null;
end $$;

-- 2) L'annulation par le partenaire : notification à confirmer pour l'antenne, le Superadmin et les logisticiens de la ville
create or replace function public.cancel_collecte_for_partner(p_partner uuid, p_collecte uuid, p_motif text) returns void
language plpgsql security definer set search_path = public as $$
declare
  c public.collectes%rowtype; v_at timestamptz; v_name text; v_motif text; u uuid; v_body text; v_when text;
  v_days text[] := array['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  v_months text[] := array['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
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

  select name into v_name from public.partners where id = c.partner_id;
  v_when := v_days[extract(isodow from c.scheduled_date)::int] || ' ' || extract(day from c.scheduled_date)::int || ' ' || v_months[extract(month from c.scheduled_date)::int]
            || coalesce(' à ' || replace(left(c.scheduled_time::text, 5), ':', 'h'), '');
  v_body := coalesce(v_name, 'Un partenaire') || ' a annulé sa collecte du ' || v_when || '. Motif : ' || v_motif || '.';
  for u in select * from public.admin_recipients(c.city_id) loop
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/planning', 'cancel:' || c.id);
  end loop;
  for u in select id from public.profiles where active and role = 'logisticien' and city_id = c.city_id loop
    perform public.notify_ack(u, c.city_id, 'cancel', 'Collecte annulée par le partenaire', v_body, '/journee', 'cancel:' || c.id);
  end loop;
end $$;
revoke all on function public.cancel_collecte_for_partner(uuid, uuid, text) from public;
grant execute on function public.cancel_collecte_for_partner(uuid, uuid, text) to service_role;

select 'ok' as resultat;
