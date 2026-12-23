"use client";

// Fiche partenaire (onglet Documents) : ses Cerfa, dont ceux du générateur à valider et envoyer (Comptabilité / Superadmin).
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useCity } from "@/components/admin/CityContext";
import CerfaReceiptActions, { type Notice } from "@/components/admin/CerfaReceiptActions";
import { isSuper } from "@/lib/roles";
import { CERFA_STATUS_LABEL, CERFA_STATUS_STYLE, fmtEuro, openCerfa, type CerfaStatus, CERFA_GENERATION_ENABLED } from "@/lib/cerfa";
import { loadReceipts, RECEIPT_STATE, receiptState, type Receipt } from "@/lib/cerfaReceipts";

type Request = { id: string; total_value: number | string; status: CerfaStatus; created_at: string; cerfa_path: string | null; cerfa_name: string | null; period_start?: string | null; period_end?: string | null };
type Line = { key: string; date: string; amount: number | string; title: string; badge: { label: string; bg: string; fg: string }; receipt?: Receipt; path?: string | null };

const day = (iso: string) => new Date(iso.slice(0, 10) + "T12:00:00").toLocaleDateString("fr-FR");

export default function PartnerCerfaAdmin({ partnerId }: { partnerId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const { role } = useCity();
  const canIssue = isSuper(role);
  const [lines, setLines] = useState<Line[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let live = true;
    async function load() {
      const full = await supabase.from("cerfa_requests").select("id,total_value,status,created_at,cerfa_path,cerfa_name,period_start,period_end").eq("partner_id", partnerId).order("created_at", { ascending: false });
      const res = full.error ? await supabase.from("cerfa_requests").select("id,total_value,status,created_at,cerfa_path,cerfa_name").eq("partner_id", partnerId).order("created_at", { ascending: false }) : full;
      const receipts = canIssue ? (await loadReceipts(supabase, partnerId)).receipts : [];
      const byRequest = new Map(receipts.filter((r) => r.request_id).map((r) => [r.request_id!, r]));
      const period = (a?: string | null, b?: string | null) => (!a ? "" : !b || a === b ? ` · collecte du ${day(a)}` : ` · du ${day(a)} au ${day(b)}`);
      const list: Line[] = ((res.data ?? []) as Request[]).map((q) => {
        const receipt = byRequest.get(q.id);
        return {
          key: q.id, date: q.created_at, amount: q.total_value,
          title: (receipt ? `N° ${receipt.number}` : (q.cerfa_name ?? "Demande de Cerfa")) + period(q.period_start, q.period_end),
          badge: receipt ? RECEIPT_STATE[receiptState(receipt)] : { label: CERFA_STATUS_LABEL[q.status], ...CERFA_STATUS_STYLE[q.status] },
          receipt, path: q.cerfa_path,
        };
      });
      // reçus annulés avant validation : la demande n'existe plus, le numéro reste visible
      for (const r of receipts) if (!r.request_id) list.push({ key: r.id, date: r.issued_on, amount: r.amount, title: `N° ${r.number}${period(r.date_from, r.date_to)}`, badge: RECEIPT_STATE[receiptState(r)], receipt: r });
      if (live) setLines(list.sort((a, b) => b.date.localeCompare(a.date)));
    }
    void load();
    return () => {
      live = false;
    };
  }, [supabase, partnerId, canIssue, version]);

  if (!canIssue && !lines?.length) return null;

  return (
    <div className="mb-4 rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="font-display text-[15px] font-extrabold text-[var(--navy)]">Cerfa du partenaire</h3>
        {CERFA_GENERATION_ENABLED && canIssue && <Link href={`/comptabilite/generateur?partenaire=${partnerId}`} className="ml-auto rounded-[40px] bg-[#eb6834] px-4 py-2 font-display text-[12.5px] font-black text-white">Générer un CERFA</Link>}
      </div>
      {notice && <div role="status" className={`mb-2 rounded-xl px-3.5 py-2.5 text-[12.5px] font-semibold ${notice.ok ? "bg-[var(--good-bg)] text-[var(--good)]" : "bg-[var(--critical-bg)] text-[var(--critical)]"}`}>{notice.text}</div>}
      {lines === null && <p className="text-[12.5px] text-[var(--slate)]">Chargement…</p>}
      {lines?.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucun Cerfa pour l&apos;instant.</p>}
      <div className="flex flex-col gap-1.5">
        {lines?.map((l) => (
          <div key={l.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-[var(--input-bg)] px-3 py-2 text-[12.5px]">
            <span className="min-w-[180px] flex-1 font-semibold break-all text-[var(--navy)]">{l.title}</span>
            <span className="font-display font-black text-[var(--navy)]">{fmtEuro(l.amount)}</span>
            <span className="rounded-[40px] px-2 py-px text-[10.5px] font-bold" style={{ background: l.badge.bg, color: l.badge.fg }}>{l.badge.label}</span>
            {l.receipt && CERFA_GENERATION_ENABLED ? (
              <CerfaReceiptActions receipt={l.receipt} onDone={(n) => { setNotice(n); setVersion((v) => v + 1); }} />
            ) : l.path ? (
              <button type="button" onClick={() => openCerfa(supabase, l.path!).catch((e) => setNotice({ ok: false, text: (e as Error).message }))} className="font-bold text-[#2a78d6]">Télécharger</button>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
