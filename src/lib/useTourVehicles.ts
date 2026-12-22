"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadDriverTours, loadTourVehicles, type TourVehicle } from "@/lib/tournees";

/** Choix du véhicule qui charge une sortie de stock. `vehicles` est vide dans une ville à une seule tournée : rien à choisir. */
export function useTourVehicles(supabase: SupabaseClient, cityId: string | null | undefined) {
  const [state, setState] = useState<{ cityId: string; vehicles: TourVehicle[] } | null>(null);
  const [picked, setPicked] = useState("");
  useEffect(() => {
    if (!cityId) return;
    let live = true;
    void loadTourVehicles(supabase, cityId).then((vehicles) => {
      if (live) setState({ cityId, vehicles });
    });
    return () => {
      live = false;
    };
  }, [supabase, cityId]);
  const vehicles = state && state.cityId === cityId ? state.vehicles : [];
  // un véhicule choisi dans une autre ville ne compte pas
  const vehicleId = vehicles.some((v) => v.id === picked) ? picked : "";
  return { vehicles, vehicleId, setVehicleId: setPicked, vehicleName: vehicles.find((v) => v.id === vehicleId)?.name ?? "" };
}

/** Côté conducteur : uniquement le ou les véhicules qui lui sont attribués ce jour-là (un seul = choisi d'office). */
export function useMyVehicles(supabase: SupabaseClient, cityId: string | null | undefined, day: string) {
  const [state, setState] = useState<{ key: string; multi: boolean; vehicles: TourVehicle[] } | null>(null);
  const [picked, setPicked] = useState("");
  const key = `${cityId}|${day}`;
  useEffect(() => {
    if (!cityId || !day) return;
    let live = true;
    (async () => {
      const { data } = await supabase.auth.getUser();
      if (!data.user) return;
      const { tours } = await loadDriverTours(supabase, cityId, data.user.id, day, day);
      if (live && tours) setState({ key: `${cityId}|${day}`, multi: tours.multi, vehicles: tours.vehiclesOn(day) });
    })();
    return () => {
      live = false;
    };
  }, [supabase, cityId, day]);
  const current = state && state.key === key ? state : null;
  const vehicles = current?.vehicles ?? [];
  const vehicleId = vehicles.some((v) => v.id === picked) ? picked : vehicles.length === 1 ? vehicles[0].id : "";
  return { multi: current?.multi ?? false, vehicles, vehicleId, setVehicleId: setPicked, vehicleName: vehicles.find((v) => v.id === vehicleId)?.name ?? "" };
}
