"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { VALUE_ALERT_DELAY_DAYS, loadPartnerPendingValues, type PendingValue } from "@/lib/valeursAConfirmer";

const fmtDay = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const inputCls = "w-[96px] rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-right text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

/** Les collectes à valeur à confirmer d'un partenaire : chargées une fois (pastille de la fiche) puis partagées avec le volet. */
export function usePartnerPendingValues(partnerId: string | null) {
  const supabase = useMemo(() => createClient(), []);
  const [rows, setRows] = useState<PendingValue[]>([]);
  const [loading, setLoading] = useState(!!partnerId);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!partnerId) {
      setRows([]);
      setLoading(false);
      return;
    }
    const r = await loadPartnerPendingValues(supabase, partnerId);
    setRows(r.rows);
    setError(r.error);
    setLoading(false);
  }, [supabase, partnerId]);
  useEffect(() => {
    setLoading(!!partnerId);
    void reload();
  }, [partnerId, reload]);
  return { rows, loading, error, reload };
}

/** Volet « Valeurs à confirmer » de la fiche partenaire : l'antenne va chercher la valeur auprès du partenaire (BL, facture…) puis la saisit ici.
 * La valeur va dans collectes.don_value (elle prime sur la grille) ; un justificatif de don relié à la collecte (onglet Documents) la remplit aussi. */
export default function PartnerValeursAConfirmer({ rows, loading, error, readOnly, onSaved }: { rows: PendingValue[]; loading: boolean; error: string | null; readOnly: boolean; onSaved: () => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const late = rows.filter((r) => r.overdue).length;

  async function save(id: string) {
    const n = parseFloat((vals[id] ?? "").replace(",", "."));
    if (!Number.isFinite(n) || n < 0) return setErr("Indique un montant en euros (0 ou plus).");
    setBusy(id);
    setErr(null);
    const { error: e } = await supabase.from("collectes").update({ don_value: Math.round(n * 100) / 100 }).eq("id", id);
    setBusy(null);
    if (e) return setErr("Valeur non enregistrée : " + e.message);
    setVals((v) => ({ ...v, [id]: "" }));
    onSaved();
  }

  return (
    <div>
      <div className="mb-3 rounded-xl border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-[12px] leading-[1.5] text-[var(--slate)]">
        Collectes <strong className="text-[var(--navy)]">réalisées</strong> dont la valeur du don n&apos;est pas confirmée : elles ne sont pas comptées dans le Cerfa. Demande le bon de livraison ou la facture au partenaire, puis saisis la valeur ici (ou relie le justificatif depuis « Documents »).
        {" "}Après {VALUE_ALERT_DELAY_DAYS} jours sans valeur, le Responsable d&apos;antenne est prévenu par une notification — le partenaire ne reçoit aucun mail.
      </div>
      {(error || err) && <div className="mb-3 rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--critical)]">{err ?? error}</div>}
      {loading ? (
        <p className="text-[13px] text-[var(--slate)]">Chargement…</p>
      ) : rows.length === 0 ? (
        <div className="rounded-xl bg-[var(--good-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--good)]">✓ Toutes les collectes réalisées de ce partenaire ont une valeur du don.</div>
      ) : (
        <>
          <p className="mb-2 text-[12.5px] font-bold text-[#92400e]">
            {rows.length} collecte{rows.length > 1 ? "s" : ""} à confirmer{late > 0 ? ` · dont ${late} depuis plus de ${VALUE_ALERT_DELAY_DAYS} jours` : ""}
          </p>
          <div className="flex flex-col gap-1.5">
            {rows.map((r) => (
              <div key={r.id} className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 ${r.overdue ? "border-[#f59e0b] bg-[#fff7e6]" : "border-[var(--border)] bg-[var(--card)]"}`}>
                <span className="min-w-0 flex-1 basis-[200px] text-[12.5px] font-semibold text-[var(--navy)]">
                  {fmtDay(r.date)}
                  <span className="block text-[11.5px] font-medium text-[var(--slate)]">
                    {r.kg > 0 ? `${r.kg} kg collectés` : "Poids non renseigné"} · {r.mode === "bl" ? "valeur à saisir (BL / facture)" : "produit sans prix dans la grille"}
                  </span>
                </span>
                <span className="rounded-[40px] px-2.5 py-0.5 text-[11px] font-bold" style={r.overdue ? { background: "#fde7c2", color: "#92400e" } : { background: "var(--track)", color: "var(--slate)" }}>
                  {r.overdue ? `À relancer · il y a ${r.daysAgo} j` : r.daysAgo === 0 ? "Aujourd'hui" : `Il y a ${r.daysAgo} j`}
                </span>
                {!readOnly && (
                  <>
                    <input value={vals[r.id] ?? ""} onChange={(e) => setVals((v) => ({ ...v, [r.id]: e.target.value }))} inputMode="decimal" placeholder="€" aria-label={`Valeur du don du ${fmtDay(r.date)}`} className={inputCls} />
                    <button type="button" disabled={busy === r.id || !(vals[r.id] ?? "").trim()} onClick={() => save(r.id)} className="rounded-[40px] bg-[var(--navy-deep)] px-3.5 py-1.5 font-display text-[12px] font-bold text-[var(--panel-fg)] disabled:opacity-40">
                      {busy === r.id ? "…" : "Enregistrer"}
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
