"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { slotsForDate, type Creneaux } from "@/lib/creneaux";
import { driverFor } from "@/lib/tournees";

// Planning à plusieurs véhicules (migration 120) : tous les points du jour d'un côté, une colonne par véhicule de l'autre.
// On glisse un point sur une tournée, d'une tournée à l'autre, vers le haut ou le bas pour l'ordre, ou de nouveau dans « Points du jour ».
// Cette zone ne calcule ni horaires ni itinéraire : le détail d'une tournée (horaires, carte, statuts) reste dans le Planning, en dessous.

export type BoardVehicle = { id: string; name: string; plate: string | null; assigned_to: string | null; color: string; icon: string; cubage: number | null };
export type BoardPlace = { key: string; kind: "partner" | "dropoff"; name: string; cat: string; partnerId: string | null; beneficiaryId: string | null; creneaux?: Creneaux; duration?: number };

type Row = { id: string; kind: string; name: string; cat: string; status: string; vehicleId: string | null; sort: number; partnerId: string | null; beneficiaryId: string | null; slots: string };
type Driver = { id: string; name: string };
type Drag = { type: "stop"; id: string } | { type: "place"; key: string };
type Rel = { name: string; category: string | null; creneaux?: Creneaux | null };
type Db = { id: string; kind: string; partner_id: string | null; beneficiary_id: string | null; label: string | null; status: string; sort_order: number | null; vehicle_id: string | null; partners: Rel | Rel[] | null; beneficiaries: Rel | Rel[] | null };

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
const slotText = (c: Creneaux | null | undefined, iso: string) => slotsForDate(c ?? undefined, iso).map((s) => `${s.open}–${s.close}`).join(", ");

export default function VehicleBoard({
  supabase, cityId, iso, canEdit, fleet, selectedId, onSelect, onChanged, refreshKey, places,
}: {
  supabase: SupabaseClient;
  cityId: string;
  iso: string;
  canEdit: boolean;
  fleet: BoardVehicle[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** appelé après un déplacement ; `vehicleIds` = tournées dont le contenu a changé (null = « sans véhicule ») */
  onChanged: (vehicleIds: (string | null)[]) => void;
  refreshKey: number;
  places: BoardPlace[];
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [dayDrivers, setDayDrivers] = useState<Record<string, string | null>>({});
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
      .select("id,kind,partner_id,beneficiary_id,label,status,sort_order,vehicle_id,partners(name,category,creneaux:fiche->creneaux),beneficiaries(name,category,creneaux:fiche->creneaux)")
      .eq("city_id", cityId)
      .eq("scheduled_date", iso)
      .eq("source", "planning")
      .order("sort_order");
    if (my !== seq.current) return;
    if (error) {
      setErr(error.message + (error.message.includes("vehicle_id") ? " (la migration 120 est-elle passée ?)" : ""));
      setLoading(false);
      return;
    }
    setErr(null);
    setRows(
      ((data ?? []) as unknown as Db[]).map((r) => {
        const rel = one(r.partners) ?? one(r.beneficiaries);
        return {
          id: r.id, kind: r.kind, name: rel?.name ?? r.label ?? "Point de tournée", cat: rel?.category ?? "", status: r.status, vehicleId: r.vehicle_id,
          sort: r.sort_order ?? 0, partnerId: r.partner_id, beneficiaryId: r.beneficiary_id, slots: slotText(rel?.creneaux, iso),
        };
      }),
    );
    setLoading(false);
  }
  async function loadDrivers() {
    const ids = fleet.map((v) => v.id);
    const [dq, pq] = await Promise.all([
      ids.length ? supabase.from("vehicle_day_drivers").select("vehicle_id,driver_id").eq("day", iso).in("vehicle_id", ids) : Promise.resolve({ data: [], error: null }),
      supabase.from("profiles").select("id,full_name,email").eq("role", "logisticien").eq("city_id", cityId).eq("active", true).order("full_name"),
    ]);
    if (!dq.error) setDayDrivers(Object.fromEntries(((dq.data ?? []) as { vehicle_id: string; driver_id: string | null }[]).map((r) => [r.vehicle_id, r.driver_id])));
    setDrivers(((pq.data ?? []) as { id: string; full_name: string | null; email: string | null }[]).map((p) => ({ id: p.id, name: p.full_name || p.email || "Sans nom" })));
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso, refreshKey]);
  useEffect(() => {
    void loadDrivers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso, fleet.map((v) => v.id).join(",")]);

  function note(text: string) {
    setMsg(text);
    window.setTimeout(() => setMsg((m) => (m === text ? null : m)), 4000);
  }

  const pool = rows.filter((r) => !r.vehicleId || !fleet.some((v) => v.id === r.vehicleId)).sort(bySort);
  const tour = (vid: string) => rows.filter((r) => r.vehicleId === vid).sort(bySort);

  // partenaires et lieux de dépose dont un créneau tombe ce jour-là et qui ne sont pas encore au planning
  const possibles = useMemo(
    () =>
      places.filter((p) => {
        if (slotsForDate(p.creneaux, iso).length === 0) return false;
        if (p.kind === "partner") return !rows.some((r) => r.partnerId === p.partnerId && r.kind !== "dropoff");
        if (p.beneficiaryId) return !rows.some((r) => r.kind === "dropoff" && r.beneficiaryId === p.beneficiaryId);
        return !rows.some((r) => r.kind === "dropoff" && r.partnerId === p.partnerId);
      }),
    [places, rows, iso],
  );

  /** Déplace un arrêt existant : vers un véhicule (avant `before`, ou à la fin) ou vers « sans véhicule » (to = null). */
  async function moveStop(id: string, to: string | null, before: string | null) {
    const moving = rows.find((r) => r.id === id);
    if (!moving || busy || before === id) return;
    const from = moving.vehicleId;
    const rest = rows.filter((r) => r.id !== id);
    let next: Row[];
    const changes: { id: string; vehicle_id?: string | null; sort_order?: number }[] = [];
    if (to === null) {
      if (!from) return;
      next = [...rest, { ...moving, vehicleId: null }];
      changes.push({ id, vehicle_id: null });
    } else {
      const dest = rest.filter((r) => r.vehicleId === to).sort(bySort);
      let idx = before ? dest.findIndex((r) => r.id === before) : -1;
      if (idx < 0) idx = dest.length;
      const ordered = [...dest.slice(0, idx), { ...moving, vehicleId: to }, ...dest.slice(idx)].map((r, i) => ({ ...r, sort: i }));
      const old = new Map(rows.map((r) => [r.id, r]));
      for (const r of ordered) {
        const o = old.get(r.id)!;
        if (o.vehicleId !== r.vehicleId || o.sort !== r.sort) changes.push({ id: r.id, ...(o.vehicleId !== r.vehicleId ? { vehicle_id: r.vehicleId } : {}), sort_order: r.sort });
      }
      if (!changes.length) return;
      next = [...rest.filter((r) => r.vehicleId !== to), ...ordered];
    }
    setRows(next);
    setBusy(true);
    const res = await Promise.all(changes.map((c) => supabase.from("collectes").update({ ...(c.vehicle_id !== undefined ? { vehicle_id: c.vehicle_id } : {}), ...(c.sort_order !== undefined ? { sort_order: c.sort_order } : {}) }).eq("id", c.id)));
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
  async function addPlace(key: string, to: string, before: string | null) {
    const p = places.find((x) => x.key === key);
    if (!p || busy) return;
    const dest = rows.filter((r) => r.vehicleId === to).sort(bySort);
    let idx = before ? dest.findIndex((r) => r.id === before) : -1;
    if (idx < 0) idx = dest.length;
    setBusy(true);
    const ins = await supabase
      .from("collectes")
      .insert({ city_id: cityId, kind: p.kind, stock_direction: "sortie", partner_id: p.partnerId, beneficiary_id: p.beneficiaryId, scheduled_date: iso, sort_order: idx, status: "todo", duration_min: p.duration ?? 10, vehicle_id: to })
      .select("id")
      .single();
    if (ins.error || !ins.data) {
      setBusy(false);
      return note("Ajout impossible : " + (ins.error?.message ?? "erreur inconnue"));
    }
    const later = dest.slice(idx);
    const res = await Promise.all(later.map((r, i) => supabase.from("collectes").update({ sort_order: idx + 1 + i }).eq("id", r.id)));
    setBusy(false);
    const bad = res.find((r) => r.error);
    if (bad?.error) note("Ajouté, mais l'ordre n'a pas pu être mis à jour : " + bad.error.message);
    await load();
    onChanged([to]);
  }

  async function setDriver(vehicleId: string, driverId: string) {
    const value = driverId || null;
    setDayDrivers((prev) => ({ ...prev, [vehicleId]: value }));
    const { error } = await supabase.from("vehicle_day_drivers").upsert({ vehicle_id: vehicleId, day: iso, driver_id: value, updated_at: new Date().toISOString() });
    if (error) {
      note("Conducteur non enregistré : " + error.message + (error.message.includes("vehicle_day_drivers") ? " (la migration 120 est-elle passée ?)" : ""));
      await loadDrivers();
    }
  }
  const driverOf = (v: BoardVehicle) => driverFor(v, fleet, dayDrivers) ?? "";

  function dropOn(to: string | null, before: string | null) {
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

  const card = (r: Row, n: number | null, vehicleId: string | null, color?: string) => (
    <div
      key={r.id}
      draggable={canEdit}
      onDragStart={() => (drag.current = { type: "stop", id: r.id })}
      onDragEnd={() => setOver(null)}
      onDragOver={(e) => allow(e, "c:" + r.id)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        dropOn(vehicleId, vehicleId ? r.id : null);
      }}
      className={`flex items-start gap-2 rounded-xl border-[1.5px] bg-[var(--card)] px-2.5 py-2 ${canEdit ? "cursor-grab" : ""} ${over === "c:" + r.id ? "-translate-y-0.5 border-[var(--turquoise)]" : "border-[var(--border)]"} ${r.status === "annule" ? "opacity-55" : ""}`}
    >
      {n !== null && <span className="mt-0.5 flex h-[20px] w-[20px] flex-none items-center justify-center rounded-full font-display text-[11px] font-extrabold text-white" style={{ background: color }}>{n}</span>}
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-[13px] leading-tight font-bold text-[var(--navy)] ${r.status === "annule" ? "line-through" : ""}`}>{r.name}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-1">
          <span className={`rounded-[40px] px-1.5 py-px text-[10px] font-bold ${KIND_CLS[r.kind] ?? KIND_CLS.partner}`}>{KIND_LABEL[r.kind] ?? "Arrêt"}</span>
          {r.status === "annule" && <span className="rounded-[40px] bg-[var(--critical-bg)] px-1.5 py-px text-[10px] font-bold text-[var(--critical)]">Annulé</span>}
          {r.status === "collecte" && <span className="rounded-[40px] bg-[var(--good-bg)] px-1.5 py-px text-[10px] font-bold text-[var(--good)]">Réalisé</span>}
          {r.slots && <span className="text-[10.5px] text-[var(--slate)]">{r.slots}</span>}
        </span>
      </span>
    </div>
  );

  const noDriver = fleet.filter((v) => !driverOf(v)).length;
  const unassigned = pool.length;

  return (
    <div className="mb-[18px] rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
      <div className="mb-1 flex flex-wrap items-center gap-2.5">
        <h3 className="font-display text-base font-extrabold">Tournées du jour</h3>
        {unassigned > 0 && <span className="rounded-[40px] bg-[var(--critical-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--critical)]">{unassigned} point{unassigned > 1 ? "s" : ""} sans véhicule</span>}
        {noDriver > 0 && <span className="rounded-[40px] bg-[var(--warn-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--warn)]">{noDriver} véhicule{noDriver > 1 ? "s" : ""} sans conducteur</span>}
        {unassigned === 0 && noDriver === 0 && !loading && !err && <span className="rounded-[40px] bg-[var(--good-bg)] px-2.5 py-0.5 text-[11.5px] font-bold text-[var(--good)]">Tout est affecté</span>}
      </div>
      <p className="mb-3 text-[11.5px] text-[var(--slate)] italic">
        {canEdit ? "Glisse un point sur un véhicule, d'un véhicule à l'autre, ou vers le haut / le bas pour changer l'ordre. Pour voir les horaires et l'itinéraire d'une tournée, choisis-la avec « Voir l'itinéraire »." : "Lecture seule : seuls les administrateurs de la ville modifient les tournées."}
      </p>
      {err && <div className="mb-3 rounded-xl bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--critical)]">Chargement impossible : {err}</div>}
      {msg && <div className="mb-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">{msg}</div>}
      {loading && !err && <div className="py-4 text-center text-[13px] text-[var(--slate)]">Chargement…</div>}
      {!err && !loading && (
        <div className="grid gap-3 overflow-x-auto pb-1" style={{ gridTemplateColumns: `repeat(${fleet.length + 1}, minmax(230px, 1fr))` }}>
          {/* points du jour */}
          <div
            onDragOver={(e) => allow(e, "pool")}
            onDrop={(e) => {
              e.preventDefault();
              dropOn(null, null);
            }}
            className={`flex min-w-0 flex-col gap-2 rounded-2xl border-[1.5px] border-dashed p-2.5 ${over === "pool" ? "border-[var(--turquoise)] bg-[var(--input-bg)]" : "border-[var(--border)] bg-[var(--input-bg)]"}`}
          >
            <div className="font-display text-[14px] font-extrabold text-[var(--navy)]">Points du jour</div>
            <div className="text-[10.5px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase">Créés, sans véhicule ({pool.length})</div>
            {pool.length === 0 && <div className="rounded-xl border border-dashed border-[var(--border)] px-2.5 py-3 text-center text-[12px] text-[var(--slate)]">Tout est affecté à un véhicule.</div>}
            {pool.map((r) => card(r, null, null))}
            <div className="mt-1 text-[10.5px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase">Possibles ce jour-là ({possibles.length})</div>
            {possibles.length === 0 && <div className="rounded-xl border border-dashed border-[var(--border)] px-2.5 py-3 text-center text-[12px] text-[var(--slate)]">Aucun autre partenaire avec un créneau ce jour-là.</div>}
            {possibles.map((p) => (
              <div
                key={p.key}
                draggable={canEdit}
                onDragStart={() => (drag.current = { type: "place", key: p.key })}
                onDragEnd={() => setOver(null)}
                className={`flex items-start gap-2 rounded-xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] px-2.5 py-2 ${canEdit ? "cursor-grab" : ""}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] leading-tight font-bold text-[var(--navy)]">{p.name}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1">
                    <span className={`rounded-[40px] px-1.5 py-px text-[10px] font-bold ${KIND_CLS[p.kind]}`}>{KIND_LABEL[p.kind]}</span>
                    <span className="text-[10.5px] text-[var(--slate)]">{slotText(p.creneaux, iso)}</span>
                  </span>
                </span>
              </div>
            ))}
          </div>

          {/* une colonne par véhicule */}
          {fleet.map((v) => {
            const list = tour(v.id);
            const driver = driverOf(v);
            const sel = v.id === selectedId;
            return (
              <div
                key={v.id}
                onDragOver={(e) => allow(e, "v:" + v.id)}
                onDrop={(e) => {
                  e.preventDefault();
                  dropOn(v.id, null);
                }}
                className={`flex min-w-0 flex-col gap-2 rounded-2xl border-2 p-2.5 ${over === "v:" + v.id ? "bg-[var(--input-bg)]" : "bg-[var(--card)]"}`}
                style={{ borderColor: over === "v:" + v.id ? "var(--turquoise)" : v.color, boxShadow: sel ? `0 0 0 3px ${v.color}55` : undefined }}
              >
                <div className="-mx-2.5 -mt-2.5 flex items-center gap-2 rounded-t-[13px] px-2.5 py-2 text-white" style={{ background: v.color }}>
                  <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-white text-[24px] leading-none" aria-hidden>{v.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-display text-[15px] font-extrabold" title={v.name}>{v.name}</span>
                    <span className="block truncate text-[11px] font-semibold opacity-90">{[v.cubage ? `${v.cubage} m³` : null, v.plate].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span className="flex-none rounded-[40px] bg-white/25 px-2 py-px text-[10.5px] font-bold">{list.length} arrêt{list.length > 1 ? "s" : ""}</span>
                </div>
                <select
                  value={driver}
                  disabled={!canEdit}
                  onChange={(e) => void setDriver(v.id, e.target.value)}
                  aria-label={`Conducteur de ${v.name}`}
                  className={`w-full rounded-[10px] border-[1.5px] px-2 py-1.5 text-[12.5px] font-semibold text-[var(--navy)] outline-none focus:border-[var(--turquoise)] ${driver ? "border-[var(--border)] bg-[var(--input-bg)]" : "border-[var(--warn)] bg-[var(--warn-bg)]"}`}
                >
                  <option value="">Conducteur : à choisir</option>
                  {drivers.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
                <div className="flex min-h-[40px] flex-col gap-2">
                  {list.length === 0 && <div className="rounded-xl border border-dashed border-[var(--border)] px-2.5 py-3 text-center text-[12px] text-[var(--slate)]">Glisse des points ici.</div>}
                  {list.map((r, i) => card(r, i + 1, v.id, v.color))}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(v.id);
                    window.setTimeout(() => document.getElementById("tour-detail")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
                  }}
                  className="mt-auto rounded-[40px] border-[1.5px] px-3 py-1.5 font-display text-[12.5px] font-bold"
                  style={sel ? { background: v.color, borderColor: v.color, color: "#fff" } : { borderColor: v.color, color: v.color }}
                >
                  {sel ? "Itinéraire affiché ↓" : "Voir l'itinéraire"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
