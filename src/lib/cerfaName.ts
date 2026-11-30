// Nom des Cerfa émis : Cerfa_N<numéro d'ordre du reçu>_Linkee_<date de collecte>.pdf
// Le numéro est lu dans le PDF (case « Numéro d'ordre du reçu »), la date vient des collectes choisies par le partenaire.

/** Cherche le numéro d'ordre dans le texte d'un Cerfa 2041-MEC-SD. Renvoie null si le libellé est introuvable. */
export function findOrderNumber(text: string): string | null {
  // « Numéro d'ordre du reçu » suivi du numéro (les accents peuvent être mal décodés selon le PDF, d'où les jokers)
  const m = text.match(/Num.{1,2}ro\s+d.\s?ordre\s+du\s+re.{1,2}u\s*:?\s*([0-9]{4,14})/i);
  return m ? m[1] : null;
}

/** Lit le numéro d'ordre du reçu dans un fichier PDF, sans rien envoyer : tout se passe dans le navigateur. */
export async function readOrderNumber(file: File | Uint8Array): Promise<string | null> {
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    const pdf = await getDocumentProxy(bytes);
    const { text } = await extractText(pdf, { mergePages: true });
    return findOrderNumber(text);
  } catch {
    return null; // PDF illisible ou protégé : la comptabilité tape le numéro à la main
  }
}

/** Partie « date » du nom : une collecte → sa date ; plusieurs → « du premier au dernier jour » ; aucune → le jour de repli. */
export function cerfaDatePart(dates: string[], fallbackDay: string): { part: string; fromCollectes: boolean } {
  const list = Array.from(new Set(dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort();
  if (list.length === 0) return { part: fallbackDay, fromCollectes: false };
  if (list.length === 1) return { part: list[0], fromCollectes: true };
  return { part: `${list[0]}_au_${list[list.length - 1]}`, fromCollectes: true };
}

/** Nom de fichier final (sans caractère accentué ni symbole : il sert aussi de pièce jointe de mail). */
export function cerfaFileName(orderNo: string, datePart: string): string {
  const no = orderNo.trim().replace(/[^0-9A-Za-z-]/g, "");
  return `Cerfa_N${no}_Linkee_${datePart}.pdf`;
}
