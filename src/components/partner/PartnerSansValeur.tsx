"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Summary } from "@/lib/stats";
// mêmes catégories que la déclaration de don du lien partenaire (partnerLink.ts est réservé au serveur)
const DECLARE_DENREES = ["Secs", "Fruits et légumes", "Produits frais", "Plats préparés", "Boulangerie", "Bacs gastronomiques alimentaires", "Autres"];

const fmtDay = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const inputCls = "rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

/** Collectes réalisées sans valeur du don : le partenaire déclare la valeur sur la ligne même et, si le poids n'est pas encore
 * enregistré, le renseigne aussi. L'écriture passe par la fonction partner_declare_collecte (migration 114). */
export default function PartnerSansValeur({ rows, onDone }: { rows: Summary["sansValeurRows"]; onDone: (id: string, p: { value?: number; kg?: number; denree?: string }) => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [val, setVal] = useState<Record<string, string>>({});
  const [kg, setKg] = useState<Record<string, string>>({});
  const [denree, setDenree] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const num = (v: string | undefined) => parseFloat((v ?? "").replace(",", "."));

  async function save(id: string, needsKg: boolean) {
    setErr(null);
    const v = (val[id] ?? "").trim() !== "" ? num(val[id]) : null;
    const k = needsKg && (kg[id] ?? "").trim() !== "" ? num(kg[id]) : null;
    if (v == null && k == null) return setErr("Indiquez la valeur du don, ou le poids si vous le connaissez.");
    if (v != null && !(v >= 0)) return setErr("La valeur du don doit être un montant en euros (0 ou plus).");
    if (k != null && !(k > 0)) return setErr("Le poids doit être supérieur à 0 kg.");
    setBusy(id);
    const d = denree[id] || "Autres";
    const { error } = await supabase.rpc("partner_declare_collecte", { p_collecte: id, p_value: v, p_kg: k, p_denree: d });
    setBusy(null);
    if (error) return setErr(error.message);
    setVal((x) => ({ ...x, [id]: "" }));
    setKg((x) => ({ ...x, [id]: "" }));
    onDone(id, { ...(v != null ? { value: v } : {}), ...(k != null ? { kg: k, denree: d } : {}) });
  }

  if (rows.length === 0) {
    return <div className="rounded-xl bg-[var(--good-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--good)]">✓ Toutes vos collectes réalisées sur la période ont une valeur du don.</div>;
  }
  return (
    <div className="flex flex-col gap-2">
      {err && <div className="rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--critical)]">{err}</div>}
      {rows.map((r) => {
        const needsKg = !(r.kg > 0);
        return (
          <div key={r.id} className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--card)] px-3.5 py-2.5">
            <span className="min-w-0 flex-1 basis-[190px] text-[13px] font-bold text-[var(--navy)]">
              {fmtDay(r.date)}
              <span className="block text-[11.5px] font-medium text-[var(--slate)]">{needsKg ? "Poids non renseigné" : `${r.kg} kg collectés`}</span>
            </span>
            {needsKg && (
              <>
                <select value={denree[r.id] ?? "Autres"} onChange={(e) => setDenree((x) => ({ ...x, [r.id]: e.target.value }))} aria-label="Type de denrée" className={`${inputCls} max-w-[170px]`}>
                  {DECLARE_DENREES.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
                <span className="flex items-center gap-1 text-[12px] font-semibold text-[var(--slate)]">
                  <input value={kg[r.id] ?? ""} onChange={(e) => setKg((x) => ({ ...x, [r.id]: e.target.value }))} inputMode="decimal" placeholder="poids" aria-label="Poids en kg" className={`${inputCls} w-[80px] text-right`} /> kg
                </span>
              </>
            )}
            <span className="flex items-center gap-1 text-[12px] font-semibold text-[var(--slate)]">
              <input value={val[r.id] ?? ""} onChange={(e) => setVal((x) => ({ ...x, [r.id]: e.target.value }))} inputMode="decimal" placeholder="valeur" aria-label="Valeur du don en euros" className={`${inputCls} w-[90px] text-right`} /> €
            </span>
            <button type="button" disabled={busy === r.id} onClick={() => save(r.id, needsKg)} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-1.5 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">
              {busy === r.id ? "…" : "Enregistrer"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
