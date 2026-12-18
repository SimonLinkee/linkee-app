// Collectes réalisées dont la VALEUR DU DON n'est pas confirmée (ni prix dans la grille, ni valeur saisie, ni document relié).
// Une telle collecte ne peut pas entrer dans un Cerfa : l'antenne doit aller chercher l'info auprès du partenaire.
// La règle de « sans valeur » est celle du tableau de bord (summarize dans stats.ts) : une seule définition pour tout le monde.
import type { SupabaseClient } from "@supabase/supabase-js";
import { STAT_SELECT, SUBCAT_SELECT, subMap, summarize, type StatRow, type SubCat, type Summary } from "@/lib/stats";
import { parisYmd } from "@/lib/cerfa";

/** Au bout de combien de jours sans valeur le Responsable d'antenne est prévenu (cloche), sans aucun mail au partenaire. */
export const VALUE_ALERT_DELAY_DAYS = 3;

export type PendingValue = Summary["sansValeurRows"][number] & { daysAgo: number; overdue: boolean };

const dayNumber = (iso: string) => Math.floor(new Date(iso + "T00:00:00Z").getTime() / 86400000);

export const normalizeSubs = (list: SubCat[]) => list.map((s) => ({ ...s, unit_price: s.unit_price == null ? null : Number(s.unit_price), unit_weight_kg: s.unit_weight_kg == null ? null : Number(s.unit_weight_kg) }));

/** Les collectes réalisées sans valeur parmi `rows`, les plus anciennes d'abord ; `overdue` = le délai d'alerte est dépassé. */
export function pendingValues(rows: StatRow[], subs: Map<string, SubCat>, today = parisYmd(new Date())): PendingValue[] {
  return summarize(rows, subs)
    .sansValeurRows.map((r) => {
      const daysAgo = Math.max(0, dayNumber(today) - dayNumber(r.date));
      return { ...r, daysAgo, overdue: daysAgo >= VALUE_ALERT_DELAY_DAYS };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Charge les collectes réalisées d'un partenaire et renvoie celles dont la valeur est à confirmer. */
export async function loadPartnerPendingValues(supabase: SupabaseClient, partnerId: string): Promise<{ rows: PendingValue[]; error: string | null }> {
  const [c, s] = await Promise.all([
    supabase.from("collectes").select(STAT_SELECT).eq("partner_id", partnerId).eq("status", "collecte").order("scheduled_date", { ascending: false }).limit(1500),
    supabase.from("partner_subcategories").select(SUBCAT_SELECT).eq("partner_id", partnerId),
  ]);
  if (c.error) return { rows: [], error: c.error.message };
  const subs = subMap(normalizeSubs((s.data ?? []) as unknown as SubCat[]));
  return { rows: pendingValues((c.data ?? []) as unknown as StatRow[], subs), error: null };
}
