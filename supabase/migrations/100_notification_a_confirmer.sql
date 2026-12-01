-- Linkee — migration 100 : notification « à confirmer » (plein écran) pour les demandes de collecte des partenaires
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 008 et 082.
--
-- Quand un partenaire demande une collecte (lien / QR code ou espace partenaire), le logisticien, le responsable d'antenne de la ville
-- et le Superadmin reçoivent une notification qui prend TOUT L'ÉCRAN jusqu'à ce qu'ils appuient sur « OK, j'ai vu ».
--   • La confirmation est enregistrée par personne (notifications.ack_at) : on sait qui a vu quoi, et à quelle heure.
--   • La notification reste dans la cloche (elle n'est pas marquée « lue » par la confirmation).
--   • La demande du lien / QR code est déjà placée dans le Planning (arrêt « demande client ») par l'appli.

alter table public.notifications add column if not exists ack_required boolean not null default false; -- doit être confirmée par OK
alter table public.notifications add column if not exists ack_at timestamptz;                           -- quand la personne a confirmé
create index if not exists notifications_ack_pending on public.notifications (user_id) where ack_required and ack_at is null;

-- Comme notify(), mais la notification est à confirmer ; une notification à confirmer non lue de même clé est rafraîchie
create or replace function public.notify_ack(p_user uuid, p_city uuid, p_type text, p_title text, p_body text, p_link text, p_key text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_key is not null then
    update public.notifications set created_at = now(), title = p_title, body = p_body, ack_required = true
     where user_id = p_user and key = p_key and read_at is null and ack_at is null;
    if found then return; end if;
  end if;
  insert into public.notifications (user_id, city_id, type, title, body, link, key, ack_required)
  values (p_user, p_city, p_type, p_title, p_body, p_link, p_key, true);
end $$;
revoke all on function public.notify_ack(uuid, uuid, text, text, text, text, text) from public;

-- Nouvelle demande de collecte d'un partenaire → admins (Superadmin + antenne de la ville) et logisticiens de la ville, à confirmer
create or replace function public.trg_notify_request() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  v_city uuid; v_name text; u uuid; v_body text; v_via text; v_date text; v_when text;
  v_days text[] := array['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  v_months text[] := array['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
begin
  select city_id, name into v_city, v_name from public.partners where id = new.partner_id;
  v_via := case when coalesce(new.comment, '') ilike '%depuis le lien%' then 'via le QR code' else 'depuis son espace partenaire' end;
  v_date := v_days[extract(isodow from new.wished_date)::int] || ' ' || extract(day from new.wished_date)::int || ' ' || v_months[extract(month from new.wished_date)::int];
  v_when := v_date || coalesce(' à ' || replace(to_char(new.wished_time, 'HH24:MI'), ':', 'h'), '');
  v_body := coalesce(v_name, 'Un partenaire') || ' a demandé une collecte ' || v_via || ' pour le ' || v_when || '.'
    || coalesce(' Denrées : ' || new.denree || '.', '')
    || coalesce(' Volume estimé : ' || new.volume_kg || ' kg.', '');
  for u in select * from public.admin_recipients(v_city) loop
    perform public.notify_ack(u, v_city, 'request', 'Nouvelle demande de collecte', v_body, '/planning', 'request:' || new.id);
  end loop;
  for u in select id from public.profiles where active and role = 'logisticien' and city_id = v_city loop
    perform public.notify_ack(u, v_city, 'request', 'Nouvelle demande de collecte', v_body, '/journee', 'request:' || new.id);
  end loop;
  return null;
end $$;

select 'ok' as resultat;
