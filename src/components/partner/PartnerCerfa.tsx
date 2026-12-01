"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import PartnerDocuments from "@/components/partner/PartnerDocuments";
import {
  CERFA_REQUEST_SELECT,
  CERFA_REQUEST_SELECT_087,
  CERFA_REQUEST_SELECT_BASE,
  CERFA_STATUS_LABEL,
  CERFA_STATUS_STYLE,
  cerfaDocNames,
  fmtEuro,
  openCerfa,
  type CerfaRequestRow,
  type CerfaStatus,
} from "@/lib/cerfa";

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });

/** Onglet "Mes documents" d'un partenaire : le bloc "Mes Cerfa" (historique des reçus fiscaux) au-dessus du porte-documents.
 * Le partenaire n'a plus de demande à faire : il dépose un justificatif de don (date de collecte + montant) et la demande
 * de Cerfa est préparée automatiquement ; un Cerfa émis ne peut que se télécharger. */
export default function PartnerCerfa({ partnerId, bakery = false }: { partnerId: string; bakery?: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const [requests, setRequests] = useState<CerfaRequestRow[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const fetchRequests = async () => {
    const r = await supabase.from("cerfa_requests").select(CERFA_REQUEST_SELECT).eq("partner_id", partnerId).order("created_at", { ascending: false });
    if (!r.error) return r;
    const r2 = await supabase.from("cerfa_requests").select(CERFA_REQUEST_SELECT_087).eq("partner_id", partnerId).order("created_at", { ascending: false }); // avant la migration 094
    if (!r2.error) return r2;
    return await supabase.from("cerfa_requests").select(CERFA_REQUEST_SELECT_BASE).eq("partner_id", partnerId).order("created_at", { ascending: false }); // avant la migration 087
  };
  function apply({ data, error }: Awaited<ReturnType<typeof fetchRequests>>) {
    if (error) return setMsg({ ok: false, text: "Chargement des demandes impossible : " + error.message + " (la migration 044 est-elle passée ?)" });
    setRequests((data ?? []) as unknown as CerfaRequestRow[]);
  }
  useEffect(() => {
    fetchRequests().then(apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerId]);

  // un document pris dans une demande non refusée est verrouillé ("En demande" / "Cerfa émis") ; un document d'une demande refusée est signalé
  const { locked, refused } = useMemo(() => {
    const lockedMap: Record<string, CerfaStatus> = {};
    const refusedIds: string[] = [];
    for (const r of requests) for (const d of r.cerfa_request_documents ?? []) {
      if (d.active) lockedMap[d.document_id] = r.status;
      else if (r.status === "refusee") refusedIds.push(d.document_id);
    }
    return { locked: lockedMap, refused: refusedIds };
  }, [requests]);

  return (
    <div>
      <div className="mb-4 rounded-[18px] border border-[var(--border)] bg-[var(--card)] px-[22px] py-5 shadow-[var(--shadow)]">
        <h3 className="mb-[3px] font-display text-base font-extrabold">Mes Cerfa</h3>
        <p className="mb-3.5 text-[11.5px] leading-[1.5] text-[var(--slate)]">
          {bakery
            ? "Votre reçu fiscal (Cerfa) est préparé automatiquement à partir de vos collectes : vous n'avez aucune démarche à faire."
            : "Votre reçu fiscal (Cerfa) est préparé automatiquement : déposez simplement vos justificatifs de don ci-dessous, avec la date de la collecte et le montant du document. Vous n'avez rien d'autre à faire."}
        </p>

        {msg && (
          <div className={`mt-3 rounded-xl px-3.5 py-2.5 text-[12.5px] font-semibold ${msg.ok ? "bg-[var(--good-bg)] text-[var(--good)]" : "bg-[var(--critical-bg)] text-[var(--critical)]"}`}>{msg.text}</div>
        )}

        <h4 className="mt-5 mb-2 font-display text-[13.5px] font-extrabold">Historique de mes demandes</h4>
        {requests.length === 0 ? (
          <p className="text-[11.5px] text-[var(--slate)]">Aucune demande pour l&apos;instant.</p>
        ) : (
          <div className="flex flex-col gap-2.5">
            {requests.map((r) => {
              const st = CERFA_STATUS_STYLE[r.status];
              const names = cerfaDocNames(r);
              return (
                <div key={r.id} className="rounded-xl border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-[13px] font-bold text-[var(--navy)]">{fmtEuro(r.total_value)}</span>
                    <span className="text-[11.5px] text-[var(--slate)]">{r.auto && r.period_start && r.period_end ? r.period_start === r.period_end ? `préparé automatiquement · collecte du ${new Date(r.period_start + "T12:00:00").toLocaleDateString("fr-FR")}` : `préparé automatiquement · du ${new Date(r.period_start + "T12:00:00").toLocaleDateString("fr-FR")} au ${new Date(r.period_end + "T12:00:00").toLocaleDateString("fr-FR")}` : `demandé le ${fmtDay(r.created_at)}`}</span>
                    <span className="flex-1" />
                    <span className="rounded-[40px] px-2.5 py-1 text-[10.5px] font-bold uppercase" style={{ background: st.bg, color: st.fg }}>{CERFA_STATUS_LABEL[r.status]}</span>
                  </div>
                  {names.length === 0 && (r.cerfa_request_declarations ?? []).length === 0 && r.auto ? (
                    <div className="mt-1 text-[11.5px] text-[var(--slate)]">Calculé à partir de vos collectes de la période, validées par Linkee.</div>
                  ) : (
                    <div className="mt-1 truncate text-[11.5px] text-[var(--slate)]" title={names.join(", ")}>
                      {names.length > 0 && <>{names.length} document{names.length > 1 ? "s" : ""} : {names.join(", ")}</>}
                      {names.length > 0 && (r.cerfa_request_declarations ?? []).length > 0 && " · "}
                      {(r.cerfa_request_declarations ?? []).length > 0 && <>{(r.cerfa_request_declarations ?? []).length} déclaration{(r.cerfa_request_declarations ?? []).length > 1 ? "s" : ""} faite{(r.cerfa_request_declarations ?? []).length > 1 ? "s" : ""} par le lien</>}
                    </div>
                  )}
                  {r.status === "refusee" && (
                    <div className="mt-2 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12px] text-[var(--critical)]">
                      <strong>Motif du refus :</strong> {r.refusal_comment}
                      <div className="mt-0.5 text-[11px] opacity-80">Votre antenne va vous contacter pour régler ce point avec vous.</div>
                    </div>
                  )}
                  {r.status === "emise" && r.cerfa_path && (
                    <button
                      type="button"
                      onClick={() => openCerfa(supabase, r.cerfa_path!).catch((e) => setMsg({ ok: false, text: (e as Error).message }))}
                      className="mt-2 rounded-[40px] border-[1.5px] border-[var(--good)] px-3.5 py-1.5 text-[12px] font-bold text-[var(--good)] hover:bg-[var(--good-bg)]"
                    >
                      Télécharger le Cerfa{r.cerfa_name ? ` (${r.cerfa_name})` : ""}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <PartnerDocuments partnerId={partnerId} role="partenaire" donEnabled={!bakery} cerfa={{ locked, refused, onChanged: () => fetchRequests().then(apply) }} />
    </div>
  );
}
