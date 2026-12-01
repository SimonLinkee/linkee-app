-- Linkee — migration 093 : alertes « Cerfa en retard » adaptées aux justificatifs de don
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite la migration 092 (et 045).
--
-- Avant : on alertait quand un partenaire avait des documents (n'importe lesquels) sans demande de Cerfa après sa période.
-- Maintenant les demandes se créent toutes seules ; seuls les JUSTIFICATIFS DE DON (montant renseigné) comptent, et on alerte quand
-- l'un d'eux est resté sans demande plus de 15 jours après la fin de SA période (jour de la collecte en « ponctuel », fin du mois /
-- trimestre / de l'année sinon, annuelle par défaut). Causes possibles : collecte jamais validée, date du justificatif fausse,
-- ou demande refusée à régler avec le partenaire. Les boulangeries (barème, pas de justificatifs) ne sont pas concernées.
-- Même forme de résultat qu'avant : l'écran Cerfa et l'envoi des alertes (run_cerfa_alerts) continuent de fonctionner.

create or replace function public._cerfa_late()
returns table(partner_id uuid, partner_name text, city_id uuid, frequency text, period_start date, period_end date, due_date date, doc_count integer)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.city_id, fr.freq, min(d.doc_date), max(f.pe), max(f.pe) + 15, count(*)::int
    from public.partners p
    join public.documents d on d.partner_id = p.id
   cross join lateral (select public.cerfa_freq_of(p.fiche, p.category) as freq) fr
   cross join lateral (
     select case fr.freq
              when 'ponctuel' then d.doc_date
              when 'mensuel' then (date_trunc('month', d.doc_date::timestamp) + interval '1 month')::date - 1
              when 'trimestriel' then (date_trunc('quarter', d.doc_date::timestamp) + interval '3 months')::date - 1
              else (date_trunc('year', d.doc_date::timestamp) + interval '1 year')::date - 1
            end as pe
   ) f
   where p.deleted_at is null and p.active and coalesce(p.category, '') !~* 'boulang'
     and d.don_amount is not null and not d.team_only
     and f.pe + 15 <= current_date
     and not exists (select 1 from public.cerfa_request_documents x where x.document_id = d.id)
   group by p.id, p.name, p.city_id, fr.freq
$$;
revoke all on function public._cerfa_late() from public;

create or replace function public.run_cerfa_alerts() returns integer
language plpgsql security definer set search_path = public as $$
declare l record; u uuid; v_key text; v_sent int := 0;
begin
  for l in select * from public._cerfa_late() loop
    v_key := 'cerfa-late:' || l.partner_id || ':' || l.period_start;
    for u in select id from public.profiles where active and role = 'comptabilite' loop
      if not exists (select 1 from public.notifications where user_id = u and key = v_key) then
        perform public.notify(u, l.city_id, 'cerfa', 'Cerfa en retard : ' || l.partner_name,
          l.doc_count || ' justificatif(s) de don sans demande de Cerfa depuis plus de 15 jours (collecte à valider, date à vérifier ou demande refusée).', '/comptabilite', v_key);
        v_sent := v_sent + 1;
      end if;
    end loop;
  end loop;
  return v_sent;
end $$;
revoke all on function public.run_cerfa_alerts() from public;
grant execute on function public.run_cerfa_alerts() to service_role;

select 'ok' as resultat;
