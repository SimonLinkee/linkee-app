"use client";

import { useEffect, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { geocode, type LatLng } from "@/lib/geocode";

export type TourLayer = {
  /** null = arrêts sans véhicule */
  vehicleId: string | null;
  points: { lat: number; lng: number; name: string; num: number; time: string | null; drop: boolean }[];
  /** tracé routier, ou lignes droites tant qu'il n'est pas calculé (vide pour les arrêts sans véhicule) */
  path: [number, number][];
};

type Stop = { vehicleId: string | null; name: string; kind: string; address: string; time: string | null; cancelled: boolean };
type Rel = { name: string; address: string | null };
type Db = { kind: string; label: string | null; status: string; scheduled_time: string | null; vehicle_id: string | null; address?: string | null; partners: Rel | Rel[] | null; beneficiaries: Rel | Rel[] | null };
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/** Tous les arrêts du jour, tournée par tournée, placés sur la carte avec leur itinéraire : sert la vue « Toutes les tournées ». */
export function useTourMap(
  supabase: SupabaseClient,
  { enabled, cityId, iso, refreshKey, depot, stockAddress, dumpAddress, skip }: {
    enabled: boolean;
    cityId: string | null | undefined;
    iso: string;
    refreshKey: number;
    depot: LatLng | undefined;
    stockAddress: string;
    dumpAddress: string;
    /** tournée dont la page calcule déjà l'itinéraire */
    skip: string | null;
  },
): TourLayer[] {
  const [data, setData] = useState<{ key: string; stops: Stop[] } | null>(null);
  const [geo, setGeo] = useState<Record<string, LatLng>>({});
  const [routes, setRoutes] = useState<Record<string, [number, number][]>>({});
  const asked = useRef(new Set<string>());
  const key = `${cityId}|${iso}`;

  useEffect(() => {
    if (!enabled || !cityId) return;
    let live = true;
    (async () => {
      const { data: rows, error } = await supabase
        .from("collectes")
        .select("kind,label,status,scheduled_time,vehicle_id,address,partners(name,address),beneficiaries(name,address)")
        .eq("city_id", cityId)
        .eq("scheduled_date", iso)
        .eq("source", "planning")
        .order("sort_order");
      if (!live || error) return;
      const stops = ((rows ?? []) as unknown as Db[]).map((r): Stop => {
        const rel = one(r.partners) ?? one(r.beneficiaries);
        return {
          vehicleId: r.vehicle_id,
          name: rel?.name ?? r.label ?? "Point de tournée",
          kind: r.kind,
          address: r.kind === "mission" ? (r.address ?? "") : (rel?.address ?? (r.kind === "stock" ? stockAddress : r.kind === "dechetterie" ? dumpAddress : "")),
          time: r.scheduled_time ? r.scheduled_time.slice(0, 5) : null,
          cancelled: r.status === "annule",
        };
      });
      setData({ key: `${cityId}|${iso}`, stops });
      const found: Record<string, LatLng> = {};
      for (const a of new Set(stops.map((s) => s.address).filter(Boolean))) {
        const g = await geocode(a);
        if (g) found[a] = g;
      }
      if (live) setGeo((prev) => ({ ...prev, ...found }));
    })();
    return () => {
      live = false;
    };
  }, [supabase, enabled, cityId, iso, refreshKey, stockAddress, dumpAddress]);

  const stops = enabled && data?.key === key ? data.stops : [];
  const ids = Array.from(new Set(stops.map((s) => s.vehicleId)));
  const built = ids.map((vehicleId) => {
    // le numéro est le rang dans la tournée, arrêts annulés compris : le même que dans le tableau et la liste
    const points = stops
      .filter((s) => s.vehicleId === vehicleId)
      .flatMap((s, i) => (!s.cancelled && geo[s.address] ? [{ ...geo[s.address], name: s.name, num: i + 1, time: s.time, drop: s.kind === "dropoff" }] : []));
    const pts: LatLng[] = vehicleId && depot && points.length ? [depot, ...points.map((p) => ({ lat: p.lat, lng: p.lng })), depot] : [];
    return { vehicleId, points, pts, routeKey: pts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join("|") };
  });
  const missing = built.filter((b) => b.vehicleId !== skip && b.pts.length >= 2 && b.pts.length <= 30 && !routes[b.routeKey]);

  useEffect(() => {
    for (const b of missing) {
      if (asked.current.has(b.routeKey)) continue;
      asked.current.add(b.routeKey);
      (async () => {
        try {
          const res = await fetch("/api/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: b.pts }) });
          const json = await res.json();
          if (!res.ok) throw new Error(json.error);
          setRoutes((prev) => ({ ...prev, [b.routeKey]: json.geometry }));
        } catch {
          asked.current.delete(b.routeKey); // lignes droites en attendant, nouvel essai au prochain affichage
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing.map((b) => b.routeKey).join(";")]);

  return built.map((b) => ({ vehicleId: b.vehicleId, points: b.points, path: routes[b.routeKey] ?? b.pts.map((p) => [p.lat, p.lng] as [number, number]) }));
}
