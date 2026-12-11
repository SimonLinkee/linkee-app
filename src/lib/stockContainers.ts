/**
 * Type de contenant d'une ligne de stock.
 * « Colis » : saisie détaillée (unités par colis × poids d'une unité).
 * Tout autre contenant (palette, caisse…) : on saisit le nombre de contenants et le POIDS TOTAL d'un contenant.
 * En base, un contenant « au poids » est stocké comme 1 unité (upc = 1) dont le poids (grammage, en g) est celui du contenant entier :
 * colis × upc × grammage reste égal au poids total, donc les sorties et annulations n'ont rien à savoir de cette règle.
 */
export const CONTAINERS = ["Colis", "Palette", "Caisse", "Bac", "Sac", "Autre"] as const;
export const DEFAULT_CONTAINER = "Colis";

const NAMES: Record<string, [string, string]> = {
  Colis: ["colis", "colis"],
  Palette: ["palette", "palettes"],
  Caisse: ["caisse", "caisses"],
  Bac: ["bac", "bacs"],
  Sac: ["sac", "sacs"],
  Autre: ["contenant", "contenants"],
};

/** Vrai si le poids se saisit « par contenant » (tout sauf le colis détaillé). */
export const isWeightMode = (container: string | null | undefined) => !!container && container !== DEFAULT_CONTAINER;

/** « palette » / « palettes » selon la quantité ; un contenant inconnu retombe sur « colis ». */
export function containerName(container: string | null | undefined, n = 2): string {
  const [one, many] = NAMES[container ?? DEFAULT_CONTAINER] ?? NAMES.Colis;
  return n === 1 ? one : many;
}
