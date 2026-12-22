"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dayTours, type TourVehicle } from "@/lib/tournees";
import { tourColor } from "@/lib/tourStyle";

export type PlanTour = { number: number; color: string; vehicle: TourVehicle | null; driverId: string | null };
type Saved = { number: number; vehicle_id: string | null; driver_id: string | null };

/** Les tournées numérotées du jour affiché, avec leur véhicule et leur conducteur, et le moyen d'en changer. */
export function useDayTours(supabase: SupabaseClient, { cityId, iso, fleet, enabled, refreshKey }: { cityId: string | null | undefined; iso: string; fleet: TourVehicle[]; enabled: boolean; refreshKey: number }) {
  const [state, setState] = useState<{ key: string; saved: Saved[]; last: number } | null>(null);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const key = `${cityId}|${iso}`;

  useEffect(() => {
    if (!enabled || !cityId) return;
    let live = true;
    (async () => {
      const [rows, stop] = await Promise.all([
        supabase.from("day_tours").select("number,vehicle_id,driver_id").eq("city_id", cityId).eq("day", iso),
        // une tournée garde sa colonne tant qu'elle a des arrêts, même si un véhicule est sorti du service entre-temps
        supabase.from("collectes").select("tour_no").eq("city_id", cityId).eq("scheduled_date", iso).eq("source", "planning").not("tour_no", "is", null).order("tour_no", { ascending: false }).limit(1),
      ]);
      if (!live) return;
      setError(rows.error?.message ?? null);
      if (rows.error) return;
      setState({ key: `${cityId}|${iso}`, saved: (rows.data ?? []) as Saved[], last: (stop.data?.[0] as { tour_no: number } | undefined)?.tour_no ?? 0 });
    })();
    return () => {
      live = false;
    };
  }, [supabase, cityId, iso, enabled, refreshKey, tick]);

  const current = enabled && state?.key === key ? state : null;
  const list = current ? dayTours(fleet, current.saved) : [];
  for (let n = 1; current && n <= current.last; n++) if (!list.some((t) => t.number === n)) list.push({ number: n, vehicleId: null, driverId: null });
  const tours: PlanTour[] = list
    .sort((a, b) => a.number - b.number)
    .map((t) => ({ number: t.number, color: tourColor(t.number), vehicle: fleet.find((v) => v.id === t.vehicleId) ?? null, driverId: t.driverId }));

  /** Change le véhicule ou le conducteur d'une tournée (échange s'il est déjà pris). Renvoie le message d'erreur éventuel. */
  async function setTour(number: number, field: "vehicle" | "driver", value: string | null): Promise<string | null> {
    const { error } = await supabase.rpc("set_day_tour", { p_city: cityId, p_day: iso, p_number: number, p_field: field, p_value: value });
    setTick((t) => t + 1);
    return error?.message ?? null;
  }

  return { tours, error, setTour };
}
