// Repères visuels des tournées (Planning à plusieurs véhicules) : une couleur par véhicule et une icône selon son gabarit.

// Teintes adoucies (peu saturées) mais distinctes entre elles, assez soutenues pour un texte blanc.
// Dans l'ordre : bleu, terre cuite, vert sauge, prune, vieux rose, bleu canard, ocre, brique, ardoise, olive.
const TOUR_COLORS = ["#4f749f", "#b0714f", "#568466", "#7e6b98", "#a5657a", "#47838a", "#8f7a45", "#a06060", "#656c96", "#6f7f4c"];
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
