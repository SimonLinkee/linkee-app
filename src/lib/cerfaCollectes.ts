// Les collectes d'un partenaire, regroupées par jour, avec la valeur du don à reporter sur un reçu.
// Même ordre de priorité que la création automatique des Cerfa : justificatif, puis valeur confirmée, puis déclaration.
import { itemValue, type StatRow, type SubCat } from "@/lib/stats";

export type DonSource = "justificatif" | "valeur saisie" | "déclaration" | "grille" | null;
export type DonDay = { day: string; ids: string[]; kg: number; value: number | null; source: DonSource; covered: boolean };
export type DonInputs = {
  collectes: StatRow[];
  subs: Map<string, SubCat>;
  bakery: boolean;
  grid: boolean; // partenaire valorisé avec la grille de produits
  documents: { day: string; amount: number }[]; // justificatifs de don non reliés collecte par collecte
  declarations: { day: string; value: number }[];
  covered: Set<string>; // collectes déjà comptées dans un Cerfa
};

const cents = (n: number) => Math.round(n * 100) / 100;

export function donDays({ collectes, subs, bakery, grid, documents, declarations, covered }: DonInputs): DonDay[] {
  const byDay = new Map<string, StatRow[]>();
  for (const c of collectes) byDay.set(c.scheduled_date, [...(byDay.get(c.scheduled_date) ?? []), c]);
  return [...byDay.entries()]
    .map(([day, list]) => {
      let kg = 0;
      let typed = 0;
      let priced = 0;
      for (const c of list) {
        const fromGrid = (c.collecte_items ?? []).reduce((s, it) => s + (bakery || grid ? itemValue(it, subs).value : 0), 0);
        for (const it of c.collecte_items ?? []) kg += Number(it.kg) || 0;
        if (c.don_value != null) typed += Number(c.don_value);
        priced += c.don_value != null ? Number(c.don_value) : fromGrid;
      }
      const doc = bakery ? 0 : documents.filter((d) => d.day === day).reduce((s, d) => s + d.amount, 0);
      const declared = bakery ? 0 : declarations.filter((d) => d.day === day).reduce((s, d) => s + d.value, 0);
      // boulangerie : uniquement ses produits (valeur saisie ou barème)
      const picks: [number, DonSource][] = bakery
        ? [[priced, typed > 0 ? "valeur saisie" : "grille"]]
        : [[doc, "justificatif"], [typed > 0 ? priced : 0, "valeur saisie"], [declared, "déclaration"], [priced, "grille"]];
      const found = picks.find(([v]) => v > 0);
      return { day, ids: list.map((c) => c.id!), kg: cents(kg), value: found ? cents(found[0]) : null, source: found?.[1] ?? null, covered: list.some((c) => covered.has(c.id!)) };
    })
    .sort((a, b) => b.day.localeCompare(a.day));
}
