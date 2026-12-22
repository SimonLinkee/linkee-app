// Reçus du générateur (migrations 126 et 127) : lecture, PDF, validation, annulation. Partagé par la page du générateur
// et la fiche partenaire. Réservé à la Comptabilité et au Superadmin (les règles de la base l'imposent).
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildCerfaPdf, type ReceiptData } from "@/lib/cerfaPdf";
import type { CerfaStatus } from "@/lib/cerfa";

const TEMPLATE_URL = "/modeles/cerfa-16216.pdf";
export const SIGNATURE_PATH = "modele/signature.png"; // coffre privé « cerfa » : lisible par la Comptabilité et le Superadmin seulement
const draftPath = (number: string) => `generateur/${number}.pdf`; // invisible du partenaire tant que le reçu n'est pas validé

type Rel<T> = T | T[] | null | undefined;
const one = <T,>(v: Rel<T>): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

export type Receipt = {
  id: string; number: string; issued_on: string; donor_name: string; legal_form: string; siren: string; addr_number: string; addr_street: string;
  postal_code: string; city: string; amount: number; kg: number | null; description: string; date_from: string; date_to: string | null;
  status: "emis" | "annule"; cancel_reason: string | null;
  partner_id?: string | null; request_id?: string | null;
  cerfa_requests?: Rel<{ status: CerfaStatus }>;
  partners?: Rel<{ name: string; fiche: Record<string, unknown> | null }>;
  sentTo?: string | null; // dernier envoi réussi par mail
};

export type ReceiptState = "annule" | "libre" | "a_valider" | "valide" | "envoye";
export const receiptState = (r: Receipt): ReceiptState => {
  if (r.status === "annule") return "annule";
  const q = one(r.cerfa_requests);
  if (!q) return "libre";
  if (q.status === "generee") return "a_valider";
  return r.sentTo ? "envoye" : "valide";
};
export const RECEIPT_STATE: Record<ReceiptState, { label: string; bg: string; fg: string }> = {
  libre: { label: "Hors partenaire", bg: "var(--track)", fg: "var(--slate)" },
  a_valider: { label: "À valider", bg: "var(--warn-bg)", fg: "var(--warn)" },
  valide: { label: "Validé, pas envoyé", bg: "rgba(42,120,214,.16)", fg: "#2a78d6" },
  envoye: { label: "Envoyé", bg: "var(--good-bg)", fg: "var(--good)" },
  annule: { label: "Annulé", bg: "var(--critical-bg)", fg: "var(--critical)" },
};
export const partnerOf = (r: Receipt) => one(r.partners);

/** Les reçus, du plus récent au plus ancien. `missing` : la migration qui manque encore (126 ou 127). */
export async function loadReceipts(supabase: SupabaseClient, partnerId?: string): Promise<{ receipts: Receipt[]; missing: 126 | 127 | null; error: string | null }> {
  let q = supabase.from("cerfa_receipts").select("*,cerfa_requests(status),partners(name,fiche)").order("number", { ascending: false }).limit(1000);
  if (partnerId) q = q.eq("partner_id", partnerId);
  const full = await q;
  let rows = (full.data ?? []) as unknown as Receipt[];
  if (full.error) {
    // avant la migration 127 : ni partenaire ni fiche de validation
    const basic = await supabase.from("cerfa_receipts").select("*").order("number", { ascending: false }).limit(1000);
    if (basic.error) {
      const absent = basic.error.code === "PGRST205" || basic.error.code === "42P01";
      return { receipts: [], missing: absent ? 126 : null, error: absent ? null : basic.error.message };
    }
    return { receipts: partnerId ? [] : ((basic.data ?? []) as Receipt[]), missing: 127, error: null };
  }
  const ids = rows.map((r) => r.request_id).filter((x): x is string => !!x);
  if (ids.length) {
    const { data } = await supabase.from("cerfa_mails").select("request_id,to_email").eq("status", "envoye").in("request_id", ids).order("sent_at", { ascending: true });
    const sent = new Map((data ?? []).map((m) => [m.request_id as string, m.to_email as string]));
    rows = rows.map((r) => ({ ...r, sentTo: r.request_id ? (sent.get(r.request_id) ?? null) : null }));
  }
  return { receipts: rows, missing: null, error: null };
}

export const receiptData = (r: Receipt): ReceiptData => ({
  number: r.number, donorName: r.donor_name, legalForm: r.legal_form, siren: r.siren, addrNumber: r.addr_number, addrStreet: r.addr_street,
  postalCode: r.postal_code, city: r.city, amount: Number(r.amount), kg: r.kg == null ? null : Number(r.kg), description: r.description,
  dateFrom: r.date_from, dateTo: r.date_to, signedOn: r.issued_on,
});

export async function loadSignature(supabase: SupabaseClient): Promise<Blob | null> {
  const { data } = await supabase.storage.from("cerfa").download(SIGNATURE_PATH);
  return data ?? null;
}

export async function makeReceiptPdf(supabase: SupabaseClient, data: ReceiptData, stamp?: string): Promise<Blob> {
  const signature = await loadSignature(supabase);
  if (!signature) throw new Error("La signature n'est pas encore déposée (page du générateur).");
  const res = await fetch(TEMPLATE_URL);
  if (!res.ok) throw new Error("Le formulaire vierge ne se charge pas.");
  const bytes = await buildCerfaPdf(await res.arrayBuffer(), await signature.arrayBuffer(), data, { stamp });
  return new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
}

export const archiveReceipt = (supabase: SupabaseClient, number: string, file: Blob) => supabase.storage.from("cerfa").upload(draftPath(number), file, { contentType: "application/pdf" });

/** Le PDF d'un reçu : celui archivé, ou refait à partir des informations enregistrées s'il manque. */
export async function receiptFile(supabase: SupabaseClient, r: Receipt): Promise<Blob> {
  if (r.status === "annule") return makeReceiptPdf(supabase, receiptData(r), "ANNULÉ");
  const stored = await supabase.storage.from("cerfa").download(draftPath(r.number));
  if (stored.data) return stored.data;
  const file = await makeReceiptPdf(supabase, receiptData(r));
  await archiveReceipt(supabase, r.number, file);
  return file;
}

export const receiptFileName = (number: string, name: string) =>
  `Cerfa_N${number}_Linkee_${name.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}.pdf`;

export function saveFile(file: Blob, filename: string) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** Valide un reçu « à valider » : le PDF rejoint le dossier du partenaire, qui le retrouve dans « Mes Cerfa ». */
export async function validateReceipt(supabase: SupabaseClient, r: Receipt) {
  if (!r.partner_id || !r.request_id) throw new Error("Ce reçu n'est rattaché à aucun partenaire.");
  const name = receiptFileName(r.number, r.donor_name);
  const path = `${r.partner_id}/${r.request_id}-${name}`;
  const up = await supabase.storage.from("cerfa").upload(path, await receiptFile(supabase, r), { contentType: "application/pdf", upsert: true });
  if (up.error) throw new Error("Le fichier n'a pas pu être rangé chez le partenaire : " + up.error.message);
  const { error } = await supabase.rpc("validate_cerfa_receipt", { p_id: r.id, p_path: path, p_name: name });
  if (error) {
    await supabase.storage.from("cerfa").remove([path]);
    throw new Error(error.message);
  }
}
