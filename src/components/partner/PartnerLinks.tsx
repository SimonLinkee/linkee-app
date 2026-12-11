"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import PhotoStrip from "@/components/PhotoStrip";
import { MAX_KG } from "@/lib/linker/gamification";
import { matchNearestOpenBeneficiary } from "@/lib/linker/matching";
import { creneauxDayKey, type Creneaux } from "@/lib/creneaux";

const ORANGE = "#eb6834";
const fieldCls = "h-[46px] w-full rounded-[14px] border-2 border-[var(--border)] bg-[var(--input-bg)] px-3.5 text-[14px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
const labelCls = "mb-1.5 block text-[12px] font-bold text-[var(--navy)]";
const DENREE_OPTIONS = ["Secs", "Fruits et légumes", "Produits frais", "Plats préparés", "Boulangerie"];
// départs toutes les 30 min, 6h à 22h — la fenêtre dure toujours 1h pile (fin calculée automatiquement)
const START_OPTIONS = Array.from({ length: 33 }, (_, i) => { const m = 360 + i * 30; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; });

type PartnerInfo = { city_id: string; address: string | null; creneaux: Creneaux | null };
// Lignes renvoyées par la fonction partner_links (nom de l'association de destination, niveau du Linker — jamais de contacts)
type LinkRow = { id: string; status: string; kg_estime: number; is_fresh: boolean; window_date: string; window_from: string; window_to: string };
const PER_PASSAGE = MAX_KG.walk; // 25 kg par personne
const MAX_PASSAGES = 3;

const STATUS_UI: Record<string, { l: string; bg: string; fg: string }> = {
  proposee: { l: "En attente de prise en charge", bg: "var(--track)", fg: "var(--slate)" },
  acceptee: { l: "Prise en charge", bg: "rgba(42,120,214,.16)", fg: "#2a78d6" },
  collectee: { l: "Collectée", bg: "var(--warn-bg)", fg: "var(--warn)" },
  livree: { l: "Livrée", bg: "var(--good-bg)", fg: "var(--good)" },
  annulee: { l: "Annulée", bg: "var(--critical-bg)", fg: "var(--critical)" },
};
const first = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));
const fmtDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const nowHM = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };

/** « Collecte rapide » de l'espace partenaire : une petite collecte (jusqu'à 75 kg) à faire partir vite, avec son suivi. Le partenaire ne voit jamais qui vient (citoyens) ni où ça part. */
export default function PartnerLinks({ partnerId }: { partnerId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const [info, setInfo] = useState<PartnerInfo | null>(null);
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState<string | null>(null);
  const [catKg, setCatKg] = useState<Record<string, string>>({});
  const [fresh, setFresh] = useState(false);
  const [date, setDate] = useState(todayIso());
  const [start, setStart] = useState("17:30");
  const [photoPaths, setPhotoPaths] = useState<string[]>([]);

  async function load() {
    const [p, l] = await Promise.all([
      supabase.from("partners").select("city_id,address,creneaux:fiche->creneaux").eq("id", partnerId).is("deleted_at", null).maybeSingle(),
      supabase.rpc("partner_links", { p_partner: partnerId }),
    ]);
    setInfo((p.data as PartnerInfo) ?? null);
    setLinks((l.data ?? []) as unknown as LinkRow[]);
    setLoading(false);
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerId]);

  if (loading) return <p className="text-[13px] text-[var(--slate)]">Chargement…</p>;
  if (!info) return <p className="text-[13px] text-[var(--slate)]">Fiche introuvable.</p>;

  const cap = PER_PASSAGE * MAX_PASSAGES; // 75 kg : jusqu'à 3 passages de 25 kg
  const catRows = DENREE_OPTIONS.map((d) => ({ denree: d, kg: Math.max(0, Number((catKg[d] ?? "0").replace(",", ".")) || 0) })).filter((r) => r.kg > 0);
  const vol = Math.round(catRows.reduce((s, r) => s + r.kg, 0) * 10) / 10;
  const denreeSummary = catRows.map((r) => `${r.denree} (${r.kg} kg)`).join(", ");
  const end = `${String(Math.floor((toMin(start) + 60) / 60) % 24).padStart(2, "0")}:${String((toMin(start) + 60) % 60).padStart(2, "0")}`;
  const leadMin = date === todayIso() ? toMin(start) - nowHM() : 999;
  const passages = Math.min(MAX_PASSAGES, Math.max(1, Math.ceil(vol / PER_PASSAGE)));
  // pas de demande à moins de 30 min de la fermeture : on prend la fin du dernier créneau de la fiche pour ce jour
  const closeMin = (() => {
    const slots = (info.creneaux ?? {})[creneauxDayKey(date)] ?? [];
    const closes = slots.map((sl) => toMin(sl.close)).filter((m) => Number.isFinite(m));
    return closes.length ? Math.max(...closes) : null;
  })();
  const conds: [string, boolean][] = [
    ["Au moins une catégorie avec un poids renseigné", catRows.length > 0],
    [`Volume total ≤ ${cap} kg`, vol > 0 && vol <= cap],
    ["Au moins 30 min entre maintenant et le début de la fenêtre", leadMin >= 30],
    ["Photo des produits à collecter", photoPaths.length > 0],
    [closeMin == null ? "Heure de collecte cohérente avec tes horaires" : `Début au moins 30 min avant ta fermeture (${String(Math.floor(closeMin / 60)).padStart(2, "0")}:${String(closeMin % 60).padStart(2, "0")})`, closeMin == null || toMin(start) <= closeMin - 30],
  ];
  const okAll = conds.every(([, k]) => k);

  async function submit() {
    setMsg(null);
    setOk(null);
    if (!okAll) return setMsg("Corrige les conditions ci-dessous avant d'envoyer.");
    if (!info!.address) return setMsg("Ajoute d'abord ton adresse dans « Ma fiche ».");
    setBusy(true);
    // la destination (association par défaut du jour, sinon la plus proche) est choisie côté Linkee : le partenaire ne la voit pas
    const match = await matchNearestOpenBeneficiary(supabase, info!.city_id, info!.address, date, start, end).catch(() => null);
    // au-delà de 25 kg : plusieurs passages en même temps (25 kg chacun au maximum, 3 au plus)
    const each = Math.round((vol / passages) * 10) / 10;
    const rows = Array.from({ length: passages }, (_, i) => ({
      city_id: info!.city_id, partner_id: partnerId, beneficiary_id: match?.id ?? null, status: "proposee",
      kg_estime: each, is_fresh: fresh, mode_required: "walk", window_date: date, window_from: start + ":00", window_to: end + ":00",
      denree: passages > 1 ? `${i + 1}/${passages} · ${denreeSummary}` : denreeSummary, photo_paths: photoPaths,
    }));
    const { error } = await supabase.from("links").insert(rows);
    setBusy(false);
    if (error) return setMsg("Envoi impossible : " + error.message);
    setOk(passages > 1 ? `Demande envoyée : ${passages} passages simultanés prévus. Tu seras prévenu dès qu'elle est prise en charge.` : "Demande envoyée. Tu seras prévenu dès qu'elle est prise en charge.");
    setCatKg({});
    setFresh(false);
    setPhotoPaths([]);
    await load();
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-4" style={{ borderTop: `4px solid ${ORANGE}` }}>
        <h3 className="font-display text-[17px] font-extrabold text-[var(--navy)]">Demander une collecte rapide</h3>
        <p className="mt-0.5 mb-3 text-[12.5px] text-[var(--slate)]">
          Un petit volume à faire partir vite, sans attendre la tournée ? Indique les produits, le jour et l&apos;heure : on s&apos;occupe du reste. Jusqu&apos;à {cap} kg.
        </p>

        <label className={labelCls}>Produits à collecter — poids estimé par catégorie</label>
        <div className="mb-3 flex flex-col gap-1.5">
          {DENREE_OPTIONS.map((d) => (
            <div key={d} className="flex items-center gap-2.5 rounded-[12px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2">
              <span className="min-w-0 flex-1 text-[13px] font-semibold text-[var(--navy)]">{d}</span>
              <input
                type="number"
                min={0}
                step="0.5"
                inputMode="decimal"
                placeholder="0"
                value={catKg[d] ?? ""}
                onChange={(e) => setCatKg((prev) => ({ ...prev, [d]: e.target.value }))}
                className="w-20 rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2 py-1.5 text-center text-[13px] font-bold text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
              />
              <span className="flex-none text-[11.5px] font-bold text-[var(--slate)]">kg</span>
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between rounded-[12px] bg-[var(--track)] px-3.5 py-2">
            <span className="text-[12px] font-bold text-[var(--slate)]">Total</span>
            <span className="font-display text-[16px] font-black" style={{ color: ORANGE }}>{vol} kg</span>
          </div>
          <div className="mt-1.5 rounded-[12px] bg-[var(--track)] px-3.5 py-2.5">
            <div className="flex gap-1" role="img" aria-label={`${passages} passage${passages > 1 ? "s" : ""} pour ${vol} kg`}>
              {Array.from({ length: MAX_PASSAGES }, (_, i) => {
                const fill = Math.max(0, Math.min(1, (vol - i * PER_PASSAGE) / PER_PASSAGE));
                return (
                  <span key={i} className="h-3 flex-1 overflow-hidden rounded-full bg-[var(--card)]">
                    <span className="block h-full rounded-full transition-all" style={{ width: `${fill * 100}%`, background: ORANGE }} />
                  </span>
                );
              })}
            </div>
            <div className="mt-1.5 text-[11.5px] font-bold text-[var(--slate)]">
              {vol > cap ? `Maximum ${cap} kg par demande.` : vol <= 0 ? "Indique les poids pour voir le nombre de passages." : `${passages} passage${passages > 1 ? "s" : ""} prévu${passages > 1 ? "s" : ""} (${PER_PASSAGE} kg maximum chacun)`}
            </div>
          </div>
        </div>

        <div className="mb-3 flex items-center gap-3 rounded-[14px] border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5">
          <span className="text-[22px]">🧊</span>
          <span className="flex-1 text-[13px] font-bold text-[var(--navy)]">Produits frais ?</span>
          <button type="button" onClick={() => setFresh(!fresh)} className="relative h-7 w-[46px] flex-none rounded-[40px]" style={{ background: fresh ? "var(--turquoise)" : "var(--border)" }}>
            <span className="absolute top-[3px] h-[22px] w-[22px] rounded-full bg-white transition-all" style={{ left: fresh ? 20 : 3 }} />
          </button>
        </div>

        <label className={labelCls}>Fenêtre de collecte <span className="font-semibold text-[var(--muted)]">(1h, 30 min de préavis minimum)</span></label>
        <div className="mb-3 grid grid-cols-2 gap-2">
          <input type="date" className={fieldCls} value={date} onChange={(e) => setDate(e.target.value)} />
          <select className={fieldCls} value={start} onChange={(e) => setStart(e.target.value)}>
            {START_OPTIONS.map((t) => <option key={t} value={t}>{t} – {`${String(Math.floor((toMin(t) + 60) / 60) % 24).padStart(2, "0")}:${String((toMin(t) + 60) % 60).padStart(2, "0")}`}</option>)}
          </select>
        </div>

        <label className={labelCls}>Photo des produits à collecter</label>
        <div className="mb-3">
          <PhotoStrip paths={photoPaths} folder={`link-photos/${partnerId}`} onChange={setPhotoPaths} accent={ORANGE} size={80} label="Ajouter une photo" />
        </div>

        <div className="mb-3 rounded-[14px] bg-[#f4f8ff] p-3">
          <div className="mb-1 text-[11px] font-bold tracking-[0.03em] text-[#2a78d6] uppercase">Conditions d&apos;éligibilité</div>
          {conds.map(([t, k]) => (
            <div key={t} className="py-0.5 text-[12.5px] font-semibold" style={{ color: k ? "var(--good)" : "var(--critical)" }}>
              {k ? "✔" : "✘"} <span style={{ color: "var(--navy)" }}>{t}</span>
            </div>
          ))}
        </div>

        {msg && <div className="mb-3 rounded-[14px] bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-bold text-[var(--critical)]">{msg}</div>}
        {ok && <div className="mb-3 rounded-[14px] bg-[var(--good-bg)] px-3.5 py-2.5 text-[12.5px] font-bold text-[var(--good)]">📨 {ok}</div>}

        <button type="button" disabled={busy || !okAll} onClick={submit} className="flex min-h-[48px] w-full items-center justify-center rounded-[40px] font-display text-[15px] font-bold text-white disabled:opacity-45" style={{ background: "var(--navy-deep)" }}>
          {busy ? "Envoi…" : "Envoyer la demande"}
        </button>
      </div>

      <div className="rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-4">
        <h3 className="font-display text-[15px] font-extrabold text-[var(--navy)]">Historique de tes demandes</h3>
        {links.length === 0 && <p className="mt-2 text-[12.5px] text-[var(--slate)]">Aucune demande pour l&apos;instant.</p>}
        <div className="mt-2 flex flex-col gap-2">
          {links.map((l) => {
            const st = STATUS_UI[l.status] ?? STATUS_UI.proposee;
            return (
              <div key={l.id} className="flex items-center gap-3 rounded-[14px] border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-bold text-[var(--navy)]">{fmtDay(l.window_date)} · {l.window_from.slice(0, 5)}–{l.window_to.slice(0, 5)} · {l.kg_estime} kg{l.is_fresh ? " · 🧊" : ""}</span>
                </span>
                <span className="flex-none rounded-[40px] px-2.5 py-1 text-[10.5px] font-bold" style={{ background: st.bg, color: st.fg }}>{st.l}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
