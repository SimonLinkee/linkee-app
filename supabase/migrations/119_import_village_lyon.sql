-- Linkee — migration 119 : import du tableau « Outils village asso / partenariat institutionnel » — Lyon (71 fiches).
-- À exécuter dans Supabase → SQL Editor → Run APRÈS la migration 118 (nouveaux statuts). Rejouable sans risque :
-- une structure dont le nom existe déjà à Lyon n'est pas recréée. Toutes les fiches importées portent import_batch = 'lyon-tableau-village'.
--
-- Choix faits à l'import : fiches en double du tableau fusionnées (Article 1, Entourage, FilActions, Les escales solidaires : statut et
-- fréquence de la ligne la plus récente, notes et contacts réunis) ; « Partenariat sans convention » = relation informelle ;
-- « Date dernier statut », colonne annexe et texte d'origine des contacts conservés dans les notes ; aucune visite ni prochaine action créée.
-- Pour annuler l'import :  delete from public.associations where import_batch = 'lyon-tableau-village';

with c as (select id from public.cities where name = 'Lyon' limit 1)
insert into public.associations (city_id, name, kind, ancrage, relation_status, relation_type, activity_type, distrib_actions, frequency, contacts, contact_name, contact_phone, contact_email, notes_raw, import_batch)
select c.id, v.name, v.kind, v.ancrage, v.relation_status, v.relation_type, v.activity_type, v.distrib_actions, v.frequency, v.contacts::jsonb, v.contact_name, v.contact_phone, v.contact_email, v.notes_raw, 'lyon-tableau-village'
  from c,
  (values
  ('Accès au droits 69', 'association', 'Local', 'en_cours', null, 'Accès aux droits', null, null, '[{"nom": "", "role": "", "email": "info@accesauxdroits69.fr", "tel": ""}]', null, null, 'info@accesauxdroits69.fr', 'Mail envoyé 
Mail envoyé le 02/03/26
Date dernier statut (tableau) : 11/06/2025
Contacts (texte d''origine) : info@accesauxdroits69.fr'),
  ('Action Logement / Metropole', 'institution', 'National', 'a_contacter', null, 'Logement', 'Information sur l''encadrement des loyers en vigueur à Lyon', null, '[{"nom": "", "role": "", "email": "", "tel": "04 27 18 82 00"}]', null, '04 27 18 82 00', null, 'Contacté le 02/03 par telephone, vont me recontacer dans les 72 pour rep à ma demande
Complément : Focus : accès au droit / accès au logement / santé physique et mentale
Contacts (texte d''origine) : 04 27 18 82 00'),
  ('ADIL', 'association', 'Local', 'a_contacter', null, 'Logement', 'Traitent les questions juridiques, financières et fiscales relatives au logement', null, '[{"nom": "", "role": "", "email": "contact@adilrhone.org", "tel": "04 78 52 84 84"}]', null, '04 78 52 84 84', 'contact@adilrhone.org', 'contacté le 02/03
Contacts (texte d''origine) : 04.78.52.84.84 / contact@adilrhone.org'),
  ('AFEV', 'association', 'National', 'en_attente', null, 'Mentorat / Insertion / Egalité des chances', 'Tiers lieu d''entraides', null, '[{"nom": "", "role": "", "email": "kaps.grandlyon@afev.org", "tel": "04 37 37 25 23"}]', null, '04 37 37 25 23', 'kaps.grandlyon@afev.org', 'Communiqué sur
Contacts (texte d''origine) : kaps.grandlyon@afev.org / 04 37 37 25 23'),
  ('AIDES', 'association', 'National', 'en_attente', null, 'Santé / Addiction', 'Prévention, dépistage VIH, Hépatite', null, '[]', null, null, null, 'Contacté le 10/07/25'),
  ('AILOJ maintenant AMLI', 'association', 'Local', 'en_cours', null, 'Logement', 'Aide au logement des jeunes et atelier chantier d''insertion (ACI) sur déménagement social et rénovation peinture sol de particuliers et de structures.', null, '[{"nom": "Accueil AMLI Villeurbanne", "role": "", "email": "amli.acceuil.villeurbanne@batigere.fr", "tel": "04 72 69 02 03"}, {"nom": "Xavier Desvignes", "role": "Responsable", "email": "xavier.desvignes@batigere.fr", "tel": ""}]', 'Accueil AMLI Villeurbanne', '04 72 69 02 03', 'amli.acceuil.villeurbanne@batigere.fr', 'Mail envoyé au Responsable
Date dernier statut (tableau) : 13/06/2025
Contacts (texte d''origine) : 04 72 69 02 03 amli.acceuil.villeurbanne@batigere.fr mail responsable : xavier.desvignes@batigere.fr'),
  ('ALPIL', 'association', 'Local', 'en_cours', null, 'Logement', 'Action pour l''insertion par le logement, lutte contre le sans abrisme, contre l''habitat indigne, prévention des expulsions locatives', null, '[{"nom": "", "role": "", "email": "alpil@habiter.org", "tel": "04 78 39 26 38"}]', null, '04 78 39 26 38', 'alpil@habiter.org', 'Publique de plus de 30 ans. Mail envoyé le 18/03/26
Date dernier statut (tableau) : 11/06/2025
Contacts (texte d''origine) : alpil@habiter.org / 04 78 39 26 38'),
  ('AMELY', 'association', 'Local', 'en_attente', null, 'Accès aux droits', 'accès aux droits, médiation, accompagnement administratif et numérique', null, '[{"nom": "", "role": "", "email": "contact@amely.org", "tel": ""}]', null, null, 'contact@amely.org', 'Contacté le 10/07/25 
Recontacté le 02/03/26
Contacts (texte d''origine) : contact@amely.org'),
  ('Anciela', 'association', 'Local', 'en_cours', null, 'Alimentation / environnement', 'stand', 'viennent le 8 septembre 2026', '[]', null, null, null, 'Date dernier statut (tableau) : 03/07/2026'),
  ('Article 1', 'association', 'National', 'venus_une_fois', 'informelle', 'Mentorat / Insertion / Egalité des chances', 'Tenue de stand et aller-vers fil d''attente
- Propose leur dispositif - Propose projet accès résidence étudiante en échange d''encadrement d''atelier autour de la précarité', null, '[{"nom": "", "role": "", "email": "emma.le-duc@article-1.eu", "tel": ""}, {"nom": "", "role": "", "email": "malvina.skrlec@article-1.eu", "tel": ""}, {"nom": "", "role": "Communication", "email": "communication@article-1.eu", "tel": ""}]', null, null, 'emma.le-duc@article-1.eu', '[ligne 61 du tableau : « Article 1 »]
Venu en distribution 1 fois en 2026, les recontacter en septembre pour qu''ils puissent revenir
Date dernier statut (tableau) : 18/03/26
27/04/6 (venue distrib)
Contacts (texte d''origine) : emma.le-duc@article-1.eu  / malvina.skrlec@article-1.eu

[ligne 11 du tableau : « ARTICLE 1 »]
Sont venus 10aine de fois. Projet maison : mettre des logements à dispo pour 20aine d’étudiants en échange de l’implication des étudiants sur tables rondes. 
Voulaient uniquement les étudiants boursiers.
Date dernier statut (tableau) : 04/11/25 : envoie d''un mail pour les réinviter en distribution
Contacts (texte d''origine) : communication@article-1.eu'),
  ('AU TAMBOUR !', 'association', 'Local', 'en_cours', null, 'Aide matérielle / hygiénique', 'Lieu d''accueil pour femmes en situation de violences + accès à l''hygiène, soin et santé + accès aux droits

RDV en octobre pour discuter d''actions à mettre en place', null, '[{"nom": "", "role": "", "email": "contact@autambour.fr", "tel": "06 77 08 09 15"}]', null, '06 77 08 09 15', 'contact@autambour.fr', 'Contacté le 10/07/25, RDV à venir en septembre
Date dernier statut (tableau) : 09/10/2025
Contacts (texte d''origine) : 06 77 08 09 15 / contact@autambour.fr'),
  ('AVENIR SANTE', 'association', 'National', 'en_cours', null, 'Santé / Addiction', '- Distribution de préservatif et d''éthylotest.', null, '[{"nom": "Renaud Bouthier", "role": "Directeur", "email": "", "tel": "06 13 04 83 77"}, {"nom": "Anne Laure Paperin", "role": "Coordinatrice prévention", "email": "anne-laure@avenir-sante.com", "tel": ""}]', 'Renaud Bouthier', '06 13 04 83 77', null, 'Sont venus le 16 septembre, ont distribué des préservatifs, ethylotest etc. Stand a bien marché, beaucoup d''arrêts des bénéficiaires
Recontacté le 10/02 pour potentielle venue 

souhaite revenir - A recontacter vers nov - déc 2026 pour inter en 2027.
Date dernier statut (tableau) : 18/09/2025
Contacts (texte d''origine) : Contact de Renaud BOUTHIER, le directeur sur LINKEDIN - 06 13 04 83 77 / Anne Laure Paperin, coordinatrice prévention anne-laure@avenir-sante.com'),
  ('CLLAJ', 'association', null, 'en_cours', null, 'Logement', 'Accueil et information des jeunes de 18 à 30 ans travaillant ou habitant à Lyon
Favoriser l''accès au logement en rendant le jeune acteur de ses démarches.', null, '[{"nom": "", "role": "", "email": "cllaj.lyon@cllajlyon.fr", "tel": "04 72 07 87 17"}]', null, '04 72 07 87 17', 'cllaj.lyon@cllajlyon.fr', 'Contact donné par ALPIL ; Mail envoyé (nous sommes déjà dans leurs fiches)
Date dernier statut (tableau) : 04/11/2025 : envoie d''un mail pour leur demander si il veulent venir en distribution
Contacts (texte d''origine) : 04 72 07 87 17 / cllaj.lyon@cllajlyon.fr'),
  ('CULTURE POUR TOUS', 'association', 'National', 'en_cours', null, 'Culture', 'Propose une billeterie solidaire pour événements culturels', null, '[{"nom": "Antonin Mella", "role": "Chargée de billetterie solidaire et des partenariats", "email": "amella@allies-lyon.fr", "tel": "07 49 06 26 38"}]', 'Antonin Mella', '07 49 06 26 38', 'amella@allies-lyon.fr', 'Fiche contact remplie et envoyée, en attente des accès pour les bénévoles afin de commencer des permanences lors des distribs pour inscrire des bénéficiaires
Date dernier statut (tableau) : 03/09/2025
Contacts (texte d''origine) : Antonin Mella, Chargée de billetterie solidaire et des partenariats / 07 49 06 26 38 / amella@allies-lyon.fr'),
  ('EMMAUS CONNECT', 'association', 'National', 'termine', null, 'Lien et mixité sociale', 'Dons d''ordis x 5 (aux bénévoles bénéficiaires)

22/10/25 : vont donner 14 ordi reconditionnés aux bénévoles/bénéficiaires fin novembre', null, '[{"nom": "", "role": "", "email": "bsidibe@emmaus-connect.org", "tel": ""}]', null, null, 'bsidibe@emmaus-connect.org', 'Date dernier statut (tableau) : 2024
Contacts (texte d''origine) : bsidibe@emmaus-connect.org'),
  ('ENIPSE', 'association', 'National', 'en_cours', null, 'Santé / Addiction', 'L''association a notamment pour missions de développer le dépistage (IST, Sida et Hépatites), l''aide et le soutien psycho-social, défendre le droits des malades, informer les associations...', null, '[{"nom": "", "role": "", "email": "aura@enipse.fr", "tel": "07 52 06 76 45"}]', null, '07 52 06 76 45', 'aura@enipse.fr', 'Date dernier statut (tableau) : 28/05/2025
Contacts (texte d''origine) : aura@enipse.fr / 07.52.06.76.45'),
  ('Entourage', 'association', 'National', 'en_cours', 'informelle', 'Mentorat / Insertion / Egalité des chances', 'Stand de sensi
- LOCAL : ils ont une appli pour créer du lien entre les pers. exclus (SDF) et les personnes inclus. Partage d''event, de bons plans, de services...
- PRO : Propose des cessions de coaching pour les 18-30ans par des vrais professionnel, ou de l''accompagnement sur des besoins précis (CV, LM...)
- SPORT : pratiquer le sport ensemble, activités et partenariat avec des salles pour un acces gratuit...', '02/03 et 17/03 et 11/08 + 21/07 2026 + 11/08', '[{"nom": "", "role": "", "email": "dino.haase@entourage.social", "tel": ""}]', null, null, 'dino.haase@entourage.social', '[ligne 78 du tableau : « Entourage »]
Les contacter par mail pour leurs proposer de revenir (voir les échanges mail avec eux, projets en cours concernant l''orga d''un évènement coporté pour mêlé lien social et insertion)
Date dernier statut (tableau) : 21/07/2026
Contacts (texte d''origine) : dino.haase@entourage.social

[ligne 18 du tableau : « ENTOURAGE »]
Première présence le 22 juillet 2024?, équipe au top, et match parfait avec nos bénéficiaires étudiants qui ont bien occupés le stand. Retour positif. 
Relance à la rentrée après plusieurs interventions cet été, venue en octobre
Relance partenariat le 10/02/26, vienne sur istrib le 02/03 et le 17/03
Date dernier statut (tableau) : 4/11/2025 : envoi d''un mail pour leur proposer de venir en distribution
Contacts (texte d''origine) : Dino Haase - 07 78 22 77 90 / dino.haase@entourage.social'),
  ('FÉMINITÉS SANS ABRIS', 'association', 'National', 'a_relancer', null, 'Aide matérielle / hygiénique', 'Collecte de produits d''hygiène, soins, beauté', null, '[{"nom": "", "role": "", "email": "lyon@feminitesansabri.fr", "tel": ""}]', null, null, 'lyon@feminitesansabri.fr', 'Contact Avril 2025, pas de réponse depuis
Relance le 10/02/2026
Contacts (texte d''origine) : lyon@feminitesansabri.fr'),
  ('FilActions', 'association', 'Local', 'en_cours', null, 'Autres', 'Aller-vers fil d''attente senisbilisation public + stand info
Prévenir, former et sensibiliser aux violences faites aux femmes', 'venu 2 fois en 2026 ( le 27/04 et le 28/04)', '[{"nom": "", "role": "", "email": "eva.despesse@filactions.org", "tel": ""}, {"nom": "", "role": "", "email": "association@filactions.org", "tel": "04 78 30 63 50"}]', null, null, 'eva.despesse@filactions.org', '[ligne 77 du tableau : « FilActions »]
A recontacter en septembre pour qu''ils reviennent
Date dernier statut (tableau) : 03/07/2026
Contacts (texte d''origine) : eva.despesse@filactions.org

[ligne 20 du tableau : « FIL ACTIONS »]
mail envoyé le 10/02/2026 - RDV le 19/02 - Venue le 30/03 et une autre datele 28 mai 2026,
Contacts (texte d''origine) : 04 78 30 63 50 / association@filactions.org'),
  ('Fondation ARALIS', 'association', 'Local', 'a_contacter', null, 'Accès aux droits', 'Accompagner avec un suivi et accueillir et loger des personnes en difficultés (résidence social, HRA, pension de famille, hébérgement d''urgence)', null, '[]', null, null, null, null),
  ('Griffon', 'association', 'Local', 'a_contacter', null, 'Santé / Addiction', null, null, '[{"nom": "Antoine Mariani", "role": "Médiateur communautaire en santé sexuelle, Coordinateur", "email": "antoine.mariani@c2s-legriffon.fr", "tel": ""}]', 'Antoine Mariani', null, 'antoine.mariani@c2s-legriffon.fr', 'Contacts (texte d''origine) : Antoine Mariani, Médiateur communautaire en santé sexuelle - Coordinateur. antoine.mariani@c2s-legriffon.fr'),
  ('HCL', 'institution', 'Local', 'en_cours', null, 'Santé / Addiction', 'La permanence d’accès aux soins de santé facilite l’accès immédiat aux soins des personnes en situation de précarité et les accompagne dans les démarches de reconnaissance de leurs droits', null, '[{"nom": "", "role": "", "email": "mallorie.hayot@chu-lyon.fr", "tel": "04 72 11 03 94"}]', null, '04 72 11 03 94', 'mallorie.hayot@chu-lyon.fr', 'Traitent les personnes qui n''ont aucun accès au soins. Pas de droits ni de carte vit. Mail envoyé
Date dernier statut (tableau) : 11/06/2025
Contacts (texte d''origine) : 04 72 11 03 94 / mallorie.hayot@chu-lyon.fr'),
  ('HSE', 'association', 'Local', 'bientot', null, 'Logement', null, null, '[{"nom": "", "role": "", "email": "nc@hse-groupe.fr", "tel": ""}]', null, null, 'nc@hse-groupe.fr', 'Nous ont contacté, ont des propositions de co-living sur Lyon (et aussi Montpellier), ne pas hésiter à suivre les échanges de mail avec lui
Contacts (texte d''origine) : nc@hse-groupe.fr'),
  ('IMPACT', 'association', 'Local', 'a_relancer', null, 'Sport', 'Autodéfense pour femmes + prevention VSS', null, '[{"nom": "", "role": "", "email": "asso.impact@poivron.org", "tel": ""}]', null, null, 'asso.impact@poivron.org', 'Contact Avril 2025, pas de réponse depuis
Contacts (texte d''origine) : asso.impact@poivron.org'),
  ('IMPROSE''TOI', 'association', 'Local', 'venus_une_fois', null, 'Culture', 'organise des ateliers hebdomadaires d''éloquence et de théâtre d''improvisation pour étudiants', null, '[{"nom": "Nathan Freycon", "role": "président de l''asso", "email": "", "tel": "06 27 27 32 96"}]', 'Nathan Freycon', '06 27 27 32 96', null, 'A relancer pour présence prochainement ?
Contacts (texte d''origine) : Nathan Freycon, président de l''asso, 06.27.27.32.96'),
  ('INFOJEUNES (ancien lieu de distrib)', 'association', 'National', null, null, 'Autres', 'Parlent aux étudiant des ateliers etc.', null, '[]', null, null, null, null),
  ('LA CLOCHE', 'association', 'National', 'en_cours', 'informelle', 'Lien et mixité sociale', '- Prise de contact avec étudiants pour donner accès gratuit à un groupement laverie solidiaire', null, '[{"nom": "", "role": "", "email": "lyon@lacloche.org", "tel": ""}, {"nom": "", "role": "", "email": "baptiste.peycelon@lacloche.org", "tel": ""}]', null, null, 'lyon@lacloche.org', 'Font des atelier gratuit pour personne en précarité. Eux en lien juste pour la laverie : le service eau métropole finance cloche pour donner accès à des laveries. cloche paye la laverie pour nos passages. la cloche partenaria avec une laverie solidaire, 160 étudiant droit à 2 lavages par mois. renouvelé pour 2024 25. EN PAUSE ACTUELLEMENT
Contacts (texte d''origine) : lyon@lacloche.org baptiste.peycelon@lacloche.org'),
  ('LA CRAVATE SOLIDAIRE', 'association', 'National', 'bientot', null, 'Mentorat / Insertion / Egalité des chances', 'Nous avons pour objectif la lutte contre les discriminations à l''embauche, notamment celles liées à l''apparence physique. Notre mission, c’est avant tout de permettre à des candidats de réussir leurs entretiens dans les meilleures conditions. Ainsi, nous redonnons confiance à ceux qui en ont besoin en leur permettant de s’approprier les codes de l’entreprise grâce à une méthode concrète et innovante. Notre réseau d’associations agit aussi concrètement pour changer le regard et les pratiques des recruteurs.', null, '[{"nom": "Maryann BARBOUX", "role": "chargée de partenariat insertion", "email": "", "tel": "06 58 65 08 15"}]', 'Maryann BARBOUX', '06 58 65 08 15', null, 'appel tel le 19/02/2026
Contacts (texte d''origine) : Maryann BARBOUX, chargée de partenariat insertion, 06.58.65.08.15'),
  ('LE PARI SOLIDAIRE', 'association', 'National', 'en_cours', null, 'Lien et mixité sociale', 'Cohabitation integenerationelle', null, '[{"nom": "", "role": "", "email": "contact@leparisolidairelyon.org", "tel": "06 11 44 37 95"}]', null, '06 11 44 37 95', 'contact@leparisolidairelyon.org', 'Peuvent pas venir sur les distribs car équipe trop petite mais vont donner des flyers.
Date dernier statut (tableau) : 02/06/2025
Contacts (texte d''origine) : 06 11 44 37 95 contact@leparisolidairelyon.org'),
  ('Le Planning Familial', 'association', 'National', 'en_attente', null, 'Santé / Addiction', 'lieu d''écoute, d''information, d''accompagnement et de consultation médicale, conseillere conjugales, accès à l''avortement', null, '[]', null, null, null, 'Contacté le 10/07/25'),
  ('LE REFUGE', 'association', 'National', 'en_attente', null, 'Autres', '- Propose centre accueil et logement personne lbgt vécu violence.', null, '[{"nom": "", "role": "", "email": "lyon@le-refuge.org", "tel": ""}]', null, null, 'lyon@le-refuge.org', '(essayer de bosser contact perdu, asso lgbt) relance faite le 11/9 avec proposition de venue sur distrib
Date dernier statut (tableau) : 11/09/2025
Contacts (texte d''origine) : lyon@le-refuge.org'),
  ('Les escales solidaires', 'association', 'Local', 'venus_une_fois', 'informelle', 'Alimentation / environnement', 'Tiers-lieux participatifs ouverts à toutes et tous, animations gratuites

13/10/25 : présence sur distribution pour flyer dans la queue et parler de leurs repas partagés à moindre coût. On pu remplir toutes leurs places', 'venu en octobre 2025', '[{"nom": "Romane Bianchi", "role": "Responsable d''Escales Solidaires (Escale du 2, Escale du 9)", "email": "r.bianchi@habitat-humanisme.org", "tel": ""}, {"nom": "", "role": "Contact général", "email": "escalesolidaire@habitat-humanisme.org", "tel": ""}]', 'Romane Bianchi', null, 'r.bianchi@habitat-humanisme.org', '[ligne 60 du tableau : « Les escales solidaires »]
réunion le 11/03/26 - a suivre
Contacts (texte d''origine) : Romane Bianchi - (Responsable d’Escales Solidaires Escale du 2 – Escale du 9) r.bianchi@habitat-humanisme.org / escalesolidaire@habitat-humanisme.org

[ligne 33 du tableau : « LES ESCALES SOLIDAIRES »]
(vont nous mettre à dispo leur cuisine pour des ateliers). font des repas solidaire à petit prix (2euros le repas). Venu il y a 1 mois. en train de bosser dessus pour faire pareil que dans la meme idée que eloi spiner (video chef). 
Relance le 19/02/2026
Contacts (texte d''origine) : escalesolidaire@habitat-humanisme.org / 04.81.09.16.93

[ligne 49 du tableau : « Habitat et humanisme - Les escales solidaires »]
Atelier Reconditionnement/cuisine pour étudiant/bénévole ? Zone de stockage (frais,...) ?
Date dernier statut (tableau) : 23/02/2026'),
  ('LIGUE CONTRE LE CANCER', 'association', 'National', 'en_cours', null, 'Santé / Addiction', 'Font prévention autour des substances cancérigènes (tabac, alcool, canabis, soleil) et aussi HPV', 'à définir', '[{"nom": "Ysé Maigrot", "role": "Directrice", "email": "Yse.Maigrot@ligue-cancer.net", "tel": "04 78 24 14 74"}]', 'Ysé Maigrot', '04 78 24 14 74', 'Yse.Maigrot@ligue-cancer.net', 'RDV chez eux le 15 mai 2025, leurs services civiques devraient venir sur les distribs, doivent nous recontacter dans la semaine
Date dernier statut (tableau) : 15/05/2025
Contacts (texte d''origine) : Ysé Maigrot, directrice  / Yse.Maigrot@ligue-cancer.net / 04 78 24 14 74 / 06 42 36 08 38'),
  ('LIGUE DES DROITS DE L''HOMME', 'association', 'National', 'a_contacter', null, 'Accès aux droits', 'Permanences pour s''informer sur respect de ses droits', null, '[{"nom": "LDH 2e arrondissement", "role": "", "email": "lyonconfluences@ldh-france.org", "tel": "06 85 37 44 34"}, {"nom": "LDH 9e arrondissement", "role": "", "email": "lyon9@ldh-france.org", "tel": "06 30 08 51 57"}, {"nom": "LDH 6e arrondissement", "role": "", "email": "lyon36@ldh-france.org", "tel": ""}, {"nom": "LDH 8e arrondissement", "role": "", "email": "lyon8@ldh-france.org", "tel": "06 06 57 43 42"}]', 'LDH 2e arrondissement', '06 85 37 44 34', 'lyonconfluences@ldh-france.org', 'Contacts (texte d''origine) : Présents dans plusieurs arrondissements donc plusieurs contacts: / 2e arrdt lyonconfluences@ldh-france.org / 06 85 37 44 34 / 9e arrdt lyon9@ldh-france.org / 06 30 08 51 57 / 6e arrdt lyon36@ldh-france.org  / 8e arrdt lyon8@ldh-france.org / 06 06 57 43 42'),
  ('MAISON DU VÉLO LYON', 'association', 'Local', 'venus_une_fois', 'informelle', 'Sport', 'Propose programme Velo Egaux (déployé dans 20 villes en FR) pour avoir un vélo gratuitement, cours de vélo et ateler mécanique', 'à définir', '[{"nom": "Elodie de Rijcke", "role": "Chargée de coordination d''actions de formation vélo", "email": "elodie@maisonduvelolyon.org", "tel": "07 44 44 28 32"}]', 'Elodie de Rijcke', '07 44 44 28 32', 'elodie@maisonduvelolyon.org', 'Venue une fois en Avril 2025 mais ont trop de bénéficiaire du programme donc attendent avant de revenir
Contacts (texte d''origine) : Elodie de Rijcke, Chargée de coordination d''actions de formation vélo / 07 44 44 28 32. 04 72 00 23 57 / elodie@maisonduvelolyon.org'),
  ('MAS', 'association', 'Local', 'a_contacter', null, 'Accès aux droits', 'Accès aux droits, aide aux victimes, protection et insertion sociale personnes en situation de précarité et vulnérabilité, coordination parcours de soins (addiction, santé mentale, emprise, pathologie infectieuses)', null, '[{"nom": "", "role": "", "email": "infodroitsvictimes@mas-asso.fr", "tel": ""}]', null, null, 'infodroitsvictimes@mas-asso.fr', 'mail envoyé le 18/03/26
Date dernier statut (tableau) : 18/03/2026
Contacts (texte d''origine) : infodroitsvictimes@mas-asso.fr'),
  ('NIGHTLINE', 'association', 'National', 'en_cours', 'informelle', 'Santé mentale', '- Ils montrent leurs dispositif - Flyer avec centrale d’appel - Ils aiguillent sur ou aller en fonction de tes besoins - Sociabilisation et suivi', null, '[{"nom": "", "role": "", "email": "delphine.julienne@nightline.fr", "tel": ""}]', null, null, 'delphine.julienne@nightline.fr', 'ils viennent 4 fois par année. une fois par trimestre. Formation Nightline pour bénévoles en Avril 2025. relance mail 10/9 pour venue à la rentrée

Sont venus sur la distrib du 07 octobre 2025. Ont tenus un stand sur la santé mentale, bien marché. Potentielle formation sentinelle pour les bénévoles
Venu à la distrib du 16/03/26
Date dernier statut (tableau) : 07/10/2025
Contacts (texte d''origine) : delphine.julienne@nightline.fr'),
  ('PURPLE EFFECT', 'association', 'Local', 'venus_une_fois', null, 'Santé / Addiction', 'Purple Effect est une association de prévention et de médiation en milieu festif qui accompagne les personnes dans le besoin (VHSS et réassurance) et les organisateur·ices avant, pendant et après les événements.', null, '[{"nom": "Roxana Piatkowska-Wu", "role": "Présidente Purple Effect", "email": "", "tel": "06 77 31 46 57"}]', 'Roxana Piatkowska-Wu', '06 77 31 46 57', null, 'Contacts (texte d''origine) : Roxana Piatkowska-Wu, Présidente Purple Effect, 06.77.31.46.57'),
  ('RÈGLES ÉLEMENTAIRES', 'association', 'National', 'en_cours', null, 'Aide matérielle / hygiénique', 'Lutte contre la précarité menstruelle', null, '[{"nom": "", "role": "", "email": "lyon@regleselementaires.com", "tel": ""}]', null, null, 'lyon@regleselementaires.com', 'Nous recontactent s''ils peuvent nous donner des protections hygièniques
Contacts (texte d''origine) : lyon@regleselementaires.com'),
  ('SOLINUM', 'association', 'National', 'en_cours', null, 'Accès aux droits', 'Faire de l’accès à l’information un levier d’inclusion', null, '[{"nom": "", "role": "", "email": "aura@solinum.org", "tel": ""}]', null, null, 'aura@solinum.org', 'ont montré une fois le soliguide. récurence annuelle et ils viennent 2 fois. 
Recontacté le 10/03/26 (réunion le 24/03), vont me revenir sur la partinence de venir au village asso ou non car peu de repertoire sur Lyon sur le soliguide
Date dernier statut (tableau) : 28/05/2025
Contacts (texte d''origine) : aura@solinum.org'),
  ('SOS HOMOPHOBIE', 'association', 'National', 'termine', 'informelle', 'Accès aux droits', '- Prévention contre homophobie et discrimination genre sexuelle. - Présentation de leurs service : Accueil de jour pour personne ayant suivi violence etc… bossent avec avocats. permets aux étudiants de venir en parler pour trouver solution. et savoir comment réagir si tu le vois.', '1 x / an', '[{"nom": "", "role": "", "email": "sos-lyon@sos-homophobie.org", "tel": ""}]', null, null, 'sos-lyon@sos-homophobie.org', '(venu 2x en 2024 / 1 x en 2026). compliqué pour la récurrence car 100% bénévoles 
Les recontacter en 2027 pour venu sur disrib
Date dernier statut (tableau) : 03/07/2026
Contacts (texte d''origine) : sos-lyon@sos-homophobie.org'),
  ('Sport dans la ville', 'association', 'National', 'venus_une_fois', 'informelle', 'Santé / Addiction', 'Tenue de stand / participation à la distribution avec des jeunes qu''ils accompagnent / allez-vers les étudiants dans la fil d''attente', null, '[{"nom": "", "role": "Responsable Insertion Spécialisée (programme « Passe décisive »)", "email": "ebelgacem@sportdanslaville.com", "tel": ""}]', null, null, 'ebelgacem@sportdanslaville.com', 'Venu en distribution 1 fois en 2026, les recontacter en septembre pour qu''ils puissent revenir
Date dernier statut (tableau) : 18/05/2026
Contacts (texte d''origine) : ebelgacem@sportdanslaville.com - Responsable Insertion Spécialisée /  / Programme « Passe décisive »'),
  ('TIM & COLETTE', 'association', 'Local', 'a_relancer', null, 'Lien et mixité sociale', 'Cohabitation integenerationelle', null, '[{"nom": "", "role": "", "email": "contact@timetcolette.fr", "tel": "04 26 84 49 36"}]', null, '04 26 84 49 36', 'contact@timetcolette.fr', 'Prise de contact avril 2025 mais pas de réponse depuis
Date dernier statut (tableau) : 28/05/2025
Contacts (texte d''origine) : 04 26 84 49 36 / 06 81 14 82 65 / contact@timetcolette.fr'),
  ('UNISOAP', 'association', 'National', 'en_cours', null, 'Aide matérielle / hygiénique', 'Dons de savons.', null, '[]', null, null, null, null),
  ('VESTIBUS', 'association', 'Local', 'a_relancer', null, 'Aide matérielle / hygiénique', 'Collecte de vêtements, de chaussures, de couvertures et de produits d’hygiène', null, '[{"nom": "", "role": "", "email": "contact@vestibus.org", "tel": ""}]', null, null, 'contact@vestibus.org', 'Contact Avril 2025, pas de réponse depuis
Contacts (texte d''origine) : contact@vestibus.org'),
  ('Médecin du monde', 'association', 'National', 'en_cours', null, 'Santé / Addiction', 'Un centre d’accueil, de soins et d’orientation est un établissement ayant pour but de faciliter l’accès aux soins des personnes démunies', null, '[{"nom": "", "role": "", "email": "mf.lyon@medecinsdumonde.net", "tel": "04 72 92 49 01"}]', null, '04 72 92 49 01', 'mf.lyon@medecinsdumonde.net', 'Pas de réponse par tel. Mail envoyé
Date dernier statut (tableau) : 11/06/2025
Contacts (texte d''origine) : 04 72 92 49 01 / mf.lyon@medecinsdumonde.net'),
  ('Les petites cantines', 'association', 'National', 'a_contacter', null, 'Alimentation / environnement', null, null, '[]', null, null, null, 'En contact avec eux pour des ateliers cuisines - via Simon (contact perso)
Date dernier statut (tableau) : 23/02/2026'),
  ('CSAPA LYON', 'association', 'Local', 'termine', null, 'Santé / Addiction', null, null, '[{"nom": "", "role": "", "email": "csapa.lyon@addictions-france.org", "tel": ""}]', null, null, 'csapa.lyon@addictions-france.org', 'Mail envoyée le 18/03/26 - Ne peuvent pas intervenir actuellement
Date dernier statut (tableau) : 23/02/2026
Contacts (texte d''origine) : csapa.lyon@addictions-france.org'),
  ('Forum réfugiés', 'association', 'Local', 'a_contacter', null, 'Accès aux droits', null, null, '[]', null, null, null, 'A inviter dans le village asso - contacté le 10/03/26
Date dernier statut (tableau) : 23/02/2026'),
  ('Associations étudiantes de santé / bien-être', 'association', 'Local', 'a_contacter', null, 'Santé / Addiction', null, null, '[]', null, null, null, 'Date dernier statut (tableau) : 24/02/2026'),
  ('Les Restos du Coeur', 'association', 'National', 'a_contacter', null, 'Alimentation / environnement', null, null, '[]', null, null, null, 'Échange de pratiques et de savoir-faire, collectes d’invendus mutualisées, mutualisation des ressources matérielles, mobilisation et formation des bénévoles
Date dernier statut (tableau) : 23/02/2026'),
  ('Festival lyonnais : Nuits Sonores, nuits de fourvière, Lumière Festival,', 'association', 'Local', 'a_contacter', null, 'Culture', null, null, '[]', null, null, null, 'Places solidaires, récupération d''invendues
Date dernier statut (tableau) : 24/02/2026'),
  ('Restaurateurs lyonnais : Adrien Zedda, Mathieu Viannay,Christophe Roure,Christian Têtedoie,..', 'association', 'Local', 'a_contacter', null, 'Alimentation / environnement', null, null, '[]', null, null, null, 'Organisation d''évènement cuisine/recettes/présence lors d''une distrib/ proposition de places solidaires dans leurs restaurants
Date dernier statut (tableau) : 24/02/2026'),
  ('Foyer Notre-Dame-Des-Sans-Abris (Bric à brac)', 'association', 'Régional', 'a_contacter', null, 'Autres', null, null, '[]', null, null, null, 'Contact du directeur (paco), possible partenariat village associatif, vêtement, matériel,.../ Mise en commun logistique / sockage
Date dernier statut (tableau) : 24/02/2026'),
  ('kabubu', 'association', 'National', 'a_contacter', null, 'Sport', null, null, '[]', null, null, null, 'contacté le 10/03/26
Date dernier statut (tableau) : 24/02/2026'),
  ('Réseau croix rouge', 'association', 'National', 'a_contacter', null, 'Autres', null, null, '[]', null, null, null, 'Trés bon réseau pour collaborer avec une force de frappe conséquente. Le contact décideur s''apelle Christian Masson (christian.masson@croix-rouge.fr ; 06 64 01 29 19). Il est trés disponible et motivé pour nous rencontrer et construire ensemble. Ce sera intéréssant de reconfirmer l''''ensemble de leur force vive sur le territoire (RH, stockage, camion) + leur partenariat structurant actuel.
Date dernier statut (tableau) : 24/02/2026'),
  ('Secours pop', 'association', 'National', 'a_contacter', null, 'Autres', null, null, '[]', null, null, null, 'Partenariat pour le stockage de 48 palettes - en moyen termes car nous n''avons pas tenu nos engagements pour désengorger leur stockage - encore 20 palettes chez eux (en cours de transfère vers la croix rouge). Mais bon relationnel malgrés tout - nous ont bien aidé. Contact : zara.kaoura@spf69.org ; 06 99 89 79 28
Date dernier statut (tableau) : 24/02/2026'),
  ('CoReSS - Lyon Vallée du Rhône', 'association', 'Local', 'a_contacter', null, null, null, null, '[{"nom": "", "role": "", "email": "als@sidaweb.com", "tel": ""}]', null, null, 'als@sidaweb.com', 'Date dernier statut (tableau) : 19/03/2026
Contacts (texte d''origine) : als@sidaweb.com'),
  ('SOS racisme', 'association', 'National', 'a_contacter', null, 'Accès aux droits', null, null, '[{"nom": "Kyllian", "role": "", "email": "", "tel": "06 17 28 98 25"}]', 'Kyllian', '06 17 28 98 25', null, 'Date dernier statut (tableau) : 19/03/2026
Contacts (texte d''origine) : Kyllian - 06 17 28 98 25'),
  ('Entraide Pierre Valdo', 'association', 'National', 'a_contacter', null, 'Accès aux droits', null, null, '[]', null, null, null, 'Facilite l''intégration et l''accès aux droits (permis , logement, accès santé et santé mentale, accès à un compte bancaire ect) pour les personnes réfugiés ou étrangères.
Date dernier statut (tableau) : 23/03/2026'),
  ('Singa Lyon', 'association', 'Régional', 'a_contacter', null, 'Lien et mixité sociale', null, null, '[]', null, null, null, 'Facilite l''intégration des nouveaux arrivant à lyon autour d''atlelier divers
Date dernier statut (tableau) : 23/03/2026'),
  ('Coordination 69 Soins psychique et réinsertion', 'association', 'Régional', 'a_contacter', null, 'Santé mentale', null, null, '[]', null, null, null, 'Date dernier statut (tableau) : 23/03/2026'),
  ('ALSM', 'association', 'Régional', 'a_contacter', null, 'Santé mentale', null, null, '[]', null, null, null, 'Date dernier statut (tableau) : 23/03/2026'),
  ('CPAM', 'institution', 'Régional', 'en_cours', 'convention', 'Accès aux droits', 'Partenariat accès au droits et aux soins ; utilisation du portail espace partenaires', null, '[]', null, null, null, 'Convention signée en janvier 2025, quid des venues ?'),
  ('CROUS', 'institution', 'Régional', 'en_cours', 'informelle', 'Accès aux droits', null, null, '[{"nom": "Stéphanie Thomas", "role": "Directrice de la Vie Etudiante", "email": "Stephanie.THOMAS@crous-lyon.fr", "tel": ""}, {"nom": "Standard des services centraux", "role": "", "email": "", "tel": "04 72 80 17 70"}, {"nom": "", "role": "Direction adjointe", "email": "direction.adjointe@crous-lyon.fr", "tel": ""}, {"nom": "", "role": "Animation (adresse à privilégier)", "email": "animation@crous-lyon.fr", "tel": ""}]', 'Stéphanie Thomas', null, 'Stephanie.THOMAS@crous-lyon.fr', 'Pas de convention avec le CROUS de Lyon MAIS Mme Stéphanie Thomas s''est rendue à une de nos distributions pour la dernière fois le 11/04/2023

Mars 2023 : réunion avec le CROUS de Lyon 
Objectifs : 
→ Que le CROUS dirige les étudiants précaires vers Linkee (donner des flyers pour les accueils, les restaurants, QR code, lien pour faire connaître l’asso)
→ Donner la possibilité à des agents du CROUS de venir sur les distributions pour faire de l’accès au droit 
→ Possibilité que les agents du CROUS forment les bénévoles
→ Que Linkee renvoie les étudiants vers les services du CROUS (sur le logement notamment) 
→ Créer un dispositif en lien avec la CPAM à la rentrée ??. 

Nouvelle réunion 2024 : aller-vers commun
recontacté le 25/03/26 par mail à l''adresse etudiant.
Contacts (texte d''origine) : Stéphanie THOMAS - Directrice de la Vie Etudiante / Stephanie.THOMAS@crous-lyon.fr, / 04 72 80 17 70 - Numero service centraux - général /  / direction.adjointe@crous-lyon.fr / animation@crous-lyon.fr (adresse à privilégier)'),
  ('FREEVELO''V (métropole Grand Lyon)', 'institution', 'Local', 'bientot', 'informelle', 'Sport', '- Mettent à disposition vélos de récup, le temps de tes études. ramène 7 en camion. stand ou les etudiants pose leur questions pour s’inscrire. flyers.', '17/6/2025 - 29/9/2025 / 30/9/2025 et 21/10/25

nouvelles dates de venu: 
- Mardi 17 février 2026
- Mardi 10 mars 2026
- Mardi 21 avril 2026 Mardi 14 septembre 2026', '[{"nom": "Charlotte Miletto", "role": "Chargée de mission", "email": "charlotte.miletto@velogik.com", "tel": "06 68 43 92 52"}]', 'Charlotte Miletto', '06 68 43 92 52', 'charlotte.miletto@velogik.com', '(en lien avec la métropole) : équivalent des vélib de paris. métropole récurepre les velo cassser, les refabrique et les prete aux étudiants et jeunes actifs précaires. Sont venus en distrib en 2024 et recontact début mai + Vont venir le 17 juin et à la rentrée (29 et 30 septembre). Volonté de faire de la com entre Linkee et Free Velov sur insta notamment pour promouvoir les deux. 

vont revenir en Septembre 2026, nous contacte quand ils souhaient avoir des créneaux
Date dernier statut (tableau) : 03/07/2026
Contacts (texte d''origine) : Charlotte Miletto : Chargée de mission charlotte.miletto@velogik.com 06 68 43 92 52'),
  ('Mission locale lyon', 'institution', 'Local', 'en_cours', null, 'Mentorat / Insertion / Egalité des chances', 'contacté par mail le 18/03', null, '[{"nom": "", "role": "", "email": "siege@mllyon.org", "tel": ""}]', null, null, 'siege@mllyon.org', 'Date dernier statut (tableau) : 18/03/2026
Contacts (texte d''origine) : siege@mllyon.org'),
  ('Happytoque', 'association', null, null, null, null, null, null, '[]', null, null, null, 'Appli pour les étudiants, on pourrait partager l''info'),
  ('Mairie de Lyon (palais des gônes, epicierie des gones/appro)', 'institution', null, null, null, 'Autres', null, null, '[]', null, null, null, 'Cedric.SPERANDIO@mairie-lyon.fr = Responsable du service Solidarités - CCAS Ville de Lyon - Historique : livraison du campus de jeunes mineurs isolés au campus du chartreux (5000€ de subvention perçu) , chaque semaine jusqu''à fin février. Il serait intéréssant des les rencontrer et d''étuider un élargissement du partenariat , plusieurs pistes : mieux nous aiguiller sur l''ensemble des sites gérés (panier des gones, cuisines des gones etc.) mais aussi voir avec eux pour de la sous traitance de collecte (type chartreux) et négocier du stockage. RENDEZ VOUS IMPORTANT pour nos relations avec la ville - plutot pour l''équipe projet.
Date dernier statut (tableau) : 24/02/2026'),
  ('Union Etudiante', 'association', 'Local', 'en_cours', 'informelle', 'Accès aux droits', 'Stand d''information + com sur leur réseaux sociaux', 'Viennent peut-être le 22 septembre 2026', '[{"nom": "", "role": "", "email": "ue.lyon@union-etudiante.fr", "tel": ""}]', null, null, 'ue.lyon@union-etudiante.fr', 'Date dernier statut (tableau) : 03/07/2026
Contacts (texte d''origine) : ue.lyon@union-etudiante.fr'),
  ('Unef', 'association', 'Local', 'en_cours', 'informelle', 'Accès aux droits', 'Double distribution +stand + partage sur leurs réseaux sociaux', null, '[{"nom": "Tom", "role": "Président", "email": "lyon@unef.fr", "tel": "07 82 26 71 20"}]', 'Tom', '07 82 26 71 20', 'lyon@unef.fr', 'Mail + appel = attente de confirmation pour la date
Date dernier statut (tableau) : 09/07/2026
Contacts (texte d''origine) : tom président 07 82 26 71 20 lyon@unef.fr')
  ) as v(name, kind, ancrage, relation_status, relation_type, activity_type, distrib_actions, frequency, contacts, contact_name, contact_phone, contact_email, notes_raw)
 where not exists (select 1 from public.associations a where a.city_id = c.id and lower(btrim(a.name)) = lower(btrim(v.name)));

-- Contrôle : doit afficher le nombre de fiches importées (71 au premier passage, 0 si rejoué) puis le total de Lyon
select count(*) filter (where import_batch = 'lyon-tableau-village') as fiches_importees, count(*) as total_lyon
  from public.associations a join public.cities ct on ct.id = a.city_id where ct.name = 'Lyon';
