"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

// Réglages « partenaire citoyen » cachés au partenaire (migration 105) : Linker référent (ses Links lui sont attribués d'office)
// et association de destination par défaut pour chaque jour de la semaine.
const DAYS = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"];
type Profile = { full_name: string | null; email: string | null };
type LinkerOpt = { id: string; profiles: Profile | Profile[] | null };
type Asso = { id: string; name: string };
const first = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

export default function CitizenSettings({ partnerId, cityId, readOnly }: { partnerId: string; cityId: string; readOnly: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const [linkers, setLinkers] = useState<LinkerOpt[]>([]);
  const [assos, setAssos] = useState<Asso[]>([]);
  const [referent, setReferent] = useState("");
  const [dest, setDest] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const [k, b, s] = await Promise.all([
        supabase.from("linkers").select("id,profiles(full_name,email)").eq("city_id", cityId),
        supabase.from("beneficiaries").select("id,name").eq("city_id", cityId).eq("active", true).is("deleted_at", null).order("name"),
        supabase.from("partner_link_settings").select("referent_linker_id,destinations").eq("partner_id", partnerId).maybeSingle(),
      ]);
      if (!live) return;
      setLinkers((k.data ?? []) as unknown as LinkerOpt[]);
      setAssos((b.data ?? []) as Asso[]);
      const row = s.data as { referent_linker_id: string | null; destinations: Record<string, string> | null } | null;
      setReferent(row?.referent_linker_id ?? "");
      setDest(row?.destinations ?? {});
      if (k.error) setMsg({ ok: false, t: "Liste des Linkers indisponible : " + k.error.message });
      else if (!(k.data ?? []).length) setMsg({ ok: false, t: "Aucun Linker rattaché à cette ville : un compte Linker n'apparaît ici que s'il a terminé son inscription (choix du personnage) dans la même ville que le partenaire." });
      if (s.error) setMsg({ ok: false, t: "Réglages indisponibles : " + s.error.message + " (la migration 105 est-elle passée ?)" });
      setLoaded(true);
    })();
    return () => { live = false; };
  }, [supabase, partnerId, cityId]);

  async function save() {
    setBusy(true);
    setMsg(null);
    const destinations = Object.fromEntries(Object.entries(dest).filter(([, v]) => v));
    const { error } = await supabase.from("partner_link_settings").upsert({ partner_id: partnerId, referent_linker_id: referent || null, destinations, updated_at: new Date().toISOString() }, { onConflict: "partner_id" });
    setBusy(false);
    setMsg(error ? { ok: false, t: "Enregistrement impossible : " + error.message } : { ok: true, t: "Réglages enregistrés." });
  }

  const selCls = "h-9 w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)] disabled:opacity-70";
  return (
    <div className="mb-4 rounded-[14px] border-[1.5px] border-dashed border-[#eb6834] bg-[rgba(235,104,52,.04)] p-3.5">
      <div className="text-[13px] font-bold text-[var(--navy)]">Réglages Link citoyen <span className="font-medium text-[var(--slate)]">· invisibles pour le partenaire</span></div>

      <label className="mt-3 mb-1 block text-[11.5px] font-bold text-[var(--slate)]">Linker référent</label>
      <select className={selCls} disabled={readOnly || !loaded} value={referent} onChange={(e) => setReferent(e.target.value)}>
        <option value="">Aucun — le Link part à tous les Linkers de la ville</option>
        {linkers.map((k) => { const p = first(k.profiles); return <option key={k.id} value={k.id}>{p?.full_name || p?.email || "Linker"}</option>; })}
      </select>
      <p className="mt-1 text-[11px] text-[var(--slate)]">Les Links de ce partenaire lui sont attribués directement (il est prévenu), sans passer par la diffusion à tous.</p>

      <div className="mt-3 mb-1 text-[11.5px] font-bold text-[var(--slate)]">Association de destination par défaut, jour par jour</div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {DAYS.map((d, i) => (
          <label key={d} className="flex items-center gap-2">
            <span className="w-[74px] flex-none text-[12px] font-semibold text-[var(--navy)]">{d}</span>
            <select className={selCls} disabled={readOnly || !loaded} value={dest[String(i)] ?? ""} onChange={(e) => setDest((p) => ({ ...p, [String(i)]: e.target.value }))}>
              <option value="">Automatique (la plus proche ouverte)</option>
              {assos.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
        ))}
      </div>

      {msg && <div className="mt-2 rounded-[10px] px-3 py-2 text-[12px] font-semibold" style={{ background: msg.ok ? "var(--good-bg)" : "var(--critical-bg)", color: msg.ok ? "var(--good)" : "var(--critical)" }}>{msg.t}</div>}
      {!readOnly && (
        <button type="button" disabled={busy || !loaded} onClick={save} className="mt-3 rounded-[40px] bg-[var(--navy-deep)] px-5 py-2 font-display text-[13px] font-bold text-[var(--panel-fg)] disabled:opacity-60">
          {busy ? "Enregistrement…" : "Enregistrer ces réglages"}
        </button>
      )}
    </div>
  );
}
