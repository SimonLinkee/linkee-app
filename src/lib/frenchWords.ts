// Montant en toutes lettres (français), pour les reçus fiscaux.
const UNITS = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf"];
const TENS = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante"];

function below100(n: number): string {
  if (n < 20) return UNITS[n];
  const t = Math.floor(n / 10);
  const u = n % 10;
  if (t <= 6) return u === 0 ? TENS[t] : u === 1 ? `${TENS[t]} et un` : `${TENS[t]}-${UNITS[u]}`;
  if (t === 7) return n === 71 ? "soixante et onze" : `soixante-${UNITS[n - 60]}`;
  return n === 80 ? "quatre-vingts" : `quatre-vingt-${UNITS[n - 80]}`;
}

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h === 0) return below100(r);
  const cent = h === 1 ? "cent" : `${UNITS[h]} cent${r === 0 ? "s" : ""}`;
  return r === 0 ? cent : `${cent} ${below100(r)}`;
}

/** Nombre entier en toutes lettres, de 0 à 999 999 999. */
export function numberInWords(n: number): string {
  if (n === 0) return UNITS[0];
  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const rest = n % 1000;
  const parts: string[] = [];
  if (millions) parts.push(`${below1000(millions)} million${millions > 1 ? "s" : ""}`);
  // « mille » est invariable, et « cent » / « vingt » ne prennent pas de s devant lui
  if (thousands) parts.push(thousands === 1 ? "mille" : `${below1000(thousands).replace(/(cent|vingt)s$/, "$1")} mille`);
  if (rest) parts.push(below1000(rest));
  return parts.join(" ");
}

/** « neuf mille quatre cent cinquante-quatre euros et cinquante centimes » */
export function amountInWords(amount: number): string {
  const total = Math.round(amount * 100);
  const euros = Math.floor(total / 100);
  const cents = total % 100;
  const unit = euros >= 1_000_000 && euros % 1_000_000 === 0 ? "d'euros" : euros > 1 ? "euros" : "euro";
  const main = `${numberInWords(euros)} ${unit}`;
  return cents ? `${main} et ${numberInWords(cents)} centime${cents > 1 ? "s" : ""}` : main;
}
