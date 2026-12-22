// Planning à plusieurs véhicules (migration 120) : qui conduit quel véhicule, et quels arrêts voit un conducteur.
// La même règle existe côté base (fonction tour_drivers de la migration 121) : les garder identiques.
import type { SupabaseClient } from "@supabase/supabase-js";

export type TourVehicle = { id: string; name: string; plate: string | null; assigned_to: string | null; rented: boolean };

/** Un véhicule compte dans les tournées s'il est « En service » dans Flotte (valeur par défaut). */
export const inService = (statut: string | null | undefined) => (statut ?? "En service") === "En service";

/**
 * Conducteur d'un véhicule un jour donné : le choix fait pour ce jour (éventuellement « personne »), sinon le conducteur
 * habituel de la fiche — sauf s'il a été placé sur un autre véhicule ce jour-là.
 * `dayDrivers` : véhicule → conducteur, pour les seuls choix enregistrés ce jour-là.
 */
export function driverFor(v: { id: string; assigned_to: string | null }, fleet: { id: string }[], dayDrivers: Record<string, string | null>): string | null {
  if (v.id in dayDrivers) return dayDrivers[v.id];
  if (!v.assigned_to) return null;
  return fleet.some((x) => dayDrivers[x.id] === v.assigned_to) ? null : v.assigned_to;
}

export type DriverTours = {
  /** la ville a plusieurs tournées (au moins 2 véhicules en service et migration 120 passée) */
  multi: boolean;
  /** véhicules attribués au conducteur ce jour-là (toujours vide si la ville n'a qu'une tournée) */
  vehiclesOn: (day: string) => TourVehicle[];
};

const SINGLE: DriverTours = { multi: false, vehiclesOn: () => [] };

const toFleet = (data: unknown): TourVehicle[] =>
  ((data ?? []) as { id: string; name: string; plate: string | null; assigned_to: string | null; fiche: { statut?: string; rented?: boolean } | null }[])
    .filter((v) => inService(v.fiche?.statut))
    .map((v) => ({ id: v.id, name: v.name, plate: v.plate, assigned_to: v.assigned_to, rented: !!v.fiche?.rented }));
const fleetQuery = (supabase: SupabaseClient, cityId: string) => supabase.from("vehicles").select("id,name,plate,assigned_to,fiche").eq("city_id", cityId).order("created_at");

/** Les véhicules entre lesquels choisir (pour une sortie de stock) : vide si la ville n'a qu'une tournée. */
export async function loadTourVehicles(supabase: SupabaseClient, cityId: string): Promise<TourVehicle[]> {
  const fleet = toFleet((await fleetQuery(supabase, cityId)).data);
  if (fleet.length < 2) return [];
  const probe = await supabase.from("vehicle_day_drivers").select("vehicle_id").limit(1); // migration 120 passée ?
  return probe.error ? [] : fleet;
}

/** Charge les attributions d'un conducteur entre deux dates. En cas d'erreur, ne rien afficher plutôt que toute la ville. */
export async function loadDriverTours(
  supabase: SupabaseClient,
  cityId: string,
  userId: string,
  from: string,
  to: string,
): Promise<{ tours: DriverTours; error: null } | { tours: null; error: { message: string } }> {
  const vq = await fleetQuery(supabase, cityId);
  if (vq.error) return { tours: null, error: vq.error };
  const fleet = toFleet(vq.data);
  if (fleet.length < 2) return { tours: SINGLE, error: null };
  const dq = await supabase.from("vehicle_day_drivers").select("vehicle_id,day,driver_id").gte("day", from).lte("day", to);
  if (dq.error) {
    // table absente = migration 120 pas encore passée : on reste sur une seule tournée
    if (["PGRST205", "42P01"].includes(dq.error.code)) return { tours: SINGLE, error: null };
    return { tours: null, error: dq.error };
  }
  const byDay: Record<string, Record<string, string | null>> = {};
  for (const r of (dq.data ?? []) as { vehicle_id: string; day: string; driver_id: string | null }[]) (byDay[r.day] ??= {})[r.vehicle_id] = r.driver_id;
  return { tours: { multi: true, vehiclesOn: (day) => fleet.filter((v) => driverFor(v, fleet, byDay[day] ?? {}) === userId) }, error: null };
}

/**
 * Les arrêts que ce conducteur doit voir : ceux des véhicules qui lui sont attribués ce jour-là.
 * Exception : un jour passé où aucun arrêt n'a été réparti (avant la mise en place des tournées) reste visible en entier,
 * pour pouvoir compléter les saisies.
 */
export function onlyMine<T extends { vehicle_id?: string | null }>(tours: DriverTours, rows: T[], dayOf: (r: T) => string, todayIso: string): T[] {
  if (!tours.multi) return rows;
  const dispatched = new Set(rows.filter((r) => r.vehicle_id).map(dayOf));
  return rows.filter((r) => {
    const day = dayOf(r);
    if (day < todayIso && !dispatched.has(day)) return true;
    return tours.vehiclesOn(day).some((v) => v.id === r.vehicle_id);
  });
}
