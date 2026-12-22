"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadTourVehicles, type TourVehicle } from "@/lib/tournees";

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
