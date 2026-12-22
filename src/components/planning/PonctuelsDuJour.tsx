"use client";

import { useEffect, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { slotsForDate, type Creneaux } from "@/lib/creneaux";
import type { PlanTour } from "@/components/planning/useDayTours";

// Pense-bête du responsable logistique (migration 129) : les partenaires « ponctuels » du jour. Ils ne sont PAS au planning
// (aucun conducteur ne les voit) tant qu'on ne les a pas confirmés ; « Pas aujourd'hui » les écarte pour cette seule journée.

type Contact = { nom?: string; tel?: string };
type Partner = { id: string; name: string; creneaux: Creneaux | null; contacts: Contact[] | null; vehicule: string | null; duree: number | null };
type Point = Partner & { open: string; close: string };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** La tournée du véhicule de prédilection (même règle que la migration 129) : immatriculation, puis nom, sinon vélo cargo. */
function preferredTour(tours: PlanTour[], pref: string | null) {
  if (!pref) return undefined;
  const p = norm(pref);
  const named = (text: string | null | undefined) => norm(text ?? "").length >= 5 && p.includes(norm(text ?? ""));
  const bike = /v[ée]lo/i.test(pref);
  return (
    tours.find((t) => named(t.vehicle?.plate)) ??
    tours.find((t) => named(t.vehicle?.name)) ??
    tours.find((t) => bike && !!t.vehicle && (/v[ée]lo/i.test(t.vehicle.name) || t.vehicle.icon.includes("🚲")))
  );
}

export default function PonctuelsDuJour({
  supabase, cityId, iso, canEdit, tours, refreshKey, onPlaced,
}: {
  supabase: SupabaseClient;
  cityId: string;
  iso: string;
  canEdit: boolean;
  /** tournées du jour ; vide pour une ville à un seul véhicule */
  tours: PlanTour[];
  refreshKey: number;
  /** appelé après un ajout au planning, avec la tournée concernée */
  onPlaced: (tour: number | null) => void;
}) {
  const [partners, setPartners] = useState<Partner[]>([]);
  const [present, setPresent] = useState<Set<string>>(new Set());
  const [aside, setAside] = useState<Set<string>>(new Set());
  const [loaded, setLoaded] = useState("");
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [showAside, setShowAside] = useState(false);
  const seq = useRef(0);

  async function load() {
    const my = ++seq.current;
    const [ps, cs, es] = await Promise.all([
      supabase.from("partners").select("id,name,creneaux:fiche->creneaux,contacts:fiche->contacts,vehicule:fiche->>vehiculePrefere,duree:fiche->dureeCollecte").eq("city_id", cityId).eq("active", true).is("deleted_at", null).order("name"),
      supabase.from("collectes").select("partner_id,kind").eq("city_id", cityId).eq("scheduled_date", iso).eq("source", "planning").not("partner_id", "is", null),
      supabase.from("planning_ecartes").select("partner_id").eq("city_id", cityId).eq("day", iso),
    ]);
    if (my !== seq.current) return;
    if (ps.error || cs.error) return setErr((ps.error ?? cs.error)!.message);
    setErr(es.error ? "Les « Pas aujourd'hui » demandent la migration 129 (Supabase → SQL Editor)." : null);
    setPartners((ps.data ?? []) as unknown as Partner[]);
    setPresent(new Set(((cs.data ?? []) as { partner_id: string; kind: string }[]).filter((c) => c.kind !== "dropoff").map((c) => c.partner_id)));
    setAside(new Set(((es.data ?? []) as { partner_id: string }[]).map((e) => e.partner_id)));
    setLoaded(`${cityId}|${iso}`);
  }
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso, refreshKey]);

  /** Rang du partenaire dans l'ordre de passage du jour (créneau « ordre », posé par l'import de Paris). */
  const rankOf = (p: Partner) => slotsForDate(p.creneaux, iso)[0]?.ordre ?? null;

  // ponctuel ce jour-là = tous ses créneaux du jour sont ponctuels (sinon il est déjà prévu d'office)
  const points: Point[] = partners
    .flatMap((p) => {
      const slots = slotsForDate(p.creneaux, iso);
      if (!slots.length || !slots.every((s) => s.passage === "aleatoire") || present.has(p.id)) return [];
      return [{ ...p, open: slots[0].open, close: slots[slots.length - 1].close }];
    })
    .sort((a, b) => a.open.localeCompare(b.open) || a.close.localeCompare(b.close) || (rankOf(a) ?? 999) - (rankOf(b) ?? 999) || a.name.localeCompare(b.name, "fr"));
  const todo = points.filter((p) => !aside.has(p.id));
  const dropped = points.filter((p) => aside.has(p.id));

  const past = iso < new Date().toLocaleDateString("en-CA"); // un jour passé : plus personne à appeler
  if (past || loaded !== `${cityId}|${iso}` || (!points.length && !err)) return null;

  async function setAsideFor(p: Point, out: boolean) {
    setBusy(p.id);
    const res = out
      ? await supabase.from("planning_ecartes").insert({ city_id: cityId, day: iso, partner_id: p.id })
      : await supabase.from("planning_ecartes").delete().eq("day", iso).eq("partner_id", p.id);
    setBusy("");
    if (res.error) return setErr("Non enregistré : " + res.error.message);
    await load();
  }

  async function place(p: Point) {
    const tour = tours.length ? (chosen[p.id] ?? preferredTour(tours, p.vehicule)?.number ?? tours[0].number) : null;
    setBusy(p.id);
    // les arrêts déjà là (de la même tournée), dans leur ordre : le point s'insère avant le premier qui vient après lui
    let q = supabase.from("collectes").select("id,partner_id,sort_order").eq("city_id", cityId).eq("scheduled_date", iso).eq("source", "planning");
    if (tour) q = q.eq("tour_no", tour);
    const cur = await q.order("sort_order");
    const list = (cur.data ?? []) as { id: string; partner_id: string | null; sort_order: number | null }[];
    const mine = rankOf(p);
    let at = mine === null ? -1 : list.findIndex((x) => {
      const other = partners.find((o) => o.id === x.partner_id);
      const r = other ? rankOf(other) : null;
      return r !== null && r > mine;
    });
    if (at < 0) at = list.length;
    const res = await supabase.from("collectes").insert({
      city_id: cityId, kind: "partner", partner_id: p.id, scheduled_date: iso, status: "todo", sort_order: at,
      duration_min: Number(p.duree) > 0 ? Number(p.duree) : 10,
      ...(tour ? { tour_no: tour } : {}),
    });
    if (!res.error) {
      const renumber = list.map((x, i) => ({ id: x.id, from: x.sort_order, to: i < at ? i : i + 1 })).filter((x) => x.from !== x.to);
      await Promise.all(renumber.map((x) => supabase.from("collectes").update({ sort_order: x.to }).eq("id", x.id)));
    }
    setBusy("");
    if (res.error) return setErr("Ajout impossible : " + res.error.message);
    await load();
    onPlaced(tour);
  }

  const slotsList = Array.from(new Set(todo.map((p) => `${p.open} – ${p.close}`)));

  return (
    <div className="mb-[18px] rounded-[20px] border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
      <div className="mb-1 flex flex-wrap items-center gap-2.5">
        <h3 className="font-display text-base font-extrabold">Ponctuels à appeler</h3>
        <span className={`rounded-[40px] px-2.5 py-0.5 text-[11.5px] font-bold ${todo.length ? "bg-[var(--warn-bg)] text-[var(--warn)]" : "bg-[var(--good-bg)] text-[var(--good)]"}`}>{todo.length ? `${todo.length} à confirmer` : "Tous traités"}</span>
      </div>
      <p className="mb-3 text-[11.5px] text-[var(--slate)] italic">Pense-bête : ces points ne sont dans aucune tournée tant que tu ne les as pas confirmés. « Pas aujourd&apos;hui » les retire de cette journée seulement.</p>
      {err && <div className="mb-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">{err}</div>}

      {slotsList.map((slot) => (
        <div key={slot} className="mb-3">
          <div className="mb-1.5 text-[11px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase">{slot}</div>
          <div className="grid gap-2 lg:grid-cols-2">
            {todo.filter((p) => `${p.open} – ${p.close}` === slot).map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2.5">
                <div className="min-w-0 flex-1 basis-[200px]">
                  <div className="text-[13px] font-bold text-[var(--navy)]">{p.name}{p.vehicule && <span className="font-semibold text-[var(--slate)]"> ({p.vehicule})</span>}</div>
                  <div className="text-[12px] text-[var(--slate)]">
                    {(p.contacts ?? []).filter((c) => c.tel || c.nom).map((c, i) => (
                      <span key={i} className="mr-2 inline-block">
                        {c.nom}{c.nom && c.tel ? " · " : ""}
                        {c.tel && <a href={`tel:${c.tel.replace(/[^\d+]/g, "")}`} className="font-semibold text-[#2a78d6] underline">{c.tel}</a>}
                      </span>
                    ))}
                    {!(p.contacts ?? []).some((c) => c.tel || c.nom) && "Pas de contact renseigné"}
                  </div>
                </div>
                {canEdit && (
                  <div className="flex flex-wrap items-center gap-2">
                    {tours.length > 0 && (
                      <select aria-label={`Tournée pour ${p.name}`} value={chosen[p.id] ?? preferredTour(tours, p.vehicule)?.number ?? tours[0].number} onChange={(e) => setChosen({ ...chosen, [p.id]: Number(e.target.value) })} className="rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2 py-1.5 text-[12px] font-semibold text-[var(--navy)]">
                        {tours.map((t) => <option key={t.number} value={t.number}>Tournée {t.number}{t.vehicle ? ` · ${t.vehicle.name}` : ""}</option>)}
                      </select>
                    )}
                    <button type="button" disabled={busy === p.id} onClick={() => void place(p)} className="rounded-[40px] bg-[var(--navy-deep)] px-3 py-1.5 text-[12px] font-bold text-[var(--panel-fg)] disabled:opacity-50">Confirmé</button>
                    <button type="button" disabled={busy === p.id} onClick={() => void setAsideFor(p, true)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3 py-1.5 text-[12px] font-bold text-[var(--slate)] disabled:opacity-50">Pas aujourd&apos;hui</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}

      {dropped.length > 0 && (
        <div>
          <button type="button" aria-expanded={showAside} onClick={() => setShowAside(!showAside)} className="text-[12px] font-bold text-[var(--slate)] underline">Écartés ce jour ({dropped.length})</button>
          {showAside && (
            <div className="mt-2 flex flex-wrap gap-2">
              {dropped.map((p) => (
                <span key={p.id} className="inline-flex items-center gap-2 rounded-[40px] bg-[var(--track)] px-3 py-1 text-[12px] text-[var(--slate)]">
                  <span className="line-through">{p.name}</span>
                  {canEdit && <button type="button" disabled={busy === p.id} onClick={() => void setAsideFor(p, false)} className="font-bold text-[#2a78d6]">Remettre</button>}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
