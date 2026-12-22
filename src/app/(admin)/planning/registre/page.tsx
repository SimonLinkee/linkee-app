"use client";

// Registre des tournées (migration 125) : une fiche numérotée par tournée, conservée même si le véhicule, le conducteur
// ou les arrêts sont supprimés. Lecture seule.
import { Fragment, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useCity } from "@/components/admin/CityContext";
import { tourColor } from "@/lib/tourStyle";

type Product = { categorie: string | null; nom: string | null; kg: number; quantite: number | null; unite: string | null };
type Stop = {
  id: string; type: string; nom: string; adresse: string | null; heure_prevue: string | null; heure_fixe: string | null;
  statut: string; fait_le: string | null; fait_par: string | null; motif: string | null; commentaire: string | null;
  message_equipe: string | null; kg: number; produits: Product[];
};
type Tour = {
  id: string; ref: string; day: string; tour_no: number; vehicle_name: string | null; vehicle_plate: string | null; driver_name: string | null;
  started_at: string | null; closed_at: string | null; stops: Stop[]; stops_total: number; stops_done: number; stops_cancelled: number;
  kg_collected: number; kg_delivered: number;
};

const TYPE_LABEL: Record<string, string> = { partner: "Collecte", exceptionnel: "Exceptionnelle", demande_client: "Demande", dropoff: "Dépose", stock: "Stock", dechetterie: "Déchetterie", pause: "Pause", mission: "Mission" };
const STATUS_LABEL: Record<string, string> = { todo: "Non renseigné", collecte: "Fait", annule: "Annulé", en_attente: "En attente" };
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const hour = (t: string | null) => (t ? new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : null);
const dayLabel = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const kg = (n: number) => `${Number(n).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} kg`;

export default function TourRegisterPage() {
  const supabase = useMemo(() => createClient(), []);
  const { cityId, city } = useCity();
  const [month, setMonth] = useState(() => iso(new Date()).slice(0, 7));
  const [search, setSearch] = useState("");
  const [data, setData] = useState<{ key: string; rows: Tour[]; error: string | null } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const key = `${cityId}|${month}`;

  useEffect(() => {
    if (!cityId) return;
    let live = true;
    const [y, m] = month.split("-").map(Number);
    void supabase
      .from("tour_records")
      .select("id,ref,day,tour_no,vehicle_name,vehicle_plate,driver_name,started_at,closed_at,stops,stops_total,stops_done,stops_cancelled,kg_collected,kg_delivered")
      .eq("city_id", cityId)
      .gte("day", `${month}-01`)
      .lte("day", iso(new Date(y, m, 0)))
      .gt("stops_total", 0)
      .order("day", { ascending: false })
      .order("tour_no")
      .then(({ data: rows, error }) => {
        if (!live) return;
        const missing = error?.code === "PGRST205" || error?.code === "42P01";
        setData({ key: `${cityId}|${month}`, rows: (rows ?? []) as Tour[], error: missing ? "Le registre demande la migration 125 (Supabase → SQL Editor)." : (error?.message ?? null) });
      });
    return () => {
      live = false;
    };
  }, [supabase, cityId, month]);

  const current = data?.key === key ? data : null;
  const q = search.trim().toLowerCase();
  const rows = (current?.rows ?? []).filter((t) => !q || [t.ref, t.driver_name, t.vehicle_name, t.vehicle_plate].some((v) => v?.toLowerCase().includes(q)));
  const limit = new Date();
  limit.setDate(limit.getDate() - 1);
  const yesterday = iso(limit);
  const field = "rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-[32px] leading-none font-black">Registre des tournées</h1>
          <p className="mt-1 text-[13.5px] text-[var(--slate)]">{city?.name ?? "La ville"} : chaque tournée a son numéro. La fiche est figée deux jours après la tournée.</p>
        </div>
        <Link href="/planning" className="rounded-[40px] border-[1.5px] border-[var(--navy)] px-4 py-2 font-display text-[13px] font-bold text-[var(--navy)]">← Planning</Link>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <input type="month" aria-label="Mois" className={field} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        <input type="search" aria-label="Rechercher" className={`${field} min-w-[240px]`} placeholder="Numéro, conducteur, véhicule…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <span className="ml-auto text-[12px] text-[var(--slate)]">{rows.length} tournée{rows.length > 1 ? "s" : ""}</span>
      </div>

      {current?.error && <div className="mb-3 rounded-2xl bg-[var(--critical-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--critical)]">{current.error}</div>}
      {!current && <p className="text-[13px] text-[var(--slate)]">Chargement…</p>}
      {current && !current.error && rows.length === 0 && (
        <p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-3 text-[13px] text-[var(--slate)]">
          Aucune tournée numérotée ici. Un numéro est attribué dès qu&apos;un arrêt est placé dans une tournée (villes avec au moins deux véhicules).
        </p>
      )}

      <div className="flex flex-col gap-2">
        {rows.map((t) => {
          const on = open === t.id;
          const frozen = t.day < yesterday;
          return (
            <div key={t.id} className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--card)]" style={{ borderLeft: `6px solid ${tourColor(t.tour_no)}` }}>
              <button type="button" aria-expanded={on} onClick={() => setOpen(on ? null : t.id)} className="flex w-full flex-wrap items-center gap-x-5 gap-y-1 px-4 py-3 text-left">
                <span className="w-[140px] font-display text-[15px] font-black text-[var(--navy)]">{t.ref}</span>
                <span className="w-[110px] text-[13px] font-semibold text-[var(--navy)]">{dayLabel(t.day)}</span>
                <span className="w-[80px] text-[12.5px] font-bold" style={{ color: tourColor(t.tour_no) }}>Tournée {t.tour_no}</span>
                <span className="min-w-[150px] flex-1 text-[13px] text-[var(--navy)]">{t.driver_name ?? "Conducteur non choisi"}</span>
                <span className="min-w-[150px] flex-1 text-[13px] text-[var(--slate)]">{t.vehicle_name ?? "Véhicule non choisi"}{t.vehicle_plate ? ` · ${t.vehicle_plate}` : ""}</span>
                <span className="text-[12.5px] text-[var(--slate)]">{t.stops_done}/{t.stops_total - t.stops_cancelled} arrêts · {kg(t.kg_collected)} collectés · {kg(t.kg_delivered)} déposés</span>
                <span className="rounded-[40px] px-2 py-px text-[10.5px] font-bold" style={frozen ? { background: "var(--good-bg)", color: "var(--good)" } : { background: "var(--track)", color: "var(--slate)" }}>{frozen ? "Figée" : "En cours"}</span>
              </button>
              {on && (
                <div className="overflow-x-auto border-t border-[var(--border)] px-4 py-3">
                  {(t.started_at || t.closed_at) && <p className="mb-2 text-[12px] text-[var(--slate)]">Journée du conducteur : démarrée à {hour(t.started_at) ?? "—"}, terminée à {hour(t.closed_at) ?? "—"}</p>}
                  <table className="w-full min-w-[720px] text-left text-[12.5px]">
                    <thead className="text-[11px] text-[var(--slate)] uppercase">
                      <tr><th className="py-1 pr-3">#</th><th className="pr-3">Arrêt</th><th className="pr-3">Prévu</th><th className="pr-3">Statut</th><th className="pr-3">Produits</th><th>Notes</th></tr>
                    </thead>
                    <tbody className="align-top text-[var(--navy)]">
                      {t.stops.map((s, i) => (
                        <Fragment key={s.id}>
                          <tr className="border-t border-[var(--border)]">
                            <td className="py-1.5 pr-3 font-bold">{i + 1}</td>
                            <td className="pr-3"><span className="font-semibold">{s.nom}</span> <span className="text-[11px] text-[var(--slate)]">{TYPE_LABEL[s.type] ?? s.type}</span>{s.adresse && <span className="block text-[11px] text-[var(--slate)]">{s.adresse}</span>}</td>
                            <td className="pr-3 whitespace-nowrap">{s.heure_fixe ?? s.heure_prevue ?? "—"}</td>
                            <td className="pr-3">{STATUS_LABEL[s.statut] ?? s.statut}{s.fait_le && <span className="block text-[11px] text-[var(--slate)]">{hour(s.fait_le)}{s.fait_par ? ` · ${s.fait_par}` : ""}</span>}</td>
                            <td className="pr-3">{s.produits.length ? s.produits.map((p, j) => <span key={j} className="block">{p.nom || p.categorie || "Produit"} : {kg(p.kg)}</span>) : "—"}</td>
                            <td>{[s.motif, s.commentaire, s.message_equipe].filter(Boolean).map((n, j) => <span key={j} className="block">{n}</span>)}</td>
                          </tr>
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
