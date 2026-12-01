import type { SupabaseClient } from "@supabase/supabase-js";

// Shared by the partner fiche ("Mes documents"), the partner space, the beneficiary space and the manual volume entry.

export const DOC_ACCEPT = ".pdf,.xls,.xlsx,.csv,.png,.jpg,.jpeg,.gif,.webp,application/pdf,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,image/*";
export const DOC_MAX_BYTES = 15 * 1024 * 1024;

const ALLOWED_EXT = ["pdf", "xls", "xlsx", "csv", "png", "jpg", "jpeg", "gif", "webp"];
export const isAllowedDoc = (name: string) => ALLOWED_EXT.includes((name.split(".").pop() || "").toLowerCase());

export type DocRow = { id: string; partner_id: string | null; beneficiary_id: string | null; name: string; storage_path: string; size_bytes: number | null; created_at: string; source: "admin" | "partenaire" | "beneficiaire"; collecte_id: string | null; category: "photo_collecte" | "fichier_arret" | null; team_only: boolean; bucket: string; doc_date: string | null; don_amount?: number | string | null };
export const DOC_SELECT = "*" // toutes les colonnes : fonctionne aussi tant que la migration 075 (category, team_only, bucket, doc_date) n'est pas passée;

export const fmtSize = (b: number | null) => (b == null ? "" : b < 1024 ? `${b} o` : b < 1024 * 1024 ? `${Math.round(b / 1024)} Ko` : `${(b / 1024 / 1024).toFixed(1)} Mo`);

/** Uploads one file to the private "documents" bucket and records it, for a partner OR a beneficiary (exactly
 * one of the two ids). Throws with a readable message.
 * `donAmount` + `docDate` : le fichier est un « justificatif de don » (montant en € et date de collecte obligatoires, migration 092) :
 * c'est lui qui déclenche la demande de Cerfa. */
export async function uploadDocument(
  supabase: SupabaseClient,
  opts: { partnerId?: string; beneficiaryId?: string; file: File; source: "admin" | "partenaire" | "beneficiaire"; userId: string | null; collecteId?: string | null; docDate?: string | null; donAmount?: number | null },
): Promise<DocRow> {
  const { partnerId, beneficiaryId, file, source, userId, collecteId, docDate, donAmount } = opts;
  if (donAmount != null && (!(donAmount > 0) || !docDate)) throw new Error(`${file.name} : un justificatif de don demande une date de collecte et un montant.`);
  const ownerId = partnerId || beneficiaryId;
  if (!ownerId) throw new Error("Aucun partenaire ni bénéficiaire associé.");
  if (!isAllowedDoc(file.name)) throw new Error(`${file.name} : format non accepté (PDF, Excel, CSV ou image).`);
  if (file.size > DOC_MAX_BYTES) throw new Error(`${file.name} : fichier trop lourd (15 Mo maximum).`);
  const safe = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = `${ownerId}/${Date.now()}-${safe}`;
  const up = await supabase.storage.from("documents").upload(path, file, { contentType: file.type || undefined });
  if (up.error) throw new Error(`${file.name} : ${up.error.message}`);
  const { data, error } = await supabase
    .from("documents")
    .insert({ partner_id: partnerId ?? null, beneficiary_id: beneficiaryId ?? null, name: file.name, storage_path: path, size_bytes: file.size, uploaded_by: userId, source, collecte_id: collecteId ?? null, ...(donAmount != null ? { doc_date: docDate, don_amount: Math.round(donAmount * 100) / 100 } : {}) })
    .select(DOC_SELECT)
    .single();
  if (error || !data) throw new Error(`${file.name} : ${error?.message ?? "erreur"} (la migration 030 est-elle passée ?)`);
  return data as DocRow;
}

/** `bucket` : "documents" par défaut ; les photos de collecte et fichiers d'arrêt rangés dans les documents restent dans "collecte-photos". */
export async function openDocument(supabase: SupabaseClient, path: string, bucket = "documents") {
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 120);
  if (error || !data) throw new Error(error?.message ?? "Ouverture impossible");
  window.open(data.signedUrl, "_blank", "noopener");
}
