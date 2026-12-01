// Annulation d'une collecte par le partenaire : possible jusqu'à 1 heure avant l'heure prévue (heure de Paris).
// La règle est appliquée par la base (migration 096) ; ce calcul ne sert qu'à afficher ou masquer le bouton.

export const CANCEL_PHONE = "07 87 65 42 60";
const MIN_BEFORE_MS = 60 * 60 * 1000;

/** Décalage entre l'heure de Paris et UTC à un instant donné (1 h l'hiver, 2 h l'été). */
function parisOffsetMs(t: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t));
  const g = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(t / 1000) * 1000;
}

/** L'instant (ms) où commence la collecte du jour `date` (AAAA-MM-JJ) à l'heure `time` (HH:MM, heure de Paris ; minuit si absente). */
export function parisInstant(date: string, time: string | null | undefined): number {
  const guess = Date.parse(`${date}T${(time || "00:00").slice(0, 5)}:00Z`);
  const first = guess - parisOffsetMs(guess);
  return guess - parisOffsetMs(first);
}

/** Vrai tant qu'il reste plus d'1 heure avant la collecte (et qu'elle est encore « à faire »). */
export function canCancelCollecte(date: string, time: string | null | undefined, status: string, now: number = Date.now()): boolean {
  return status === "todo" && now <= parisInstant(date, time) - MIN_BEFORE_MS;
}
