-- Linkee — migration 099 : supprimer une demande de Cerfa et ses documents (Comptabilité / Superadmin)
-- À exécuter dans Supabase → SQL Editor → Run (rejouable sans risque). Nécessite les migrations 044, 064 et 094.
--
-- Supprime DÉFINITIVEMENT : la demande, ses justificatifs / documents joints, les déclarations du lien qui y sont comptées,
-- l'historique de ses envois de mail. Le fichier du Cerfa émis et les fichiers des documents sont à effacer du stockage
-- par l'appli, juste après (la fonction renvoie leurs chemins).
-- Les documents sont supprimés AVEC la demande : sinon l'appli recréerait la demande le lendemain matin.

create or replace function public.delete_cerfa_request(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.cerfa_requests%rowtype; v_docs jsonb; v_ids uuid[]; v_decl uuid[];
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  if public.real_role() not in ('comptabilite', 'admin_principal') then raise exception 'Accès refusé.'; end if;
  select * into r from public.cerfa_requests where id = p_id for update;
  if not found then raise exception 'Demande introuvable.'; end if;

  select coalesce(array_agg(document_id), '{}'::uuid[]) into v_ids from public.cerfa_request_documents where request_id = p_id;
  select coalesce(jsonb_agg(jsonb_build_object('bucket', coalesce(d.bucket, 'documents'), 'path', d.storage_path)), '[]'::jsonb)
    into v_docs from public.documents d where d.id = any(v_ids);
  select coalesce(array_agg(declaration_id), '{}'::uuid[]) into v_decl from public.cerfa_request_declarations where request_id = p_id;

  delete from public.cerfa_mails where request_id = p_id;
  delete from public.cerfa_requests where id = p_id;            -- emporte ses liens vers documents / déclarations / collectes
  delete from public.documents where id = any(v_ids);          -- plus dans une demande active : la suppression est permise
  delete from public.partner_declarations where id = any(v_decl);

  return jsonb_build_object('documents', v_docs, 'cerfa_path', r.cerfa_path);
end $$;
revoke all on function public.delete_cerfa_request(uuid) from public;
grant execute on function public.delete_cerfa_request(uuid) to authenticated;

select 'ok' as resultat;
