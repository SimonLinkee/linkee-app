// Planning à plusieurs véhicules (migration 123) : des tournées NUMÉROTÉES ; chaque jour, chacune a un véhicule et un
// conducteur, qu'on peut échanger. La même règle existe côté base (day_tour_list, tour_drivers) : les garder identiques.
import type { SupabaseClient } from "@supabase/supabase-js";
import { vehicleIcon } from "@/lib/tourStyle";

export type TourVehicle = { id: string; name: string; plate: string | null; assigned_to: string | null; rented: boolean; cubage: number | null; icon: string };
export type SavedTour = { day: string; number: number; vehicle_id: string | null; driver_id: string | null };
export type DayTour = { number: number; vehicleId: string | null; driverId: string | null };

/** Un véhicule compte dans les tournées s'il est « En service » dans Flotte (valeur par défaut). */
export const inService = (statut: string | null | undefined) => (statut ?? "En service") === "En service";

/**
 * Les tournées d'un jour. Sans choix enregistré ce jour-là : la tournée n° N a le N-ième véhicule en service et son
 * conducteur habituel. Dès qu'un choix est fait, seuls les choix enregistrés comptent.
 * `fleet` : véhicules en service, dans l'ordre de création ; `saved` : les lignes de day_tours de ce jour.
 */
export function dayTours(fleet: { id: string; assigned_to: string | null }[], saved: { number: number; vehicle_id: string | null; driver_id: string | null }[]): DayTour[] {
  if (!saved.length) return fleet.map((v, i) => ({ number: i + 1, vehicleId: v.id, driverId: v.assigned_to }));
  const rows: DayTour[] = saved.map((s) => ({ number: s.number, vehicleId: fleet.some((v) => v.id === s.vehicle_id) ? s.vehicle_id : null, driverId: s.driver_id }));
  fleet.forEach((_, i) => {
    if (!rows.some((r) => r.number === i + 1)) rows.push({ number: i + 1, vehicleId: null, driverId: null });
  });
  return rows.sort((a, b) => a.number - b.number);
}

export const tourName = (number: number, vehicle?: { name: string; icon: string } | null) => `Tournée ${number}${vehicle ? ` · ${vehicle.icon} ${vehicle.name}` : ""}`;

export type CityTours = {
  /** la ville a plusieurs tournées (au moins 2 véhicules en service et migration 123 passée) */
  multi: boolean;
  fleet: TourVehicle[];
  /** toujours vide si la ville n'a qu'une tournée */
  toursOn: (day: string) => DayTour[];
};

const SINGLE: CityTours = { multi: false, fleet: [], toursOn: () => [] };

type VehicleRow = { id: string; name: string; plate: string | null; assigned_to: string | null; fiche: { statut?: string; rented?: boolean; type?: string; cubage?: number | string | null } | null };
export const toFleet = (data: unknown): TourVehicle[] =>
  ((data ?? []) as VehicleRow[])
    .filter((v) => inService(v.fiche?.statut))
    .map((v) => {
      const cubage = Number(v.fiche?.cubage) || null;
      return { id: v.id, name: v.name, plate: v.plate, assigned_to: v.assigned_to, rented: !!v.fiche?.rented, cubage, icon: vehicleIcon(v.fiche?.type, cubage) };
    });
export const fleetQuery = (supabase: SupabaseClient, cityId: string) => supabase.from("vehicles").select("id,name,plate,assigned_to,fiche").eq("city_id", cityId).order("created_at").order("id");

/** La table des tournées n'existe pas : la migration 123 n'est pas encore passée. */
export const missingTours = (code: string | undefined) => code === "PGRST205" || code === "42P01";

/** Charge les tournées d'une ville entre deux dates. En cas d'erreur, ne rien afficher plutôt que toute la ville. */
export async function loadCityTours(
  supabase: SupabaseClient,
  cityId: string,
  from: string,
  to: string,
): Promise<{ tours: CityTours; error: null } | { tours: null; error: { message: string } }> {
  const vq = await fleetQuery(supabase, cityId);
  if (vq.error) return { tours: null, error: vq.error };
  const fleet = toFleet(vq.data);
  if (fleet.length < 2) return { tours: SINGLE, error: null };
  const dq = await supabase.from("day_tours").select("day,number,vehicle_id,driver_id").eq("city_id", cityId).gte("day", from).lte("day", to);
  if (dq.error) return missingTours(dq.error.code) ? { tours: SINGLE, error: null } : { tours: null, error: dq.error };
  const saved = (dq.data ?? []) as SavedTour[];
  return { tours: { multi: true, fleet, toursOn: (day) => dayTours(fleet, saved.filter((s) => s.day === day)) }, error: null };
}

/** La ou les tournées dont cette personne est le conducteur ce jour-là. */
export const toursOfDriver = (tours: CityTours, day: string, userId: string) => tours.toursOn(day).filter((t) => t.driverId === userId);

/**
 * Les arrêts que ce conducteur doit voir : ceux de sa tournée ce jour-là.
 * Exception : un jour passé où aucun arrêt n'a été réparti (avant la mise en place des tournées) reste visible en entier,
 * pour pouvoir compléter les saisies.
 */
export function onlyMine<T extends { tour_no?: number | null }>(tours: CityTours, userId: string, rows: T[], dayOf: (r: T) => string, todayIso: string): T[] {
  if (!tours.multi) return rows;
  const dispatched = new Set(rows.filter((r) => r.tour_no).map(dayOf));
  return rows.filter((r) => {
    const day = dayOf(r);
    if (day < todayIso && !dispatched.has(day)) return true;
    return toursOfDriver(tours, day, userId).some((t) => t.number === r.tour_no);
  });
}
