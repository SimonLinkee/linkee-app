// Reçus fiscaux (Cerfa) : vocabulaire partagé entre l'espace partenaire, la fiche admin et la page Comptabilité.

export type CerfaFrequency = "inconnu" | "ponctuel" | "mensuel" | "trimestriel" | "annuel";
export const CERFA_FREQUENCIES: { k: CerfaFrequency; l: string }[] = [
  { k: "ponctuel", l: "Ponctuel (un Cerfa par justificatif de don)" },
  { k: "mensuel", l: "Mensuel" },
  { k: "trimestriel", l: "Trimestriel" },
  { k: "annuel", l: "Annuel (par défaut)" },
];

/** Les boulangeries déclarent des quantités (barème) : leur Cerfa est toujours annuel. */
export const isBakery = (category: string | null | undefined) => /boulang/i.test(category ?? "");

/** Une fréquence qui déclenche la création automatique des demandes de Cerfa (mois, trimestre, année civils). */
export const isAutoFrequency = (f: CerfaFrequency) => f === "mensuel" || f === "trimestriel" || f === "annuel";

/** Fréquence d'émission d'une fiche partenaire (clé "cerfaFrequency" du jsonb) : ANNUELLE tant qu'elle n'est pas définie, et toujours annuelle pour une boulangerie. */
export function cerfaFrequencyOf(fiche: Record<string, unknown> | null | undefined, category?: string | null): CerfaFrequency {
  if (isBakery(category)) return "annuel";
  const v = fiche?.cerfaFrequency;
  return CERFA_FREQUENCIES.some((f) => f.k === v) ? (v as CerfaFrequency) : "annuel";
}

export type CerfaStatus = "generee" | "soumise" | "validee" | "emise" | "refusee" | "annulee";
export const CERFA_STATUS_LABEL: Record<CerfaStatus, string> = {
  generee: "Générée, à valider",
  soumise: "Soumise",
  validee: "Validée",
  emise: "Émise",
  refusee: "Refusée",
  annulee: "Annulée",
};
export const CERFA_STATUS_STYLE: Record<CerfaStatus, { bg: string; fg: string }> = {
  generee: { bg: "var(--warn-bg)", fg: "var(--warn)" },
  soumise: { bg: "var(--track)", fg: "var(--slate)" },
  validee: { bg: "rgba(42,120,214,.16)", fg: "#2a78d6" },
  emise: { bg: "var(--good-bg)", fg: "var(--good)" },
  refusee: { bg: "var(--critical-bg)", fg: "var(--critical)" },
  annulee: { bg: "var(--critical-bg)", fg: "var(--critical)" },
};

/** Une demande de Cerfa avec ses documents, telle que lue par le partenaire (et plus tard la Comptabilité). */
export type CerfaRequestRow = {
  id: string;
  partner_id: string;
  total_value: number | string;
  status: CerfaStatus;
  refusal_comment: string | null;
  created_at: string;
  issued_at: string | null;
  cerfa_path: string | null;
  cerfa_name: string | null;
  period_start?: string | null; // demande automatique (migration 087)
  period_end?: string | null;
  auto?: boolean;
  cerfa_request_documents: { document_id: string; active: boolean; documents: { name: string } | { name: string }[] | null }[] | null;
  cerfa_request_declarations?: { declaration_id: string; active: boolean }[] | null; // déclarations faites depuis le lien (migration 094)
};
export const CERFA_REQUEST_SELECT_BASE = "id,partner_id,total_value,status,refusal_comment,created_at,issued_at,cerfa_path,cerfa_name,cerfa_request_documents(document_id,active,documents(name))";
export const CERFA_REQUEST_SELECT_087 = CERFA_REQUEST_SELECT_BASE + ",period_start,period_end,auto";
export const CERFA_REQUEST_SELECT = CERFA_REQUEST_SELECT_087 + ",cerfa_request_declarations(declaration_id,active)";

export const cerfaDocNames = (r: CerfaRequestRow): string[] =>
  (r.cerfa_request_documents ?? []).map((d) => (Array.isArray(d.documents) ? d.documents[0]?.name : d.documents?.name) ?? "Document");

export const fmtEuro = (n: number | string) => `${(Number(n) || 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

/** Ouvre le Cerfa émis (coffre privé "cerfa") via un lien temporaire. */
export async function openCerfa(supabase: import("@supabase/supabase-js").SupabaseClient, path: string) {
  const { data, error } = await supabase.storage.from("cerfa").createSignedUrl(path, 120);
  if (error || !data) throw new Error(error?.message ?? "Ouverture impossible");
  window.open(data.signedUrl, "_blank", "noopener");
}

/* ---------- Envoi des Cerfa par mail (migration 064) ---------- */

type FicheContact = { type?: string; nom?: string; mail?: string; cerfa?: boolean };
export type CerfaRecipient = { email: string; label: string };

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export const isEmail = (s: string) => EMAIL_RE.test(s.trim());
/** Une ou plusieurs adresses valides, séparées par des virgules ou des points-virgules. */
export const splitEmails = (s: string) => s.split(/[;,]/).map((x) => x.trim()).filter(Boolean);
export const areEmails = (s: string) => splitEmails(s).length > 0 && splitEmails(s).every(isEmail);

/** Adresses où envoyer le Cerfa d'un partenaire : contact « administratif » d'abord, puis comptable / financier, puis les autres, puis l'adresse du compte. */
export function cerfaRecipients(fiche: Record<string, unknown> | null | undefined): CerfaRecipient[] {
  const contacts = (Array.isArray(fiche?.contacts) ? fiche!.contacts : []) as FicheContact[];
  const rank = (t?: string) => (/admin/i.test(t ?? "") ? 0 : /compta|financ/i.test(t ?? "") ? 1 : 2);
  const out: CerfaRecipient[] = [];
  const seen = new Set<string>();
  const add = (email: string | undefined, label: string) => {
    const e = (email ?? "").trim();
    if (!e || !isEmail(e) || seen.has(e.toLowerCase())) return;
    seen.add(e.toLowerCase());
    out.push({ email: e, label });
  };
  [...contacts].filter((c) => c.mail).sort((a, b) => rank(a.type) - rank(b.type)).forEach((c) => add(c.mail, [c.nom, c.type].filter(Boolean).join(" · ") || "Contact"));
  add(typeof fiche?.portalEmail === "string" ? fiche.portalEmail : undefined, "Adresse du compte partenaire");
  return out;
}

// EN PAUSE (décision de Simon, 23/12/2026) : l'appli ne PRODUIT aucun Cerfa, la comptabilité dépose les siens.
// Repasser à true pour réafficher le générateur (/comptabilite/generateur) et la validation des reçus générés.
export const CERFA_GENERATION_ENABLED: boolean = false;

/** Réglage d'envoi automatique d'une fiche : le Cerfa part par mail dès que la comptabilité l'a déposé, quelle que soit la fréquence (ponctuel compris). Activé par défaut, sauf si désactivé sur la fiche. */
export function cerfaAutoSendOf(fiche: Record<string, unknown> | null | undefined): { enabled: boolean; to: string } {
  const explicit = fiche?.cerfaAutoSend;
  return { enabled: explicit !== false, to: typeof fiche?.cerfaSendTo === "string" ? fiche.cerfaSendTo : "" };
}

/** Adresses qui reçoivent le Cerfa : les contacts de la fiche cochés « Reçoit les Cerfa » ; à défaut, le contact administratif (puis comptable, puis un autre). */
export function cerfaTargets(fiche: Record<string, unknown> | null | undefined): CerfaRecipient[] {
  const contacts = (Array.isArray(fiche?.contacts) ? fiche!.contacts : []) as FicheContact[];
  const seen = new Set<string>();
  const checked: CerfaRecipient[] = [];
  for (const c of contacts) {
    const e = (c.mail ?? "").trim();
    if (!c.cerfa || !e || !isEmail(e) || seen.has(e.toLowerCase())) continue;
    seen.add(e.toLowerCase());
    checked.push({ email: e, label: [c.nom, c.type].filter(Boolean).join(" · ") || "Contact" });
  }
  if (checked.length > 0) return checked;
  const first = cerfaRecipients(fiche)[0];
  return first ? [first] : [];
}

/** Destinataires de l'envoi : toutes les adresses sur un seul mail (« a@x.fr, b@y.fr »), ou null s'il n'y en a aucune. */
export function cerfaDefaultRecipient(fiche: Record<string, unknown> | null | undefined): CerfaRecipient | null {
  const all = cerfaTargets(fiche);
  if (all.length === 0) return null;
  return { email: all.map((r) => r.email).join(", "), label: all.map((r) => r.label).join(" ; ") };
}

/** Date AAAA-MM-JJ à Paris d'un instant (émission, jour courant). */
export const parisYmd = (d: Date | string) => new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

export const fmtLongDate = (iso: string) => new Date(iso.length > 10 ? iso : iso + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });

const MONTHS_FR = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const dayLongFr = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
const dayFr = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
const lastDayOf = (y: number, m: number) => new Date(y, m, 0).getDate(); // m = mois de 1 à 12

/** Quand les dons ont été faits, à placer après « pour vos dons faits à Linkee » : « lors de la collecte du jeudi 12 novembre 2026 », « en novembre 2026 »,
 * « en 2026 »… `periodStart` / `periodEnd` : la période d'un Cerfa automatique ; `dates` : les dates de collecte des documents. */
export function cerfaPeriodPhrase(o: { periodStart?: string | null; periodEnd?: string | null; dates?: string[] }): string {
  const dates = Array.from(new Set(o.dates ?? [])).sort();
  const ps = o.periodStart, pe = o.periodEnd;
  if (ps && pe) {
    if (ps === pe) return `lors de la collecte du ${dayLongFr(ps)}`;
    const [y1, m1, d1] = ps.split("-").map(Number);
    const [y2, m2, d2] = pe.split("-").map(Number);
    if (y1 === y2 && d1 === 1 && m1 === 1 && m2 === 12 && d2 === 31) return `en ${y1}`;
    if (y1 === y2 && d1 === 1 && m1 === m2 && d2 === lastDayOf(y2, m2)) return `en ${MONTHS_FR[m1 - 1]} ${y1}`;
    if (y1 === y2 && d1 === 1 && (m1 - 1) % 3 === 0 && m2 === m1 + 2 && d2 === lastDayOf(y2, m2)) {
      const q = (m1 - 1) / 3 + 1;
      return `au ${q === 1 ? "1er" : q + "e"} trimestre ${y1}`;
    }
    return `du ${dayFr(ps)} au ${dayFr(pe)}`;
  }
  if (dates.length === 1) return `lors de la collecte du ${dayLongFr(dates[0])}`;
  if (dates.length > 1) return `lors de ${dates.length} collectes, du ${dayFr(dates[0])} au ${dayFr(dates[dates.length - 1])}`;
  return "";
}

/** Texte du mail, modifiable avant l'envoi manuel ; le même est utilisé pour l'envoi automatique.
 * `phrase` : à quoi correspond le Cerfa (voir cerfaPeriodPhrase) ; `spaceUrl` : l'adresse de l'espace partenaire. */
export function defaultCerfaMessage(amount: number | string, issuedAt: string | null, extra?: { phrase?: string; spaceUrl?: string }): string {
  void issuedAt; // la date d'émission n'est plus rappelée dans le texte
  const phrase = extra?.phrase ? ` ${extra.phrase}` : "";
  const space = extra?.spaceUrl ? `\n\nVotre espace partenaire : ${extra.spaceUrl}\nDepuis cet espace, vous pilotez tout : retrouver vos Cerfa, déclarer un don, demander ou annuler une collecte.` : "";
  return `Bonjour,\n\nVeuillez trouver ci-joint votre reçu fiscal (Cerfa) d'un montant de ${fmtEuro(amount)} pour vos dons faits à Linkee${phrase}.${space}\n\nMerci pour votre engagement contre le gaspillage alimentaire !\n\nL'équipe Linkee`;
}

export type CerfaMailRow = { id: string; request_id: string; to_email: string; mode: "manuel" | "auto"; status: "envoye" | "erreur"; error: string | null; sent_at: string };
