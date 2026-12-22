-- Linkee — migration 128 : nouveau rôle « SuperCoordo » (bénévole qui complète les distributions).
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 014 à 117 (dont 111 et 117).
--
-- Un SuperCoordo n'a AUCUN accès direct aux tables : tout passe par les fonctions ci-dessous, limitées à SA ville, aux
-- distributions du jour et de la veille, et à ce qui sert sur place (noms, produits, poids). Jamais les fiches, les contacts
-- ni les montants en euros. Il peut : remplir et clôturer la distribution, ajouter des photos et un commentaire, valider les
-- Links arrivés, et saisir à la place du Linker, du donateur ou du conducteur.

alter type public.user_role add value if not exists 'supercoordo';
-- (le nouveau rôle est comparé en texte dans tout ce script : Postgres n'autorise pas à l'utiliser dans la transaction qui le crée)

-- ---------- traces : qui a saisi à la place de qui ----------
alter table public.links add column if not exists received_by uuid references public.profiles(id) on delete set null;
alter table public.links add column if not exists received_at timestamptz;
alter table public.links drop constraint if exists links_items_source_check;
alter table public.links add constraint links_items_source_check check (items_source is null or items_source in ('partenaire', 'linker', 'coordo'));
alter table public.collectes add column if not exists recorded_by uuid references public.profiles(id) on delete set null;
alter table public.partner_declarations add column if not exists declared_by uuid references public.profiles(id) on delete set null;

-- ---------- contrôles communs ----------
create or replace function public._sc_today() returns date
  language sql stable as $$ select (now() at time zone 'Europe/Paris')::date $$;

create or replace function public._sc_city() returns uuid
  language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if coalesce(public.real_role()::text, '') <> 'supercoordo' then raise exception 'Accès réservé aux SuperCoordos'; end if;
  v := public.my_city();
  if v is null then raise exception 'Ton compte n''est rattaché à aucune ville : préviens ton responsable d''antenne.'; end if;
  return v;
end $$;

-- La distribution doit être celle d'aujourd'hui ou d'hier, dans un lieu Linkee de la ville, et exister (saisie ou prévue au planning)
create or replace function public._sc_check(p_beneficiary uuid, p_date date) returns uuid
  language plpgsql stable security definer set search_path = public as $$
declare v_city uuid := public._sc_city();
begin
  if p_date is null or p_date not between public._sc_today() - 1 and public._sc_today() then
    raise exception 'Seules les distributions du jour et de la veille sont ouvertes.';
  end if;
  if not exists (select 1 from public.beneficiaries b where b.id = p_beneficiary and b.city_id = v_city and b.deleted_at is null
                   and (b.category = 'Distribution Linkee' or b.fiche ->> 'pinned' = 'true')) then
    raise exception 'Lieu de distribution introuvable';
  end if;
  if not exists (select 1 from public.distributions d where d.beneficiary_id = p_beneficiary and d.event_date = p_date and d.city_id = v_city)
     and not exists (select 1 from public.collectes c where c.beneficiary_id = p_beneficiary and c.scheduled_date = p_date and c.city_id = v_city
                       and c.kind = 'dropoff' and c.source = 'planning' and c.status <> 'annule') then
    raise exception 'Aucune distribution prévue ce jour-là à ce lieu.';
  end if;
  return v_city;
end $$;

-- Lignes de produits envoyées par l'appli : [{ denree, name, kg }]
create or replace function public._sc_items(p_items jsonb, p_max numeric) returns jsonb
  language plpgsql immutable as $$
declare it jsonb; clean jsonb := '[]'::jsonb; v_kg numeric;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Ajoute au moins un produit avec son poids.'; end if;
  if jsonb_array_length(p_items) > 40 then raise exception 'Trop de lignes.'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    v_kg := round(coalesce(nullif(it ->> 'kg', '')::numeric, 0), 2);
    if v_kg <= 0 or v_kg > p_max then raise exception 'Poids invalide.'; end if;
    clean := clean || jsonb_build_array(jsonb_build_object(
      'denree', left(coalesce(nullif(it ->> 'denree', ''), 'Autres'), 60), 'name', left(coalesce(it ->> 'name', ''), 120), 'kg', v_kg));
  end loop;
  return clean;
end $$;

-- ---------- lecture ----------
create or replace function public.sc_home() returns jsonb
  language plpgsql stable security definer set search_path = public as $$
declare v_city uuid := public._sc_city(); v_today date := public._sc_today();
begin
  return jsonb_build_object(
    'cityId', v_city,
    'city', (select name from public.cities where id = v_city),
    'today', v_today,
    'distributions', (
      select coalesce(jsonb_agg(jsonb_build_object('beneficiaryId', x.beneficiary_id, 'date', x.day, 'place', b.name, 'address', b.address,
                                                   'status', coalesce(d.status, 'prevue')) order by x.day desc, b.name), '[]'::jsonb)
        from (select beneficiary_id, event_date as day from public.distributions where city_id = v_city and event_date between v_today - 1 and v_today
              union
              select beneficiary_id, scheduled_date from public.collectes
               where city_id = v_city and kind = 'dropoff' and source = 'planning' and status <> 'annule'
                 and scheduled_date between v_today - 1 and v_today and beneficiary_id is not null) x
        join public.beneficiaries b on b.id = x.beneficiary_id and b.deleted_at is null and (b.category = 'Distribution Linkee' or b.fiche ->> 'pinned' = 'true')
        left join public.distributions d on d.beneficiary_id = x.beneficiary_id and d.event_date = x.day
       where coalesce(d.status, 'prevue') <> 'annulee'));
end $$;

create or replace function public.sc_distribution(p_beneficiary uuid, p_date date) returns jsonb
  language plpgsql stable security definer set search_path = public as $$
declare v_city uuid := public._sc_check(p_beneficiary, p_date); d public.distributions;
begin
  select * into d from public.distributions where beneficiary_id = p_beneficiary and event_date = p_date;
  return jsonb_build_object(
    'dist', jsonb_build_object('registered', d.registered, 'baskets', d.baskets, 'volunteers', d.volunteers_total, 'coordinators', d.coordinators,
                               'comment', d.comment, 'photoPaths', coalesce(to_jsonb(d.photo_paths), '[]'::jsonb),
                               'eventPhotos', coalesce(to_jsonb(d.event_photo_paths), '[]'::jsonb), 'status', coalesce(d.status, 'prevue')),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'supplier', l.supplier, 'category', l.category, 'product', l.product,
                                                           'kg', l.weight_kg, 'src', l.source_collecte_id) order by l.sort_order), '[]'::jsonb)
                from public.distribution_lines l where l.distribution_id = d.id),
    'interventions', (select coalesce(jsonb_agg(jsonb_build_object('associationId', i.association_id, 'comment', i.comment,
                                                                   'photoPaths', coalesce(to_jsonb(i.photo_paths), '[]'::jsonb))), '[]'::jsonb)
                        from public.distribution_interventions i where i.distribution_id = d.id),
    'associations', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name) order by a.name), '[]'::jsonb)
                       from public.associations a where a.city_id = v_city and not coalesce(a.archived, false)),
    'partners', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) order by p.name), '[]'::jsonb)
                   from public.partners p where p.city_id = v_city and p.active and p.deleted_at is null),
    -- collectes du jour et de la veille : ce qui reste disponible (moins ce qui a été déposé ailleurs ou mis au stock)
    'collectes', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'date', c.scheduled_date, 'partner', coalesce(p.name, c.label, 'Collecte'), 'status', c.status,
                    'items', (select coalesce(jsonb_agg(jsonb_build_object('denree', t.denree, 'name', t.name, 'kg', t.kg)), '[]'::jsonb)
                                from (select s.denree, s.name,
                                             round(s.kg - coalesce((select sum(x.kg) from public.collecte_items x
                                                     join public.collectes dp on dp.id = x.collecte_id
                                                    where x.source_collecte_id = c.id and dp.kind in ('dropoff', 'stock') and dp.status = 'collecte'
                                                      and dp.beneficiary_id is distinct from p_beneficiary
                                                      and lower(coalesce(nullif(x.name, ''), x.denree, '')) = s.key), 0), 2) as kg
                                        from (select lower(coalesce(nullif(i.name, ''), i.denree, '')) as key, max(i.denree) as denree, max(i.name) as name, sum(i.kg) as kg
                                                from public.collecte_items i where i.collecte_id = c.id group by 1) s) t
                               where t.kg > 0)) order by c.scheduled_date desc, c.sort_order), '[]'::jsonb)
                    from public.collectes c left join public.partners p on p.id = c.partner_id
                   where c.city_id = v_city and c.scheduled_date between p_date - 1 and p_date and c.source = 'planning'
                     and c.kind in ('partner', 'exceptionnel', 'demande_client') and c.status <> 'annule'),
    'links', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'status', l.status, 'partner', p.name,
                        'linker', nullif(split_part(coalesce(pr.full_name, ''), ' ', 1), ''), 'kgEstime', l.kg_estime, 'kg', l.weight_actual,
                        'denree', l.denree, 'items', coalesce(l.items, '[]'::jsonb), 'received', l.received_at is not null) order by l.window_from), '[]'::jsonb)
                from public.links l
                left join public.partners p on p.id = l.partner_id
                left join public.profiles pr on pr.id = l.linker_id
               where l.city_id = v_city and l.window_date = p_date and l.status <> 'annulee'
                 and (l.beneficiary_id = p_beneficiary or l.beneficiary_id is null)));
end $$;

-- ---------- enregistrement de la distribution ----------
-- p = { registered, baskets, volunteers, coordinators, comment, photoPaths, eventPhotos, lines: [{ uid, id, supplier, category, product, kg, src }],
--       removed: [id], interventions: [{ associationId, comment, photoPaths }] } ; les lignes non citées ne sont jamais effacées.
create or replace function public.sc_save(p_beneficiary uuid, p_date date, p jsonb, p_close boolean default false) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare
  v_city uuid := public._sc_check(p_beneficiary, p_date);
  d public.distributions;
  v_id uuid;
  v_new uuid;
  v_src uuid;
  v_kg numeric;
  v_ids jsonb := '{}'::jsonb;
  v_prefix text := v_city::text || '/dist-' || p_beneficiary::text || '-' || p_date::text || '/';
  v_photos text[];
  v_event text[];
  v_reg int := round(nullif(p ->> 'registered', '')::numeric);
  v_bask int := round(nullif(p ->> 'baskets', '')::numeric);
  v_vol int := round(nullif(p ->> 'volunteers', '')::numeric);
  v_coord int := round(nullif(p ->> 'coordinators', '')::numeric);
  l jsonb;
  n bigint;
begin
  select * into d from public.distributions where beneficiary_id = p_beneficiary and event_date = p_date for update;
  if d.status in ('distribuee', 'annulee') then raise exception 'Cette distribution est clôturée ou annulée : seul le responsable d''antenne peut la modifier.'; end if;
  if least(v_reg, v_bask, v_vol, v_coord) < 0 or greatest(v_reg, v_bask, v_vol, v_coord) > 100000 then raise exception 'Nombre invalide.'; end if;

  -- les photos ne peuvent venir que du dossier de cette distribution (ou y être déjà)
  select coalesce(array_agg(x), '{}') into v_photos from jsonb_array_elements_text(coalesce(p -> 'photoPaths', '[]'::jsonb)) x
   where starts_with(x, v_prefix) or x = any(coalesce(d.photo_paths, '{}'));
  select coalesce(array_agg(x), '{}') into v_event from jsonb_array_elements_text(coalesce(p -> 'eventPhotos', '[]'::jsonb)) x
   where starts_with(x, v_prefix) or x = any(coalesce(d.event_photo_paths, '{}'));

  insert into public.distributions (city_id, beneficiary_id, event_date, registered, baskets, volunteers_total, coordinators, comment, photo_paths, event_photo_paths, created_by)
    values (v_city, p_beneficiary, p_date, v_reg, v_bask, v_vol, v_coord, nullif(left(p ->> 'comment', 2000), ''), v_photos, v_event, auth.uid())
    on conflict (beneficiary_id, event_date) do update set
      registered = excluded.registered, baskets = excluded.baskets, volunteers_total = excluded.volunteers_total, coordinators = excluded.coordinators,
      comment = excluded.comment, photo_paths = excluded.photo_paths, event_photo_paths = excluded.event_photo_paths
    returning id into v_id;

  delete from public.distribution_lines where distribution_id = v_id
     and id in (select x::uuid from jsonb_array_elements_text(coalesce(p -> 'removed', '[]'::jsonb)) x);
  for l, n in select value, ordinality from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) with ordinality loop
    v_kg := round(nullif(l ->> 'kg', '')::numeric, 2);
    if v_kg < 0 or v_kg > 100000 then raise exception 'Poids invalide.'; end if;
    if nullif(l ->> 'id', '') is not null then
      update public.distribution_lines set supplier = nullif(left(l ->> 'supplier', 200), ''), category = nullif(left(l ->> 'category', 60), ''),
             product = nullif(left(l ->> 'product', 200), ''), weight_kg = v_kg, sort_order = n
       where id = (l ->> 'id')::uuid and distribution_id = v_id;
    elsif v_kg > 0 then
      v_src := (select c.id from public.collectes c where c.id = nullif(l ->> 'src', '')::uuid and c.city_id = v_city);
      insert into public.distribution_lines (distribution_id, sort_order, supplier, category, product, weight_kg, source_collecte_id, don_pct, delivery_mode)
        values (v_id, n, nullif(left(l ->> 'supplier', 200), ''), nullif(left(l ->> 'category', 60), ''), nullif(left(l ->> 'product', 200), ''), v_kg,
                v_src, case when v_src is not null then 100 end, case when v_src is not null then 'Collecte Log' end)
        returning id into v_new;
      v_ids := v_ids || jsonb_build_object(l ->> 'uid', v_new);
    end if;
  end loop;

  if p ? 'interventions' then
    delete from public.distribution_interventions where distribution_id = v_id;
    insert into public.distribution_interventions (distribution_id, association_id, comment, photo_paths)
      select distinct on (a.id) v_id, a.id, nullif(left(i ->> 'comment', 1000), ''),
             coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(i -> 'photoPaths', '[]'::jsonb)) x), '{}')
        from jsonb_array_elements(p -> 'interventions') i
        join public.associations a on a.id = (i ->> 'associationId')::uuid and a.city_id = v_city;
  end if;

  if p_close then
    update public.distributions set status = 'distribuee', received_ok = true, validated_at = now(), validated_by = auth.uid() where id = v_id;
  end if;
  return jsonb_build_object('ids', v_ids);
end $$;

-- ---------- Link arrivé à la distribution (et, au besoin, déclaré à la place du Linker) ----------
create or replace function public.sc_receive_link(p_link uuid, p_kg numeric, p_items jsonb default null) returns void
  language plpgsql security definer set search_path = public as $$
declare v_city uuid := public._sc_city(); r public.links; v_items jsonb; v_kg numeric := round(p_kg, 2);
begin
  select * into r from public.links where id = p_link and city_id = v_city for update;
  if r.id is null or r.window_date not between public._sc_today() - 1 and public._sc_today() then raise exception 'Link introuvable.'; end if;
  if r.status not in ('acceptee', 'collectee', 'livree') then raise exception 'Personne n''a encore pris ce Link : il ne peut pas être validé.'; end if;
  if r.received_at is not null then raise exception 'Ce Link est déjà validé.'; end if;
  if v_kg is null or v_kg <= 0 or v_kg > 1000 then raise exception 'Poids invalide.'; end if;
  if p_items is not null then v_items := public._sc_items(p_items, 1000); end if;

  update public.links set status = 'livree', weight_actual = v_kg, delivered_at = coalesce(delivered_at, now()), received_by = auth.uid(), received_at = now(),
         items = coalesce(v_items, items), items_source = case when v_items is not null then 'coordo' else items_source end
   where id = p_link;

  -- la progression du Linker : comme s'il avait livré lui-même ; déjà livré, seuls les kilos sont corrigés
  if r.linker_id is not null then
    if r.status = 'livree' then
      update public.linkers set kg_saved = greatest(0, round(kg_saved + v_kg - coalesce(r.weight_actual, 0), 2)) where id = r.linker_id;
    else
      update public.linkers set level = least(50, level + 1), points = points + 30, kg_saved = round(kg_saved + v_kg, 2), links_done = links_done + 1 where id = r.linker_id;
    end if;
  end if;
end $$;

-- ---------- saisie à la place du conducteur ----------
create or replace function public.sc_record_collecte(p_collecte uuid, p_items jsonb) returns void
  language plpgsql security definer set search_path = public as $$
declare v_city uuid := public._sc_city(); c public.collectes; v_items jsonb := public._sc_items(p_items, 5000);
begin
  select * into c from public.collectes where id = p_collecte and city_id = v_city for update;
  if c.id is null or c.source <> 'planning' or c.kind not in ('partner', 'exceptionnel', 'demande_client')
     or c.scheduled_date not between public._sc_today() - 1 and public._sc_today() then
    raise exception 'Collecte introuvable.';
  end if;
  if c.status <> 'todo' then raise exception 'Cette collecte est déjà saisie ou annulée.'; end if;
  update public.collectes set status = 'collecte', done_at = now(), recorded_by = auth.uid() where id = p_collecte;
  insert into public.collecte_items (collecte_id, denree, name, kg, quantity, unit)
    select p_collecte, i ->> 'denree', nullif(i ->> 'name', ''), (i ->> 'kg')::numeric, (i ->> 'kg')::numeric, 'kg' from jsonb_array_elements(v_items) i;
end $$;

-- Si le conducteur valide ensuite le même arrêt (téléphone resté hors ligne), SA saisie remplace celle du SuperCoordo (pas de poids en double)
create or replace function public.trg_sc_driver_wins() returns trigger
  language plpgsql security definer set search_path = public as $$
begin
  if old.recorded_by is not null and old.logisticien_id is null and new.logisticien_id is not null then
    delete from public.collecte_items where collecte_id = old.id;
    new.recorded_by := null;
  end if;
  return new;
end $$;
drop trigger if exists sc_driver_wins on public.collectes;
create trigger sc_driver_wins before update of logisticien_id on public.collectes for each row execute function public.trg_sc_driver_wins();

-- ---------- don saisi à la place du donateur (poids seulement : aucune valeur en euros, donc aucun effet sur les Cerfa) ----------
create or replace function public.sc_declare_don(p_partner uuid, p_date date, p_items jsonb, p_note text default null) returns void
  language plpgsql security definer set search_path = public as $$
declare v_city uuid := public._sc_city(); v_items jsonb := public._sc_items(p_items, 5000);
begin
  if p_date is null or p_date not between public._sc_today() - 1 and public._sc_today() then raise exception 'Date invalide.'; end if;
  if not exists (select 1 from public.partners where id = p_partner and city_id = v_city and active and deleted_at is null) then raise exception 'Partenaire introuvable.'; end if;
  insert into public.partner_declarations (partner_id, city_id, collecte_id, items, note, contact, don_date, declared_by)
    values (p_partner, v_city,
            (select id from public.collectes where partner_id = p_partner and scheduled_date = p_date and status <> 'annule' order by sort_order limit 1),
            v_items, nullif(left(trim(coalesce(p_note, '')), 500), ''),
            left('SuperCoordo — ' || coalesce((select full_name from public.profiles where id = auth.uid()), 'bénévole'), 120), p_date, auth.uid());
end $$;

-- la notification dit qui a vraiment saisi le don
create or replace function public.trg_notify_declaration() returns trigger
  language plpgsql security definer set search_path = public as $$
declare v_name text; u uuid; v_kg numeric; v_body text; v_title text; c public.collectes%rowtype;
begin
  select name into v_name from public.partners where id = new.partner_id;
  select coalesce(sum((i->>'kg')::numeric), 0) into v_kg from jsonb_array_elements(new.items) i;
  v_title := case when to_jsonb(new)->>'declared_by' is null then 'Don déclaré par un partenaire' else 'Don saisi par un SuperCoordo' end;
  v_body := coalesce(v_name, 'Un partenaire')
    || case when v_kg > 0 then ' — ' || round(v_kg, 1) || ' kg déclarés' else ' — fichier joint' end
    || case when new.value is not null and new.value > 0 then ' · valeur ' || round(new.value, 2) || ' €' else '' end;
  for u in select * from public.planning_recipients(new.city_id) loop
    perform public.notify(u, new.city_id, 'request', v_title, v_body, '/planning', 'declaration:' || new.id);
  end loop;
  select * into c from public.collectes where id = new.collecte_id;
  if found and c.status = 'todo' and c.scheduled_date >= (now() at time zone 'Europe/Paris')::date then
    for u in select * from public.tour_drivers(c.city_id, c.scheduled_date, c.tour_no) loop
      perform public.notify(u, c.city_id, 'request', v_title, v_body, '/journee', 'declaration:' || new.id);
    end loop;
  end if;
  return null;
exception when others then
  -- une notification ratée ne doit jamais empêcher d'enregistrer
  raise warning 'trg_notify_declaration : %', sqlerrm;
  return null;
end $$;

-- ---------- photos : uniquement le dossier des distributions de sa ville ----------
drop policy if exists storage_sc_read on storage.objects;
create policy storage_sc_read on storage.objects for select to authenticated
  using (bucket_id = 'collecte-photos' and public.real_role()::text = 'supercoordo'
         and (storage.foldername(name))[1] = public.my_city()::text and (storage.foldername(name))[2] like 'dist-%');
drop policy if exists storage_sc_insert on storage.objects;
create policy storage_sc_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'collecte-photos' and public.real_role()::text = 'supercoordo'
              and (storage.foldername(name))[1] = public.my_city()::text and (storage.foldername(name))[2] like 'dist-%');

-- ---------- qui peut appeler quoi ----------
revoke all on function public._sc_city(), public._sc_check(uuid, date), public._sc_items(jsonb, numeric), public._sc_today() from public, anon, authenticated;
revoke all on function public.sc_home(), public.sc_distribution(uuid, date), public.sc_save(uuid, date, jsonb, boolean),
  public.sc_receive_link(uuid, numeric, jsonb), public.sc_record_collecte(uuid, jsonb), public.sc_declare_don(uuid, date, jsonb, text) from public, anon;
grant execute on function public.sc_home(), public.sc_distribution(uuid, date), public.sc_save(uuid, date, jsonb, boolean),
  public.sc_receive_link(uuid, numeric, jsonb), public.sc_record_collecte(uuid, jsonb), public.sc_declare_don(uuid, date, jsonb, text) to authenticated;

notify pgrst, 'reload schema';
select 'ok' as resultat;
