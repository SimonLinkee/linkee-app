-- Linkee — migration 118 : Village associatif, trois statuts de relation en plus.
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 060.
--
-- Le tableau de suivi des relations utilise 7 statuts ; l'appli n'en connaissait que 4 (en_cours, en_attente, bientot, termine).
-- Ajout de : « À contacter » (a_contacter), « À relancer » (a_relancer) et « Venus une fois » (venus_une_fois).
-- À exécuter avant la migration 119 (import du tableau de Lyon).

alter table public.associations drop constraint if exists associations_relation_status_check;
alter table public.associations add constraint associations_relation_status_check
  check (relation_status is null or relation_status in ('bientot', 'en_attente', 'en_cours', 'termine', 'a_contacter', 'a_relancer', 'venus_une_fois'));

notify pgrst, 'reload schema';
select 'ok' as resultat;
