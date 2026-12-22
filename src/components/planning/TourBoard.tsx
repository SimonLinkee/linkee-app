"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { slotsForDate, type Creneaux } from "@/lib/creneaux";
import type { TourVehicle } from "@/lib/tournees";
import type { PlanTour } from "@/components/planning/useDayTours";

// Planning à plusieurs véhicules (migration 123) : les points à placer en bande horizontale en haut, puis une colonne par tournée
// numérotée, toutes visibles sur la largeur de l'écran ; chaque colonne défile quand elle a beaucoup d'arrêts.
// On glisse un point sur une tournée, d'une tournée à l'autre, vers le haut ou le bas pour l'ordre, ou de nouveau dans « Points du jour ».
// Le véhicule et le conducteur de chaque tournée se choisissent en tête de colonne (échange automatique s'ils sont déjà pris).
// Cette zone ne calcule ni horaires ni itinéraire : le détail d'une tournée (horaires, carte, statuts) reste dans le Planning, en dessous.

export type BoardPlace = { key: string; kind: "partner" | "dropoff"; name: string; cat: string; partnerId: string | null; beneficiaryId: string | null; creneaux?: Creneaux; duration?: number };

type Row = { id: string; kind: string; name: string; cat: string; status: string; tourNo: number | null; sort: number; partnerId: string | null; beneficiaryId: string | null; slots: string };
type Driver = { id: string; name: string };
type Drag = { type: "stop"; id: string } | { type: "place"; key: string };
type Rel = { name: string; category: string | null; creneaux?: Creneaux | null };
type Db = { id: string; kind: string; partner_id: string | null; beneficiary_id: string | null; label: string | null; status: string; sort_order: number | null; tour_no: number | null; partners: Rel | Rel[] | null; beneficiaries: Rel | Rel[] | null };

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));
const KIND_LABEL: Record<string, string> = { partner: "Collecte", dropoff: "Dépose", stock: "Stock", exceptionnel: "Exceptionnel", demande_client: "Demande client", pause: "Pause", dechetterie: "Déchetterie", mission: "Mission" };
const KIND_CLS: Record<string, string> = {
  partner: "bg-[var(--track)] text-[var(--navy)]",
  dropoff: "bg-[var(--dropoff-bg)] text-[var(--dropoff)]",
  stock: "bg-[var(--stock-accent-bg)] text-[var(--stock-accent)]",
  exceptionnel: "bg-[var(--exc-accent-bg)] text-[var(--exc-accent)]",
  demande_client: "bg-[var(--client-req-bg)] text-[var(--client-req)]",
  pause: "bg-[var(--track)] text-[var(--slate)]",
  dechetterie: "bg-[#6b7f3a1a] text-[#6b7f3a]",
  mission: "bg-[#c2410c1a] text-[#c2410c]",
};
const bySort = (a: Row, b: Row) => a.sort - b.sort;
const STOP_GRID = "grid grid-cols-[repeat(auto-fill,minmax(min(220px,100%),1fr))] gap-2";
const slotText = (c: Creneaux | null | undefined, iso: string) => slotsForDate(c ?? undefined, iso).map((s) => `${s.open}–${s.close}`).join(", ");

export default function TourBoard({
  supabase, cityId, iso, canEdit, tours, fleet, selected, onSelect, onChanged, onSetTour, refreshKey, places,
}: {
  supabase: SupabaseClient;
  cityId: string;
  iso: string;
  canEdit: boolean;
  tours: PlanTour[];
  /** véhicules en service de la ville */
  fleet: TourVehicle[];
  selected: number;
  onSelect: (tour: number) => void;
  /** appelé après un déplacement ; `numbers` = tournées dont le contenu a changé (null = « hors tournée ») */
  onChanged: (numbers: (number | null)[]) => void;
  onSetTour: (tour: number, field: "vehicle" | "driver", value: string | null) => Promise<string | null>;
  refreshKey: number;
  places: BoardPlace[];
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [refs, setRefs] = useState<Record<number, string>>({}); // numéro de registre de chaque tournée (migration 125)
  const [sent, setSent] = useState<Record<number, string> | null>(null); // « Ta tournée est prête » envoyées ; null = migration 130 absente
  const [sending, setSending] = useState<number | null>(null);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  const drag = useRef<Drag | null>(null);
  const seq = useRef(0);

  async function load() {
    const my = ++seq.current;
    const { data, error } = await supabase
      .from("collectes")
      .select("id,kind,partner_id,beneficiary_id,label,status,sort_order,tour_no,partners(name,category,creneaux:fiche->creneaux),beneficiaries(name,category,creneaux:fiche->creneaux)")
      .eq("city_id", cityId)
      .eq("scheduled_date", iso)
      .eq("source", "planning")
      .order("sort_order");
    const rq = await supabase.from("tour_records").select("tour_no,ref").eq("city_id", cityId).eq("day", iso);
    const pq = await supabase.from("tour_published").select("number,published_at").eq("city_id", cityId).eq("day", iso);
    if (my !== seq.current) return;
    setSent(pq.error ? null : Object.fromEntries(((pq.data ?? []) as { number: number; published_at: string }[]).map((x) => [x.number, x.published_at])));
    setRefs(Object.fromEntries(((rq.data ?? []) as { tour_no: number; ref: string }[]).map((x) => [x.tour_no, x.ref])));
    if (error) {
      setErr(error.message);
      setLoading(false);
      return;
    }
    setErr(null);
    setRows(
      ((data ?? []) as unknown as Db[]).map((r) => {
        const rel = one(r.partners) ?? one(r.beneficiaries);
        return {
          id: r.id, kind: r.kind, name: rel?.name ?? r.label ?? "Point de tournée", cat: rel?.category ?? "", status: r.status, tourNo: r.tour_no,
          sort: r.sort_order ?? 0, partnerId: r.partner_id, beneficiaryId: r.beneficiary_id, slots: slotText(rel?.creneaux, iso),
        };
      }),
    );
    setLoading(false);
  }
  async function loadDrivers() {
    const { data } = await supabase.from("profiles").select("id,full_name,email").eq("role", "logisticien").eq("city_id", cityId).eq("active", true).order("full_name");
    setDrivers(((data ?? []) as { id: string; full_name: string | null; email: string | null }[]).map((p) => ({ id: p.id, name: p.full_name || p.email || "Sans nom" })));
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso, refreshKey]);
  useEffect(() => {
    void loadDrivers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId]);

  function note(text: string) {
    setMsg(text);
    window.setTimeout(() => setMsg((m) => (m === text ? null : m)), 4000);
  }

  const pool = rows.filter((r) => !r.tourNo || !tours.some((t) => t.number === r.tourNo)).sort(bySort);
  const stopsOf = (n: number) => rows.filter((r) => r.tourNo === n).sort(bySort);

  // partenaires et lieux de dépose dont un créneau tombe ce jour-là et qui ne sont pas encore au planning
  const possibles = useMemo(
    () =>
      places.filter((p) => {
        const today = slotsForDate(p.creneaux, iso);
        if (today.length === 0) return false;
        if (p.kind === "partner" && today.every((s) => s.passage === "aleatoire")) return false; // « Ponctuels à appeler »
        if (p.kind === "partner") return !rows.some((r) => r.partnerId === p.partnerId && r.kind !== "dropoff");
        if (p.beneficiaryId) return !rows.some((r) => r.kind === "dropoff" && r.beneficiaryId === p.beneficiaryId);
        return !rows.some((r) => r.kind === "dropoff" && r.partnerId === p.partnerId);
      }),
    [places, rows, iso],
  );

  /** Déplace un arrêt existant : vers une tournée (avant `before`, ou à la fin) ou hors tournée (to = null). */
  async function moveStop(id: string, to: number | null, before: string | null) {
    const moving = rows.find((r) => r.id === id);
    if (!moving || busy || before === id) return;
    const from = moving.tourNo;
    const rest = rows.filter((r) => r.id !== id);
    let next: Row[];
    const changes: { id: string; tour_no?: number | null; sort_order?: number }[] = [];
    if (to === null) {
      if (!from) return;
      next = [...rest, { ...moving, tourNo: null }];
      changes.push({ id, tour_no: null });
    } else {
      const dest = rest.filter((r) => r.tourNo === to).sort(bySort);
      let idx = before ? dest.findIndex((r) => r.id === before) : -1;
      if (idx < 0) idx = dest.length;
      const ordered = [...dest.slice(0, idx), { ...moving, tourNo: to }, ...dest.slice(idx)].map((r, i) => ({ ...r, sort: i }));
      const old = new Map(rows.map((r) => [r.id, r]));
      for (const r of ordered) {
        const o = old.get(r.id)!;
        if (o.tourNo !== r.tourNo || o.sort !== r.sort) changes.push({ id: r.id, ...(o.tourNo !== r.tourNo ? { tour_no: r.tourNo } : {}), sort_order: r.sort });
      }
      if (!changes.length) return;
      next = [...rest.filter((r) => r.tourNo !== to), ...ordered];
    }
    setRows(next);
    setBusy(true);
    const res = await Promise.all(changes.map((c) => supabase.from("collectes").update({ ...(c.tour_no !== undefined ? { tour_no: c.tour_no } : {}), ...(c.sort_order !== undefined ? { sort_order: c.sort_order } : {}) }).eq("id", c.id)));
    setBusy(false);
    const bad = res.find((r) => r.error);
    if (bad?.error) {
      note("Déplacement impossible : " + bad.error.message);
      await load();
      return;
    }
    onChanged([from, to]);
  }

  /** Ajoute au planning un partenaire « possible » ce jour-là, directement sur une tournée. */
  async function addPlace(key: string, to: number, before: string | null) {
    const p = places.find((x) => x.key === key);
    if (!p || busy) return;
    const dest = rows.filter((r) => r.tourNo === to).sort(bySort);
    let idx = before ? dest.findIndex((r) => r.id === before) : -1;
    if (idx < 0) idx = dest.length;
    setBusy(true);
    const ins = await supabase
      .from("collectes")
      .insert({ city_id: cityId, kind: p.kind, stock_direction: "sortie", partner_id: p.partnerId, beneficiary_id: p.beneficiaryId, scheduled_date: iso, sort_order: idx, status: "todo", duration_min: p.duration ?? 10, tour_no: to })
      .select("id")
      .single();
    if (ins.error || !ins.data) {
      setBusy(false);
      return note("Ajout impossible : " + (ins.error?.message ?? "erreur inconnue"));
    }
    const renumber = dest.map((r, i) => ({ id: r.id, from: r.sort, to: i < idx ? i : i + 1 })).filter((x) => x.from !== x.to);
    const res = await Promise.all(renumber.map((x) => supabase.from("collectes").update({ sort_order: x.to }).eq("id", x.id)));
    setBusy(false);
    const bad = res.find((r) => r.error);
    if (bad?.error) note("Ajouté, mais l'ordre n'a pas pu être mis à jour : " + bad.error.message);
    await load();
    onChanged([to]);
  }

  async function change(tour: number, field: "vehicle" | "driver", value: string) {
    const error = await onSetTour(tour, field, value || null);
    if (error) note("Choix non enregistré : " + error);
  }

  /** « Ta tournée est prête » : à partir de là, chaque changement prévient le conducteur (migration 130). */
  async function publish(tour: number) {
    setSending(tour);
    const { error } = await supabase.rpc("publish_tour", { p_city: cityId, p_day: iso, p_number: tour });
    setSending(null);
    if (error) return note("Non envoyé : " + error.message);
    note(`Tournée ${tour} : le conducteur est prévenu.`);
    await load();
  }

  function dropOn(to: number | null, before: string | null) {
    const d = drag.current;
    drag.current = null;
    setOver(null);
    if (!d || !canEdit) return;
    if (d.type === "stop") void moveStop(d.id, to, before);
    else if (to) void addPlace(d.key, to, before);
  }
  const allow = (e: React.DragEvent, key: string) => {
    if (!canEdit) return;
    e.preventDefault();
    if (over !== key) setOver(key);
  };

  const card = (r: Row, n: number | null, tourNo: number | null, color?: string) => (
    <div
      key={r.id}
      draggable={canEdit}
      onDragStart={() => (drag.current = { type: "stop", id: r.id })}
      onDragEnd={() => setOver(null)}
      onDragOver={(e) => allow(e, "c:" + r.id)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        dropOn(tourNo, tourNo ? r.id : null);
      }}
      className={`flex items-start gap-2 rounded-xl border-[1.5px] bg-[var(--card)] px-2.5 py-2 ${canEdit ? "cursor-grab" : ""} ${over === "c:" + r.id ? "-translate-y-0.5 border-[var(--turquoise)]" : "border-[var(--border)]"} ${r.status === "annule" ? "opacity-55" : ""}`}
    >
      {n !== null && <span className="mt-0.5 flex h-[20px] w-[20px] flex-none items-center justify-center rounded-full font-display text-[11px] font-extrabold text-white" style={{ background: color }}>{n}</span>}
      <span className="min-w-0 flex-1">
        <span className={`line-clamp-2 text-[13px] break-words leading-tight font-bold text-[var(--navy)] ${r.status === "annule" ? "line-through" : ""}`}>{r.name}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-1">
          <span className={`rounded-[40px] px-1.5 py-px text-[10px] font-bold ${KIND_CLS[r.kind] ?? KIND_CLS.partner}`}>{KIND_LABEL[r.kind] ?? "Arrêt"}</span>
          {r.status === "annule" && <span className="rounded-[40px] bg-[var(--critical-bg)] px-1.5 py-px text-[10px] font-bold text-[var(--critical)]">Annulé</span>}
          {r.status === "collecte" && <span className="rounded-[40px] bg-[var(--good-bg)] px-1.5 py-px text-[10px] font-bold text-[var(--good)]">Réalisé</span>}
          {r.slots && <span className="text-[10.5px] text-[var(--slate)]">{r.slots}</span>}
        </span>
      </span>
    </div>
  );

  const waiting = loading || tours.length === 0; // tant que les tournées ne sont pas là, tout paraîtrait « hors tournée »
  const noDriver = tours.filter((t) => !t.driverId).length;
  const noVehicle = tours.filter((t) => !t.vehicle).length;
  const unassigned = pool.length;

  return (
    <div className="mb-[18px] rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
      <div className="mb-1 flex flex-wrap items-center gap-2.5">
        <h3 className="font-display text-base font-extrabold">Tournées du jour</h3>
        {!waiting && unassigned > 0 && <span className="rounded-[40px] bg-[var(--critical-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--critical)]">{unassigned} point{unassigned > 1 ? "s" : ""} hors tournée</span>}
        {noDriver > 0 && <span className="rounded-[40px] bg-[var(--warn-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--warn)]">{noDriver} tournée{noDriver > 1 ? "s" : ""} sans conducteur</span>}
        {noVehicle > 0 && <span className="rounded-[40px] bg-[var(--warn-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--warn)]">{noVehicle} tournée{noVehicle > 1 ? "s" : ""} sans véhicule</span>}
        {!waiting && unassigned === 0 && noDriver === 0 && noVehicle === 0 && !err && <span className="rounded-[40px] bg-[var(--good-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--good)]">Tout est affecté</span>}
      </div>
      <p className="mb-3 text-[11.5px] text-[var(--slate)] italic">
        {canEdit ? "Glisse un point sur une tournée, d'une tournée à l'autre, ou vers le haut / le bas pour changer l'ordre. Choisis le véhicule et le conducteur de chaque tournée : s'ils sont déjà pris par une autre, les deux s'échangent." : "Lecture seule : seuls les administrateurs de la ville modifient les tournées."}
      </p>
      {err && <div className="mb-3 rounded-xl bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--critical)]">Chargement impossible : {err}</div>}
      {msg && <div className="mb-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">{msg}</div>}
      {waiting && !err && <div className="py-4 text-center text-[13px] text-[var(--slate)]">Chargement…</div>}
      {!err && !waiting && (
        <div className="flex flex-col gap-3">
          {/* points du jour : ce qui reste à placer */}
          <div
            onDragOver={(e) => allow(e, "pool")}
            onDrop={(e) => {
              e.preventDefault();
              dropOn(null, null);
            }}
            className={`rounded-2xl border-[1.5px] border-dashed bg-[var(--input-bg)] p-2.5 ${over === "pool" ? "border-[var(--turquoise)]" : "border-[var(--border)]"}`}
          >
            <div className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-display text-[14px] font-extrabold text-[var(--navy)]">Points du jour</span>
              <span className="text-[10.5px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase">Créés, hors tournée ({pool.length})</span>
              {pool.length === 0 && <span className="text-[12px] text-[var(--slate)]">Tout est affecté à une tournée.</span>}
              {possibles.length === 0 && <span className="text-[12px] text-[var(--slate)]">Aucun autre partenaire avec un créneau ce jour-là.</span>}
            </div>
            {pool.length > 0 && <div className={`mt-2 max-h-[24vh] overflow-y-auto ${STOP_GRID}`}>{pool.map((r) => card(r, null, null))}</div>}
            {possibles.length > 0 && (
              <>
                <div className="mt-2 mb-1.5 text-[10.5px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase">Possibles ce jour-là ({possibles.length})</div>
                <div className={STOP_GRID}>
                  {possibles.map((p) => (
                    <div
                      key={p.key}
                      draggable={canEdit}
                      onDragStart={() => (drag.current = { type: "place", key: p.key })}
                      onDragEnd={() => setOver(null)}
                      className={`min-w-0 rounded-xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] px-2.5 py-2 ${canEdit ? "cursor-grab" : ""}`}
                    >
                      <span className="block truncate text-[13px] leading-tight font-bold text-[var(--navy)]">{p.name}</span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1">
                        <span className={`rounded-[40px] px-1.5 py-px text-[10px] font-bold ${KIND_CLS[p.kind]}`}>{KIND_LABEL[p.kind]}</span>
                        <span className="text-[10.5px] text-[var(--slate)]">{slotText(p.creneaux, iso)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* une colonne par tournée, toutes sur la largeur de l'écran */}
          <div className="grid items-start gap-2.5 overflow-x-auto p-1" style={{ gridTemplateColumns: `repeat(${tours.length}, minmax(175px, 1fr))` }}>
            {tours.map((t) => {
              const list = stopsOf(t.number);
              const v = t.vehicle;
              const sel = t.number === selected;
              const key = "t:" + t.number;
              const picker = "w-full rounded-[10px] border-[1.5px] px-2 py-1.5 text-[12.5px] font-semibold text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
              const usedBy = (other: PlanTour | undefined) => (other && other.number !== t.number ? ` (échange avec la tournée ${other.number})` : "");
              return (
                <div
                  key={t.number}
                  onDragOver={(e) => allow(e, key)}
                  onDrop={(e) => {
                    e.preventDefault();
                    dropOn(t.number, null);
                  }}
                  className={`flex min-w-0 flex-col gap-2 rounded-2xl border-2 p-2 ${over === key ? "bg-[var(--input-bg)]" : "bg-[var(--card)]"}`}
                  style={{ borderColor: over === key ? "var(--turquoise)" : t.color, boxShadow: sel ? `0 0 0 3px ${t.color}55` : undefined }}
                >
                  <div className="-mx-2 -mt-2 flex items-center gap-2 rounded-t-[13px] px-2 py-2 text-white" style={{ background: t.color }}>
                    <span className="flex h-9 w-9 flex-none items-center justify-center rounded-xl bg-white text-[21px] leading-none" aria-hidden>{v?.icon ?? "❔"}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-1.5">
                        <span className="font-display text-[15px] font-extrabold whitespace-nowrap">Tournée {t.number}</span>
                        <span className="rounded-[40px] bg-white/25 px-1.5 text-[10.5px] font-bold whitespace-nowrap">{list.length} arrêt{list.length > 1 ? "s" : ""}</span>
                      </span>
                      {refs[t.number] && <span className="block truncate text-[10.5px] font-bold tracking-wide opacity-90">N° {refs[t.number]}</span>}
                      <span className="block truncate text-[11px] font-semibold opacity-90">{v ? [v.name, v.cubage ? `${v.cubage} m³` : null].filter(Boolean).join(" · ") : "Véhicule à choisir"}</span>
                    </span>
                  </div>
                  <select value={v?.id ?? ""} disabled={!canEdit} onChange={(e) => void change(t.number, "vehicle", e.target.value)} aria-label={`Véhicule de la tournée ${t.number}`} className={`${picker} ${v ? "border-[var(--border)] bg-[var(--input-bg)]" : "border-[var(--warn)] bg-[var(--warn-bg)]"}`}>
                    <option value="">Véhicule : à choisir</option>
                    {fleet.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.icon} {x.name}
                        {usedBy(tours.find((o) => o.vehicle?.id === x.id))}
                      </option>
                    ))}
                  </select>
                  <select value={t.driverId ?? ""} disabled={!canEdit} onChange={(e) => void change(t.number, "driver", e.target.value)} aria-label={`Conducteur de la tournée ${t.number}`} className={`${picker} ${t.driverId ? "border-[var(--border)] bg-[var(--input-bg)]" : "border-[var(--warn)] bg-[var(--warn-bg)]"}`}>
                    <option value="">Conducteur : à choisir</option>
                    {drivers.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                        {usedBy(tours.find((o) => o.driverId === d.id))}
                      </option>
                    ))}
                  </select>
                  <div className="flex max-h-[max(200px,calc(100vh-470px))] min-h-[40px] flex-col gap-2 overflow-y-auto pt-0.5">
                    {list.length === 0 && <div className="rounded-xl border border-dashed border-[var(--border)] px-2.5 py-3 text-center text-[12px] text-[var(--slate)]">Glisse des points ici.</div>}
                    {list.map((r, i) => card(r, i + 1, t.number, t.color))}
                  </div>
                  {sent && iso >= new Date().toLocaleDateString("en-CA") && (
                    <div className="mt-auto border-t border-[var(--border)] pt-2 text-center">
                      {sent[t.number] ? (
                        <>
                          <div className="rounded-xl bg-[var(--good-bg)] px-2 py-1.5 text-[12px] font-bold text-[var(--good)]">✓ Conducteur prévenu le {new Date(sent[t.number]).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
                          <div className="mt-1 text-[10.5px] text-[var(--slate)]">Il est averti de chaque changement.</div>
                          {canEdit && <button type="button" disabled={sending === t.number} onClick={() => void publish(t.number)} className="text-[11.5px] font-bold text-[var(--slate)] underline disabled:opacity-50">Renvoyer</button>}
                        </>
                      ) : (
                        <>
                          {canEdit && (
                            <button type="button" disabled={sending === t.number || !t.driverId || !list.some((r) => r.status !== "annule")} onClick={() => void publish(t.number)} className="w-full rounded-[40px] px-3 py-2 font-display text-[12.5px] font-bold text-white disabled:cursor-not-allowed disabled:opacity-40" style={{ background: t.color }}>
                              {sending === t.number ? "Envoi…" : "🔔 Envoyer « Ta tournée est prête »"}
                            </button>
                          )}
                          <div className="mt-1 text-[10.5px] text-[var(--slate)]">{!t.driverId ? "Choisis d'abord le conducteur." : "Pas encore envoyée : aucune notification au conducteur."}</div>
                        </>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onSelect(t.number);
                      window.setTimeout(() => document.getElementById("tour-detail")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
                    }}
                    className={`${sent && iso >= new Date().toLocaleDateString("en-CA") ? "" : "mt-auto "}rounded-[40px] border-[1.5px] px-3 py-1.5 font-display text-[12.5px] font-bold`}
                    style={sel ? { background: t.color, borderColor: t.color, color: "#fff" } : { borderColor: t.color, color: t.color }}
                  >
                    {sel ? "Itinéraire affiché ↓" : "Voir l'itinéraire"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
