"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Summary } from "@/lib/stats";

const fmtDay = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });

/** Bandeau « collectes sans valeur du don » au-dessus du bilan RSE : le nombre, puis la liste (partenaire, date, kilos)
 * avec une saisie rapide de la valeur sur place. Le montant va dans collectes.don_value (il prime sur la grille). */
export default function SansValeurPanel({ rows, linksSansValeur, onSaved }: { rows: Summary["sansValeurRows"]; linksSansValeur: number; onSaved: () => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [open, setOpen] = useState(false);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  if (rows.length === 0 && linksSansValeur === 0) {
    return <div className="mb-4 rounded-xl bg-[var(--good-bg,#e7f6ef)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--good)]">✓ Toutes les collectes de la période ont une valeur du don.</div>;
  }

  async function save(id: string) {
    const n = parseFloat((vals[id] ?? "").replace(",", "."));
    if (!Number.isFinite(n) || n < 0) return setErr("Indique un montant en euros (0 ou plus).");
    setBusy(id);
    setErr(null);
    const { error } = await supabase.from("collectes").update({ don_value: Math.round(n * 100) / 100 }).eq("id", id);
    setBusy(null);
    if (error) return setErr("Valeur non enregistrée : " + error.message + " (la migration 113 est-elle passée ?)");
    setVals((v) => ({ ...v, [id]: "" }));
    onSaved();
  }

  return (
    <div className="mb-4 rounded-2xl border border-[#f59e0b] bg-[#fff7e6] px-4 py-3">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center justify-between gap-2 text-left">
        <span className="text-[13.5px] font-bold text-[#92400e]">
          ⚠️ {rows.length} collecte{rows.length > 1 ? "s" : ""} sans valeur du don
          {linksSansValeur > 0 ? ` · ${linksSansValeur} Link${linksSansValeur > 1 ? "s" : ""} citoyen${linksSansValeur > 1 ? "s" : ""} livré${linksSansValeur > 1 ? "s" : ""} sans valeur` : ""}
          <span className="ml-2 font-medium text-[#b45309]">— non comptées dans les totaux en euros</span>
        </span>
        <span className="text-[12px] font-bold text-[#92400e]">{open ? "Masquer ▲" : "Voir la liste ▼"}</span>
      </button>
      {open && (
        <div className="mt-3 flex flex-col gap-1.5">
          <p className="text-[11.5px] text-[#92400e]">
            Saisis la valeur d&apos;une collecte ici, ou relie un BL à plusieurs collectes depuis l&apos;onglet « Mes documents » du partenaire. Les partenaires en mode « grille » ont une valeur dès que leurs produits ont un prix.
          </p>
          {err && <div className="rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--critical)]">{err}</div>}
          {rows.slice(0, 200).map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2">
              <span className="min-w-0 flex-1 text-[12.5px] font-semibold text-[var(--navy)]">
                {r.partner} <span className="font-medium text-[var(--slate)]">· {fmtDay(r.date)} · {r.kg} kg · {r.mode === "bl" ? "BL / valeur" : "grille"}</span>
              </span>
              <input
                value={vals[r.id] ?? ""}
                onChange={(e) => setVals((v) => ({ ...v, [r.id]: e.target.value }))}
                inputMode="decimal"
                placeholder="€"
                aria-label={`Valeur du don ${r.partner} ${fmtDay(r.date)}`}
                className="w-[90px] rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
              />
              <button type="button" disabled={busy === r.id || !(vals[r.id] ?? "").trim()} onClick={() => save(r.id)} className="rounded-[40px] bg-[var(--navy-deep)] px-3.5 py-1.5 font-display text-[12px] font-bold text-[var(--panel-fg)] disabled:opacity-40">
                {busy === r.id ? "…" : "Enregistrer"}
              </button>
            </div>
          ))}
          {rows.length > 200 && <p className="text-[11.5px] text-[#92400e]">… et {rows.length - 200} autres : réduis la période pour les voir.</p>}
        </div>
      )}
    </div>
  );
}
