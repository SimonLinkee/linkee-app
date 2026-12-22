// Repères visuels des tournées (Planning à plusieurs véhicules) : une couleur par véhicule et une icône selon son gabarit.

// Couleurs bien distinctes entre elles, assez foncées pour un texte blanc.
const TOUR_COLORS = ["#1d4ed8", "#d9480f", "#15803d", "#7e22ce", "#be185d", "#0e7490", "#854d0e", "#b91c1c", "#4338ca", "#4d7c0f"];
export const NO_TOUR_COLOR = "#6b7280";

/** `index` = rang du véhicule parmi tous ceux de la ville (ordre de création) : sa couleur ne change pas quand un autre passe hors service. */
export const tourColor = (index: number) => TOUR_COLORS[Math.max(0, index) % TOUR_COLORS.length];

/** Icône selon le cubage (prioritaire) puis le type saisis dans Flotte. */
export function vehicleIcon(type?: string | null, cubage?: number | null): string {
  if (type === "Vélo cargo") return "🚲";
  if (type === "Voiture") return "🚗";
  if (cubage) return cubage >= 25 ? "🚛" : cubage >= 15 ? "🚚" : "🚐"; // 20 m³ → 🚚, fourgon 12 m³ → 🚐
  if (type === "Camion") return "🚚";
  if (type === "Camionnette / fourgon") return "🚐";
  return "🚘";
}
