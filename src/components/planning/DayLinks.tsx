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
  team_note: string | null; motif: string | null; beneficiary_id: string | null; items: { denree: string; name: string; kg: number }[] | null; items_source?: string | null;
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

export default function DayLinks({ cityId, day, canAssign, refresh = 0 }: { cityId: string; day: string; canAssign: boolean; refresh?: number }) {
  const supabase = useMemo(() => createClient(), []);
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [linkers, setLinkers] = useState<LinkerRow[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [assos, setAssos] = useState<{ id: string; name: string }[]>([]);
  // actions de gestion d'un Link : commentaire, modification, annulation (une seule zone ouverte à la fois)
  const [panel, setPanel] = useState<{ id: string; mode: "note" | "edit" | "cancel" } | null>(null);
  const [draft, setDraft] = useState({ text: "", kg: "", from: "", to: "", dest: "" });

  const load = useCallback(async () => {
    const cols = "id,status,kg_estime,weight_actual,is_fresh,denree,window_from,window_to,linker_id,created_at,accepted_at,team_note,motif,beneficiary_id,items,partners(name),beneficiaries(name)";
    const fetchLinks = async () => {
      let r = await supabase.from("links").select(cols + ",items_source").eq("city_id", cityId).eq("window_date", day).order("window_from");
      if (r.error) r = (await supabase.from("links").select(cols).eq("city_id", cityId).eq("window_date", day).order("window_from")) as typeof r; // avant la migration 117
      return r;
    };
    const [l, k, b] = await Promise.all([
      fetchLinks(),
      supabase.from("linkers").select("id,level,cold_ok,profiles(full_name,email)").eq("city_id", cityId),
      supabase.from("beneficiaries").select("id,name").eq("city_id", cityId).eq("active", true).is("deleted_at", null).order("name"),
    ]);
    if (l.error) return setLinks([]); // sans les migrations des Links : rien à afficher
    setLinks((l.data ?? []) as unknown as LinkRow[]);
    setLinkers((k.data ?? []) as unknown as LinkerRow[]);
    setAssos((b.data ?? []) as { id: string; name: string }[]);
  }, [supabase, cityId, day]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30000);
    return () => window.clearInterval(t);
  }, [load, refresh]);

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


  function openPanel(l: LinkRow, mode: "note" | "edit" | "cancel") {
    if (panel?.id === l.id && panel.mode === mode) return setPanel(null);
    setDraft({ text: mode === "note" ? (l.team_note ?? "") : "", kg: String(l.kg_estime), from: l.window_from.slice(0, 5), to: l.window_to.slice(0, 5), dest: l.beneficiary_id ?? "" });
    setPanel({ id: l.id, mode });
  }
  async function patch(id: string, upd: Record<string, unknown>) {
    setMsg(null);
    const { error } = await supabase.from("links").update(upd).eq("id", id);
    if (error) return setMsg("Modification impossible : " + error.message + " (la migration 110 est-elle passée ?)");
    setPanel(null);
    await load();
  }
  const saveNote = (l: LinkRow) => patch(l.id, { team_note: draft.text.trim() || null });
  const saveEdit = (l: LinkRow) => {
    const kg = parseFloat(draft.kg.replace(",", "."));
    if (!(kg > 0) || !draft.from || !draft.to || draft.to <= draft.from) return setMsg("Indique un poids et une plage horaire valides.");
    return patch(l.id, { kg_estime: kg, window_from: draft.from, window_to: draft.to, beneficiary_id: draft.dest || null });
  };
  const cancelLink = (l: LinkRow) => patch(l.id, { status: "annulee", motif: draft.text.trim() || "Annulé par l'antenne", cancelled_at: new Date().toISOString() });
  const restoreLink = (l: LinkRow) => patch(l.id, { status: l.linker_id ? "acceptee" : "proposee", motif: null, cancelled_at: null });
  async function removeLink(l: LinkRow) {
    if (!window.confirm("Supprimer définitivement ce Link ? " + (l.linker_id ? "Le Linker en sera prévenu. " : "") + "Cette action est irréversible.")) return;
    setMsg(null);
    const { error } = await supabase.from("links").delete().eq("id", l.id);
    if (error) return setMsg("Suppression impossible : " + error.message);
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
              {l.status === "proposee" && !l.linker_id && new Date(`${day}T${l.window_from}`).getTime() - 5 * 60000 <= Date.now() && (
                <span title="Les Linkers ne voient plus un Link dont l'heure de début est passée : modifie l'horaire (✎) pour le rendre visible." className="flex-none rounded-[40px] bg-[var(--critical-bg)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--critical)]">⏰ Heure passée : invisible des Linkers</span>
              )}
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
              {canAssign && (
                <span className="flex flex-none items-center gap-1">
                  {l.status !== "annulee" && l.status !== "livree" && (
                    <>
                      <button type="button" title="Commentaire visible par le Linker" onClick={() => openPanel(l, "note")} className={`h-8 rounded-[10px] border px-2 text-[12px] font-bold ${l.team_note ? "border-[#e2b93b] bg-[#fff4c9] text-[#5b4300]" : "border-[var(--border)] text-[var(--navy)]"}`}>💬</button>
                      <button type="button" title="Modifier poids, horaire, destination" onClick={() => openPanel(l, "edit")} className="h-8 rounded-[10px] border border-[var(--border)] px-2 text-[12px] font-bold text-[var(--navy)]">✎</button>
                      <button type="button" title="Annuler ce Link" onClick={() => openPanel(l, "cancel")} className="h-8 rounded-[10px] border border-[var(--border)] px-2 text-[12px] font-bold text-[var(--critical)]">✖</button>
                    </>
                  )}
                  {l.status === "annulee" && <button type="button" onClick={() => void restoreLink(l)} className="h-8 rounded-[10px] border border-[var(--border)] px-2.5 text-[12px] font-bold text-[var(--navy)]">↺ Rétablir</button>}
                  <button type="button" title="Supprimer définitivement" onClick={() => void removeLink(l)} className="h-8 rounded-[10px] border border-[var(--border)] px-2 text-[12px] font-bold text-[var(--slate)]">🗑</button>
                </span>
              )}
              {(l.items ?? []).length > 0 && <div className="basis-full rounded-lg bg-[var(--turquoise-bg,#e3f5f9)] px-2 py-1 text-[12px] font-semibold text-[#0e6b7a]">🧺 {l.items_source === "partenaire" ? "Déclaration du partenaire confirmée par le Linker" : "Récupéré par le Linker"} : {(l.items ?? []).map((i) => `${i.name || i.denree} ${i.kg} kg`).join(" · ")}</div>}
              {l.team_note && panel?.id !== l.id && <div className="basis-full rounded-lg border border-[#e2b93b] bg-[#fff4c9] px-2 py-1 text-[12px] font-semibold text-[#5b4300]">💬 {l.team_note}{l.linker_id ? " · visible par le Linker" : ""}</div>}
              {l.status === "annulee" && l.motif && <div className="basis-full text-[11.5px] font-semibold text-[var(--critical)]">Motif : {l.motif}</div>}
              {panel?.id === l.id && panel.mode === "note" && (
                <div className="flex basis-full items-center gap-2">
                  <input value={draft.text} onChange={(e) => setDraft((d) => ({ ...d, text: e.target.value }))} placeholder="Message pour le Linker (accès, consigne, changement…)" className="h-8 min-w-0 flex-1 rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2.5 text-[12.5px] outline-none" />
                  <button type="button" onClick={() => void saveNote(l)} className="h-8 rounded-[10px] bg-[var(--navy-deep)] px-3 text-[12px] font-bold text-[var(--panel-fg)]">Enregistrer</button>
                </div>
              )}
              {panel?.id === l.id && panel.mode === "edit" && (
                <div className="flex basis-full flex-wrap items-center gap-2 text-[12px] font-semibold text-[var(--slate)]">
                  <label className="flex items-center gap-1">kg <input value={draft.kg} onChange={(e) => setDraft((d) => ({ ...d, kg: e.target.value }))} inputMode="decimal" className="h-8 w-[64px] rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2 text-[12.5px] outline-none" /></label>
                  <label className="flex items-center gap-1">de <input type="time" value={draft.from} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} className="h-8 rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2 text-[12.5px] outline-none" /></label>
                  <label className="flex items-center gap-1">à <input type="time" value={draft.to} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} className="h-8 rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2 text-[12.5px] outline-none" /></label>
                  <select value={draft.dest} onChange={(e) => setDraft((d) => ({ ...d, dest: e.target.value }))} className="h-8 max-w-[220px] rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2 text-[12.5px] outline-none">
                    <option value="">Destination à définir</option>
                    {assos.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                  <button type="button" onClick={() => void saveEdit(l)} className="h-8 rounded-[10px] bg-[var(--navy-deep)] px-3 text-[12px] font-bold text-[var(--panel-fg)]">Enregistrer</button>
                </div>
              )}
              {panel?.id === l.id && panel.mode === "cancel" && (
                <div className="flex basis-full items-center gap-2">
                  <input value={draft.text} onChange={(e) => setDraft((d) => ({ ...d, text: e.target.value }))} placeholder="Motif de l'annulation (le Linker le verra)" className="h-8 min-w-0 flex-1 rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-2.5 text-[12.5px] outline-none" />
                  <button type="button" onClick={() => void cancelLink(l)} className="h-8 rounded-[10px] bg-[var(--critical)] px-3 text-[12px] font-bold text-white">Annuler le Link</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
