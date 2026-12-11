-- 114 : Valorisation RSE côté partenaire.
--  • Par défaut : les boulangeries sont en « grille » (verrouillé), tous les autres partenaires en « BL / Déclaration de don ».
--  • Le partenaire (ou l'antenne) change de mode via set_partner_valuation_mode ; une boulangerie reste toujours en grille.
--  • partner_declare_collecte : le partenaire déclare la valeur (et le poids, s'il manque) d'une de ses collectes réalisées sans valeur.
-- À exécuter après la 113.

alter table public.partners alter column valuation_mode set default 'bl';

-- Boulangeries = grille, sans possibilité d'en sortir (même par l'antenne).
create or replace function public.trg_partners_valuation_mode() returns trigger
  language plpgsql as $$
begin
  if new.category ilike 'boulang%' then
    new.valuation_mode := 'grille';
  end if;
  return new;
end $$;
drop trigger if exists partners_valuation_mode on public.partners;
create trigger partners_valuation_mode before insert or update of category, valuation_mode on public.partners
  for each row execute function public.trg_partners_valuation_mode();

-- Rattrapage des partenaires existants : boulangeries en grille, les autres en BL / Valeur.
update public.partners set valuation_mode = 'grille' where category ilike 'boulang%' and valuation_mode <> 'grille';
update public.partners set valuation_mode = 'bl' where not (coalesce(category, '') ilike 'boulang%') and valuation_mode <> 'bl';

-- Changer de mode : le partenaire rattaché à la fiche, ou l'antenne de sa ville.
create or replace function public.set_partner_valuation_mode(p_partner uuid, p_mode text) returns void
  language plpgsql security definer set search_path = public as $$
declare
  pr public.partners;
begin
  if p_mode not in ('grille', 'bl') then raise exception 'Mode inconnu.'; end if;
  select * into pr from public.partners where id = p_partner;
  if not found then raise exception 'Partenaire introuvable.'; end if;
  if not (public.admin_in_city(pr.city_id)
          or exists (select 1 from public.partner_users pu where pu.partner_id = p_partner and pu.profile_id = auth.uid())) then
    raise exception 'Action non autorisée.';
  end if;
  if pr.category ilike 'boulang%' and p_mode <> 'grille' then
    raise exception 'Les boulangeries sont valorisées avec la grille de produits.';
  end if;
  update public.partners set valuation_mode = p_mode where id = p_partner;
end $$;
grant execute on function public.set_partner_valuation_mode(uuid, text) to authenticated;

-- Le partenaire déclare, sur une collecte réalisée et sans valeur : la valeur du don et/ou le poids (si aucun poids n'est enregistré).
create or replace function public.partner_declare_collecte(p_collecte uuid, p_value numeric, p_kg numeric, p_denree text) returns void
  language plpgsql security definer set search_path = public as $$
declare
  c public.collectes;
  has_kg boolean;
begin
  select * into c from public.collectes where id = p_collecte;
  if not found or c.partner_id is null then raise exception 'Collecte introuvable.'; end if;
  if not exists (select 1 from public.partner_users pu where pu.partner_id = c.partner_id and pu.profile_id = auth.uid()) then
    raise exception 'Action non autorisée.';
  end if;
  if c.status <> 'collecte' then raise exception 'Cette collecte n''est pas encore réalisée.'; end if;
  select coalesce(sum(kg), 0) > 0 into has_kg from public.collecte_items where collecte_id = p_collecte;

  if p_kg is not null then
    if has_kg then raise exception 'Le poids est déjà renseigné pour cette collecte.'; end if;
    if p_kg <= 0 or p_kg > 100000 then raise exception 'Poids invalide.'; end if;
    delete from public.collecte_items where collecte_id = p_collecte;
    insert into public.collecte_items (collecte_id, denree, kg)
      values (p_collecte, case when p_denree in ('Secs','Fruits et légumes','Produits frais','Plats préparés','Boulangerie','Bacs gastronomiques alimentaires','Autres') then p_denree else 'Autres' end, round(p_kg, 2));
  end if;
  if p_value is not null then
    if p_value < 0 or p_value > 1000000 then raise exception 'Valeur invalide.'; end if;
    if c.don_value is not null then raise exception 'La valeur de cette collecte est déjà renseignée.'; end if;
    update public.collectes set don_value = round(p_value, 2) where id = p_collecte;
  end if;
end $$;
grant execute on function public.partner_declare_collecte(uuid, numeric, numeric, text) to authenticated;

notify pgrst, 'reload schema';
