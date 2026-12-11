"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

// Les Links citoyens du jour, tout en bas du planning, en parallèle de la tournée du camion : qui est positionné, statut,
// et possibilité de l'attribuer (ou de le réattribuer) à un Linker de la ville. (Attribution : migration 062)
type Profile = { full_name: string | null; email: string | null };
type Rel = { name: string } | { name: string }[] | null;
type LinkRow = {
  id: string; status: string; kg_estime: number; weight_actual: number | null; is_fresh: boolean; denree: string | null;
  window_from: string; window_to: string; linker_id: string | null; created_at: string; accepted_at: string | null;
  partners: Rel; beneficiaries: Rel;
};
type LinkerRow = { id: string; level: number; cold_ok: boolean; profiles: Profile | Profile[] | null };

const first = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));
const STATUS: Record<string, { l: string; bg: string; fg: string }> = {
  proposee: { l: "Personne pour l'instant", bg: "var(--warn-bg)", fg: "var(--warn)" },
  acceptee: { l: "Pris", bg: "rgba(42,120,214,.16)", fg: "#2a78d6" },
  collectee: { l: "Collecté", bg: "rgba(42,120,214,.16)", fg: "#2a78d6" },
  livree: { l: "Livré", bg: "var(--good-bg)", fg: "var(--good)" },
  annulee: { l: "Annulé", bg: "var(--critical-bg)", fg: "var(--critical)" },
};
const fmtDur = (min: number) => (min < 1 ? "< 1 min" : min < 60 ? `${Math.round(min)} min` : `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, "0")}`);
const nameOf = (p: Profile | Profile[] | null | undefined) => { const x = first(p); return x?.full_name || x?.email || "Linker"; };

export default function DayLinks({ cityId, day, canAssign }: { cityId: string; day: string; canAssign: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [linkers, setLinkers] = useState<LinkerRow[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [l, k] = await Promise.all([
      supabase
        .from("links")
        .select("id,status,kg_estime,weight_actual,is_fresh,denree,window_from,window_to,linker_id,created_at,accepted_at,partners(name),beneficiaries(name)")
        .eq("city_id", cityId)
        .eq("window_date", day)
        .neq("status", "annulee")
        .order("window_from"),
      supabase.from("linkers").select("id,level,cold_ok,profiles(full_name,email)").eq("city_id", cityId),
    ]);
    if (l.error) return setLinks([]); // sans les migrations des Links : rien à afficher
    setLinks((l.data ?? []) as unknown as LinkRow[]);
    setLinkers((k.data ?? []) as unknown as LinkerRow[]);
  }, [supabase, cityId, day]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30000);
    return () => window.clearInterval(t);
  }, [load]);

  async function assign(l: LinkRow, linkerId: string) {
    if (!linkerId) return;
    setMsg(null);
    if (l.status === "acceptee") {
      const un = await supabase.rpc("unassign_link", { p_link_id: l.id }); // réattribution : on retire d'abord l'ancien Linker
      if (un.error) return setMsg("Réattribution impossible : " + un.error.message);
    }
    const { error } = await supabase.rpc("assign_link", { p_link_id: l.id, p_linker_id: linkerId });
    if (error) setMsg("Attribution impossible : " + error.message);
    await load();
  }

  if (links.length === 0) return null;
  const byId = new Map(linkers.map((k) => [k.id, k]));

  return (
    <div className="mt-1 mb-2 rounded-2xl border-[1.5px] border-[#2a9db0] bg-[#2a9db00d] px-3.5 py-3">
      <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-bold text-[var(--navy)]">
        🎒 Links citoyens de ce jour
        <span className="font-medium text-[var(--slate)]">· en parallèle de la tournée du camion</span>
        <a href="/links-benevoles" className="ml-auto text-[11.5px] font-bold text-[var(--turquoise)] underline">Tous les Links</a>
      </div>
      {msg && <div className="mb-2 rounded-xl bg-[var(--critical-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--critical)]">{msg}</div>}
      <div className="flex flex-col gap-2">
        {links.map((l) => {
          const st = STATUS[l.status] ?? STATUS.proposee;
          const taker = l.linker_id ? byId.get(l.linker_id) : null;
          const kg = l.weight_actual ?? l.kg_estime;
          const canChange = canAssign && (l.status === "proposee" || l.status === "acceptee");
          return (
            <div key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2">
              <span className="w-[92px] flex-none font-display text-[13px] font-extrabold text-[var(--navy)] tabular-nums">{l.window_from.slice(0, 5)}–{l.window_to.slice(0, 5)}</span>
              <span className="min-w-[160px] flex-1">
                <span className="block truncate text-[13px] font-semibold text-[var(--navy)]">{first(l.partners)?.name ?? "Partenaire"} → {first(l.beneficiaries)?.name ?? "destination à définir"}</span>
                <span className="block text-[11px] text-[var(--slate)]">{kg} kg{l.denree ? ` · ${l.denree}` : ""}{l.is_fresh ? " · 🧊 frais" : ""}{l.accepted_at ? ` · pris en ${fmtDur((new Date(l.accepted_at).getTime() - new Date(l.created_at).getTime()) / 60000)}` : ""}</span>
              </span>
              <span className="flex-none text-[12.5px] font-bold text-[var(--navy)]">{taker ? `🙋 ${nameOf(taker.profiles)}` : <span className="font-semibold text-[var(--slate)]">—</span>}</span>
              <span className="flex-none rounded-[40px] px-2.5 py-0.5 text-[11px] font-bold" style={{ background: st.bg, color: st.fg }}>{st.l}</span>
              {canChange && (
                <select value="" onChange={(e) => void assign(l, e.target.value)} className="h-8 max-w-[220px] flex-none rounded-[10px] border border-[var(--border)] bg-[var(--card)] px-2 text-[12px] font-bold text-[var(--navy)] outline-none focus:border-[var(--turquoise)]">
                  <option value="">{l.status === "acceptee" ? "Réattribuer à…" : "Attribuer à…"}</option>
                  {linkers
                    .filter((k) => k.id !== l.linker_id)
                    .map((k) => (
                      <option key={k.id} value={k.id}>{nameOf(k.profiles)} · niv. {k.level}{l.is_fresh && !k.cold_ok ? " · sans sac isotherme" : ""}</option>
                    ))}
                </select>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
