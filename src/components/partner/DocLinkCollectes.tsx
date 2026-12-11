"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

type Col = { id: string; scheduled_date: string; don_value: number | null; kg: number };
const fmtDay = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const monthKey = (iso: string) => iso.slice(0, 7);
const monthLabel = (k: string) => new Date(k + "-01T00:00:00").toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
const eur = (n: number) => n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
const inputCls = "rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

/** Panneau « Relier ce document à des collectes » : un BL / justificatif peut couvrir plusieurs collectes. La valeur se saisit
 * collecte par collecte ; si le BL ne donne pas de dates, on saisit le montant total, on coche les collectes concernées et
 * on le répartit en moyenne (à parts égales ou selon les kilos), en corrigeant chaque case avant d'enregistrer. */
export default function DocLinkCollectes({ docId, docName, partnerId, defaultAmount, onClose, onSaved }: { docId: string; docName: string; partnerId: string; defaultAmount: number | null; onClose: () => void; onSaved: () => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [cols, setCols] = useState<Col[]>([]);
  const [loading, setLoading] = useState(true);
  const [month, setMonth] = useState("");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [total, setTotal] = useState(defaultAmount != null ? String(defaultAmount) : "");
  const [existing, setExisting] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const since = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
      const [c, dc] = await Promise.all([
        supabase.from("collectes").select("id,scheduled_date,don_value,collecte_items!collecte_id(kg)").eq("partner_id", partnerId).eq("status", "collecte").in("kind", ["partner", "exceptionnel", "demande_client"]).gte("scheduled_date", since).order("scheduled_date", { ascending: false }).limit(300),
        supabase.from("document_collectes").select("collecte_id,amount").eq("document_id", docId),
      ]);
      if (c.error) setErr("Collectes non chargées : " + c.error.message);
      if (dc.error) setErr("Liens non chargés : " + dc.error.message + " (la migration 113 est-elle passée ?)");
      const rows = ((c.data ?? []) as unknown as { id: string; scheduled_date: string; don_value: number | string | null; collecte_items: { kg: number | string }[] | null }[]).map((r) => ({
        id: r.id, scheduled_date: r.scheduled_date, don_value: r.don_value == null ? null : Number(r.don_value), kg: Math.round((r.collecte_items ?? []).reduce((s, i) => s + (Number(i.kg) || 0), 0) * 10) / 10,
      }));
      const links = (dc.data ?? []) as { collecte_id: string; amount: number | string }[];
      setCols(rows);
      setExisting(links.map((l) => l.collecte_id));
      setChecked(Object.fromEntries(links.map((l) => [l.collecte_id, true])));
      setAmounts(Object.fromEntries(links.map((l) => [l.collecte_id, String(Number(l.amount))])));
      setLoading(false);
    })();
  }, [supabase, partnerId, docId]);

  const months = useMemo(() => [...new Set(cols.map((c) => monthKey(c.scheduled_date)))], [cols]);
  const shown = cols.filter((c) => !month || monthKey(c.scheduled_date) === month || checked[c.id]);
  const num = (v: string | undefined) => { const n = parseFloat((v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
  const selected = cols.filter((c) => checked[c.id]);
  const totalNum = num(total);
  const sumAmounts = selected.reduce((s, c) => s + num(amounts[c.id]), 0);
  const left = Math.round((totalNum - sumAmounts) * 100) / 100;

  function distribute(by: "egal" | "kg") {
    if (!(totalNum > 0) || selected.length === 0) return setErr("Indique le montant du document et coche au moins une collecte.");
    setErr(null);
    const base = by === "kg" && selected.some((c) => c.kg > 0) ? selected.map((c) => c.kg) : selected.map(() => 1);
    const sum = base.reduce((s, w) => s + w, 0) || 1;
    let rest = Math.round(totalNum * 100);
    const out: Record<string, string> = {};
    selected.forEach((c, i) => {
      const cents = i === selected.length - 1 ? rest : Math.round((totalNum * 100 * base[i]) / sum);
      rest -= cents;
      out[c.id] = (cents / 100).toFixed(2);
    });
    setAmounts((a) => ({ ...a, ...out }));
  }

  async function save() {
    setErr(null);
    const bad = selected.find((c) => !(num(amounts[c.id]) >= 0) || (amounts[c.id] ?? "").trim() === "");
    if (bad) return setErr(`Indique un montant pour la collecte du ${fmtDay(bad.scheduled_date)} (0 si elle ne compte pas).`);
    setBusy(true);
    const removed = existing.filter((id) => !checked[id]);
    if (removed.length) {
      const d = await supabase.from("document_collectes").delete().eq("document_id", docId).in("collecte_id", removed);
      if (d.error) { setBusy(false); return setErr("Liens non retirés : " + d.error.message); }
    }
    if (selected.length) {
      const u = await supabase.from("document_collectes").upsert(selected.map((c) => ({ document_id: docId, collecte_id: c.id, amount: Math.round(num(amounts[c.id]) * 100) / 100 })), { onConflict: "document_id,collecte_id" });
      if (u.error) { setBusy(false); return setErr("Liens non enregistrés : " + u.error.message + " (la migration 113 est-elle passée ?)"); }
    }
    setBusy(false);
    onSaved();
  }

  return (
    <div className="mt-1.5 mb-1 rounded-2xl border-[1.5px] border-[var(--turquoise)] bg-[var(--card)] p-3.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-[13px] font-bold text-[var(--navy)]">Relier « {docName} » à des collectes</div>
        <button type="button" onClick={onClose} className="text-[12px] font-bold text-[var(--slate)] underline">Fermer</button>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] font-semibold text-[var(--slate)]">
        Montant du document
        <input value={total} onChange={(e) => setTotal(e.target.value)} inputMode="decimal" placeholder="€" aria-label="Montant du document" className={`${inputCls} w-[100px]`} /> €
        <span className="mx-1 text-[var(--border)]">|</span>
        Répartir :
        <button type="button" onClick={() => distribute("egal")} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3 py-1 text-[12px] font-bold text-[var(--navy)] hover:border-[var(--turquoise)]">à parts égales</button>
        <button type="button" onClick={() => distribute("kg")} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3 py-1 text-[12px] font-bold text-[var(--navy)] hover:border-[var(--turquoise)]">selon les kilos</button>
        {months.length > 1 && (
          <select value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Filtrer par mois" className={`${inputCls} ml-auto`}>
            <option value="">Tous les mois</option>
            {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        )}
      </div>
      {err && <div className="mb-2 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--critical)]">{err}</div>}
      {loading ? <p className="text-[12.5px] text-[var(--slate)]">Chargement…</p> : shown.length === 0 ? (
        <p className="text-[12.5px] text-[var(--slate)]">Aucune collecte validée pour ce partenaire sur les 6 derniers mois.</p>
      ) : (
        <div className="flex max-h-[320px] flex-col gap-1 overflow-y-auto">
          {shown.map((c) => (
            <label key={c.id} className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--input-bg)] px-3 py-1.5">
              <input type="checkbox" checked={!!checked[c.id]} onChange={(e) => setChecked((k) => ({ ...k, [c.id]: e.target.checked }))} className="h-4 w-4 accent-[var(--turquoise)]" />
              <span className="min-w-0 flex-1 text-[12.5px] font-semibold text-[var(--navy)]">
                {fmtDay(c.scheduled_date)} <span className="font-medium text-[var(--slate)]">· {c.kg} kg · {c.don_value != null ? `valeur actuelle ${eur(c.don_value)}` : "sans valeur"}</span>
              </span>
              {checked[c.id] && (
                <span className="flex items-center gap-1 text-[12px] font-semibold text-[var(--slate)]">
                  <input value={amounts[c.id] ?? ""} onChange={(e) => setAmounts((a) => ({ ...a, [c.id]: e.target.value }))} inputMode="decimal" placeholder="€" aria-label={`Montant pour la collecte du ${fmtDay(c.scheduled_date)}`} className={`${inputCls} w-[90px] text-right`} /> €
                </span>
              )}
            </label>
          ))}
        </div>
      )}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className={`text-[12.5px] font-bold ${totalNum > 0 && Math.abs(left) > 0.009 ? "text-[#b45309]" : "text-[var(--good)]"}`}>
          {totalNum > 0 ? (Math.abs(left) <= 0.009 ? "✓ Montant entièrement réparti" : `Reste à répartir : ${eur(left)}`) : `${selected.length} collecte${selected.length > 1 ? "s" : ""} cochée${selected.length > 1 ? "s" : ""} · ${eur(sumAmounts)}`}
        </span>
        <span className="flex gap-2">
          <button type="button" onClick={onClose} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-1.5 font-display text-[12.5px] font-bold text-[var(--slate)]">Annuler</button>
          <button type="button" disabled={busy} onClick={save} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-1.5 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">{busy ? "…" : "Enregistrer"}</button>
        </span>
      </div>
      <p className="mt-1.5 text-[11px] text-[var(--slate)]">La valeur de chaque collecte cochée devient le montant saisi ; décocher une collecte lui retire la valeur apportée par ce document.</p>
    </div>
  );
}
