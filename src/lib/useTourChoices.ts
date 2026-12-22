"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCityTours, tourName, toursOfDriver } from "@/lib/tournees";

export type TourChoice = { number: number; label: string };

/**
 * Choix de la tournée qui charge une sortie de stock. `multi` est faux dans une ville à une seule tournée : rien à choisir.
 * `mineOnly` (conducteur) : uniquement sa tournée ce jour-là, choisie d'office s'il n'en a qu'une.
 */
export function useTourChoices(supabase: SupabaseClient, cityId: string | null | undefined, day: string, mineOnly = false) {
  const [state, setState] = useState<{ key: string; multi: boolean; choices: TourChoice[] } | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const key = `${cityId}|${day}`;
  useEffect(() => {
    if (!cityId || !day) return;
    let live = true;
    (async () => {
      const uid = mineOnly ? (await supabase.auth.getUser()).data.user?.id : null;
      if (mineOnly && !uid) return;
      const { tours } = await loadCityTours(supabase, cityId, day, day);
      if (!live || !tours) return;
      const list = uid ? toursOfDriver(tours, day, uid) : tours.toursOn(day);
      setState({
        key: `${cityId}|${day}`,
        multi: tours.multi,
        choices: list.map((t) => ({ number: t.number, label: tourName(t.number, tours.fleet.find((v) => v.id === t.vehicleId)) })),
      });
    })();
    return () => {
      live = false;
    };
  }, [supabase, cityId, day, mineOnly]);
  const current = state && state.key === key ? state : null;
  const choices = current?.choices ?? [];
  const tourNo = choices.some((c) => c.number === picked) ? picked : mineOnly && choices.length === 1 ? choices[0].number : null;
  return { multi: current?.multi ?? false, choices, tourNo, setTourNo: setPicked, tourLabel: choices.find((c) => c.number === tourNo)?.label ?? "" };
}
