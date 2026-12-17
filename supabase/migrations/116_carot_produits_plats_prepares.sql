-- Linkee — migration 116 : produits unitaires de Carot' (catégorie « Plats préparés »).
-- Le logisticien (ou Carot' depuis son lien) saisit un NOMBRE D'UNITÉS ; l'appli calcule le poids (unités × poids d'une unité)
-- et la valeur du don (unités × coût de revient), comme pour les boulangeries. Le reçu fiscal est la somme des coûts de revient.
-- Propre à Carot' (sous-catégories du partenaire, pas de barème partagé). Carot' passe en mode « Grille » pour que ces prix s'appliquent.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable).

do $$
declare
  p record;
  n int := 0;
begin
  for p in select id, name from public.partners where name ilike 'carot%' and deleted_at is null loop
    n := n + 1;

    -- rejouable : on remplace les 4 produits s'ils existent déjà (y compris l'ancienne version avec le poids dans le nom)
    delete from public.partner_subcategories
     where partner_id = p.id and category = 'Plats préparés'
       and name in ('Boissons', 'Plats individuels', 'Entrées, soupes, salades', 'Desserts individuels',
                    'Boissons (345 g)', 'Plats individuels (350 g)', 'Entrées, soupes, salades (150 g)', 'Desserts individuels (150 g)');

    insert into public.partner_subcategories (partner_id, category, name, unit, unit_price, unit_weight_kg) values
      (p.id, 'Plats préparés', 'Boissons',                  'unite', 0.60, 0.345),
      (p.id, 'Plats préparés', 'Plats individuels',         'unite', 4.25, 0.350),
      (p.id, 'Plats préparés', 'Entrées, soupes, salades',  'unite', 1.50, 0.150),
      (p.id, 'Plats préparés', 'Desserts individuels',      'unite', 1.30, 0.150);

    update public.partners set valuation_mode = 'grille' where id = p.id;
    raise notice 'Carot'' trouvé : % (%) — 4 produits créés, mode Grille', p.name, p.id;
  end loop;

  if n = 0 then
    raise exception 'Aucun partenaire dont le nom commence par « Carot » : rien n''a été créé.';
  end if;
end $$;

notify pgrst, 'reload schema';

-- Contrôle : doit afficher les 4 produits de Carot'
select p.name as partenaire, s.category, s.name as produit, s.unit_price as cout_unite_eur, s.unit_weight_kg as poids_unite_kg, p.valuation_mode
from public.partner_subcategories s join public.partners p on p.id = s.partner_id
where p.name ilike 'carot%' and s.category = 'Plats préparés'
order by s.name;
