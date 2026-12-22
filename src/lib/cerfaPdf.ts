// Fabrique le PDF d'un reçu à partir du formulaire officiel Cerfa 16216*02 (public/modeles/cerfa-16216.pdf), dont la partie
// « organisme bénéficiaire » est déjà remplie au nom de Linkee. Le résultat n'est plus modifiable.
import { PDFArray, PDFDict, PDFDocument, PDFFont, PDFName, StandardFonts, degrees, rgb } from "pdf-lib";
import { amountInWords } from "@/lib/frenchWords";

export type ReceiptData = {
  number: string;
  donorName: string;
  legalForm: string;
  siren: string;
  addrNumber: string;
  addrStreet: string;
  postalCode: string;
  city: string;
  amount: number;
  kg: number | null;
  description: string;
  dateFrom: string; // AAAA-MM-JJ
  dateTo: string | null; // vide : un seul jour
  signedOn: string;
};

/** La police standard du PDF ne connaît pas tous les caractères : on remplace ce qu'elle ne sait pas écrire. */
export function pdfSafe(text: string): string {
  const ok = /[\n\x20-\x7e\xa1-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;
  return Array.from(text.replace(/[\u00a0\u2000-\u200a\u202f\t]/g, " ").replace(/\r/g, ""))
    .map((c) => {
      if (ok.test(c)) return c;
      const plain = c.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      return ok.test(plain) ? plain : "?";
    })
    .join("");
}

export const money = (n: number) => pdfSafe(n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const kilos = (n: number) => pdfSafe(n.toLocaleString("fr-FR", { maximumFractionDigits: 2 }));

/** Texte proposé dans « Description exhaustive des biens reçus ». */
export function defaultDescription(amount: number, kg: number | null): string {
  const value = pdfSafe(amount.toLocaleString("fr-FR", { maximumFractionDigits: 2 }));
  return `Dons de denrées alimentaires : ${kg ? `${kilos(kg)} kg, ` : ""}${value} €\nLA VALORISATION EST SOUS LA RESPONSABILITÉ DU DONATEUR`;
}

export async function buildCerfaPdf(template: ArrayBuffer | Uint8Array, signature: ArrayBuffer | Uint8Array, d: ReceiptData, options: { stamp?: string } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.load(template);
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const widthOf = (name: string) => form.getTextField(name).acroField.getWidgets()[0].getRectangle().width - 6;
  // une ligne : le texte rétrécit s'il dépasse la case
  const put = (name: string, value: string, size = 10) => {
    const field = form.getTextField(name);
    const text = pdfSafe(value).replace(/\n/g, " ");
    const wide = font.widthOfTextAtSize(text, size);
    const max = widthOf(name);
    field.setText(text);
    field.setFontSize(wide > max ? (size * max) / wide : size);
  };
  // montant en lettres : déborde sur la seconde ligne du formulaire
  const putWords = (first: string, second: string, value: string) => {
    const words = pdfSafe(value).split(" ");
    let i = words.length;
    while (i > 1 && font.widthOfTextAtSize(words.slice(0, i).join(" "), 10) > widthOf(first)) i--;
    put(first, words.slice(0, i).join(" "));
    if (i < words.length) put(second, words.slice(i).join(" "));
  };

  put("entreprise_denomination", d.donorName, 9);
  put("entreprise_forme_juridique", d.legalForm, 9);
  put("entreprise_siren", d.siren, 9);
  put("entreprise_numero", d.addrNumber);
  put("entreprise_rue", d.addrStreet);
  put("entreprise_cp", d.postalCode);
  put("entreprise_commune", d.city);

  const value = money(d.amount);
  const words = amountInWords(d.amount);
  put("valeur_euros1", value);
  putWords("valeur_lettres1", "valeur_lettres2", words);
  put("valeur_euros2", value);
  putWords("valeur_lettres3", "valeur_lettres4", words);

  const description = form.getTextField("description");
  const text = pdfSafe(d.description);
  description.enableMultiline();
  description.setText(text);
  description.setFontSize(descriptionSize(text, font, widthOf("description")));

  const [y1, m1, j1] = d.dateFrom.split("-");
  put("jour_debut", j1, 9);
  put("mois_debut", m1, 9);
  put("annee_debut", y1, 9);
  if (d.dateTo && d.dateTo !== d.dateFrom) {
    const [y2, m2, j2] = d.dateTo.split("-");
    put("jours_fin", j2, 9);
    put("mois_fin", m2, 9);
    put("annee_fin", y2, 9);
  }
  put("date", d.signedOn.split("-").reverse().join("/"));

  form.updateFieldAppearances(font);
  form.flatten();
  dropFieldLeftovers(doc);

  const [p1, p2] = doc.getPages();
  const height = p1.getHeight();
  // case « Numéro d'ordre du reçu » (le formulaire n'a pas de champ à cet endroit)
  const label = pdfSafe(d.number);
  p1.drawText(label, { x: 418 + (149 - bold.widthOfTextAtSize(label, 12)) / 2, y: height - 137, size: 12, font: bold });
  // case « Date et signature » : uniquement l'image, qui porte le cachet et la signature
  const image = await doc.embedPng(signature);
  const scale = Math.min(84 / image.height, 115 / image.width);
  p2.drawImage(image, { x: 450, y: height - 619 - image.height * scale, width: image.width * scale, height: image.height * scale });

  if (options.stamp) {
    for (const page of doc.getPages()) page.drawText(pdfSafe(options.stamp), { x: 120, y: 190, size: 42, font: bold, color: rgb(0.8, 0.1, 0.1), opacity: 0.18, rotate: degrees(52) });
  }
  doc.setTitle(`Reçu fiscal n° ${d.number}`);
  return doc.save();
}

/** Après l'aplatissement, les pages gardent des renvois vers les anciens champs (certains supprimés) : on les retire. */
function dropFieldLeftovers(doc: PDFDocument) {
  for (const page of doc.getPages()) {
    const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
    if (!annots) continue;
    const kept = annots.asArray().filter((ref) => {
      const annot = doc.context.lookup(ref);
      return annot instanceof PDFDict && annot.get(PDFName.of("Subtype")) !== PDFName.of("Widget");
    });
    page.node.set(PDFName.of("Annots"), doc.context.obj(kept));
  }
  doc.catalog.delete(PDFName.of("AcroForm"));
}

/** La description tient dans 4 lignes : la taille diminue si le texte est long. */
function descriptionSize(text: string, font: PDFFont, width: number): number {
  for (const size of [10, 9, 8, 7]) {
    let lines = 0;
    for (const paragraph of text.split("\n")) {
      let line = "";
      lines++;
      for (const word of paragraph.split(" ")) {
        const next = line ? `${line} ${word}` : word;
        if (line && font.widthOfTextAtSize(next, size) > width) {
          lines++;
          line = word;
        } else line = next;
      }
    }
    if (lines * size * 1.2 <= 48) return size;
  }
  return 6;
}
