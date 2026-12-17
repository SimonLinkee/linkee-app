import { NextResponse } from "next/server";
import { DECLARE_DENREES, MAX_DECLARE_FILE, adminClient, grilleProducts, clean, isIsoDate, partnerByToken } from "@/lib/partnerLink";
import { kgFromQuantity } from "@/lib/stats";

export const dynamic = "force-dynamic";

const OK_EXT = /\.(pdf|xlsx|xls|csv|jpe?g|png|webp|heic|heif|docx?|ods)$/i;

// Déclaration d'un don depuis le lien du partenaire : lignes (catégorie + kg) et/ou fichier joint (bon de livraison, Excel),
// rattachées à une collecte. Le logisticien retrouve ces quantités pré-remplies et n'a plus qu'à les revalider.
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "Service indisponible." }, { status: 503 });
  const p = await partnerByToken(admin, token);
  if (!p) return NextResponse.json({ error: "Ce lien n'est pas ou plus valable." }, { status: 404 });

  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: "Envoi illisible." }, { status: 400 });
  let payload: { collecteId?: string | null; date?: string | null; items?: { denree?: string; kg?: number; note?: string }[]; products?: { id?: string; quantity?: number }[]; value?: number | null; note?: string; contact?: string };
  try {
    payload = JSON.parse(String(form.get("payload") ?? "{}"));
  } catch {
    return NextResponse.json({ error: "Envoi illisible." }, { status: 400 });
  }

  type DeclItem = { denree: string; kg: number; note?: string; sub?: string; quantity?: number; unit?: string; name?: string };
  const genericItems: DeclItem[] = (payload.items ?? [])
    .map((i) => ({ denree: String(i.denree ?? ""), kg: Math.round(Number(i.kg) * 100) / 100, note: clean(i.note, 120) }))
    .filter((i) => DECLARE_DENREES.includes(i.denree) && i.kg > 0 && i.kg <= 100000)
    .slice(0, 20)
    .map((i) => (i.note ? i : { denree: i.denree, kg: i.kg }));
  // partenaire en grille (boulangerie, ou mode « Grille » avec des produits) : il ne peut déclarer que les produits de sa grille,
  // sous-produit précisé ; la valeur est calculée avec ses prix, pas saisie à la main
  const choices = await grilleProducts(admin, p);
  let productValue = 0;
  const productItems: DeclItem[] = choices.length
    ? (payload.products ?? []).slice(0, 30).flatMap((l) => {
        const sub = choices.find((c) => c.id === l.id);
        const q = Math.round(Number(l.quantity) * 100) / 100;
        if (!sub || !(q > 0) || q > 100000) return [];
        productValue += sub.unit_price != null ? q * sub.unit_price : 0;
        return [{ denree: sub.category, kg: kgFromQuantity(q, sub.unit, sub.unit_weight_kg) ?? 0, sub: sub.id, quantity: q, unit: sub.unit, name: sub.name }];
      })
    : [];
  const items: DeclItem[] = choices.length ? productItems : genericItems; // en grille : jamais de ligne libre
  const files = form.getAll("files").filter((f): f is File => typeof f !== "string" && f.size > 0).slice(0, 5);
  const value = choices.length ? Math.round(productValue * 100) / 100 : Math.round(Number(payload.value) * 100) / 100;
  const hasValue = Number.isFinite(value) && value > 0 && value <= 1000000;
  if (!items.length && !files.length && !hasValue) return NextResponse.json({ error: choices.length ? "Choisissez au moins un produit de votre liste et sa quantité, ou joignez un fichier." : "Indiquez au moins une quantité, la valeur du don ou joignez un fichier." }, { status: 400 });
  for (const f of files) {
    if (f.size > MAX_DECLARE_FILE) return NextResponse.json({ error: `« ${f.name} » dépasse 10 Mo.` }, { status: 400 });
    if (!OK_EXT.test(f.name)) return NextResponse.json({ error: `« ${f.name} » : format non accepté (PDF, Excel, photo).` }, { status: 400 });
  }

  // la date de la collecte est OBLIGATOIRE : soit une de VOS collectes, soit une date précise (jamais dans le futur)
  let collecteId: string | null = null;
  let donDate: string | null = null;
  if (payload.collecteId) {
    const { data: c } = await admin.from("collectes").select("id,scheduled_date").eq("id", payload.collecteId).eq("partner_id", p.id).maybeSingle();
    if (!c) return NextResponse.json({ error: "Cette collecte n'est pas la vôtre." }, { status: 400 });
    collecteId = c.id as string;
    donDate = c.scheduled_date as string;
  } else {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
    if (!isIsoDate(payload.date)) return NextResponse.json({ error: "Choisissez la date de la collecte." }, { status: 400 });
    if (payload.date > today) return NextResponse.json({ error: "La date de la collecte ne peut pas être dans le futur." }, { status: 400 });
    donDate = payload.date;
  }

  const { count } = await admin.from("partner_declarations").select("id", { count: "exact", head: true }).eq("partner_id", p.id).gte("created_at", new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  if ((count ?? 0) >= 20) return NextResponse.json({ error: "Trop de déclarations aujourd'hui. Contactez directement votre antenne." }, { status: 429 });

  const stored: { path: string; name: string; size: number; mime: string; at: string }[] = [];
  for (const f of files) {
    const safe = f.name.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w.\-]+/g, "_").slice(-80);
    const path = `declarations/${p.id}/${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${safe}`;
    const { error } = await admin.storage.from("collecte-photos").upload(path, await f.arrayBuffer(), { contentType: f.type || undefined });
    if (error) return NextResponse.json({ error: "Le fichier n'a pas pu être envoyé, réessayez." }, { status: 500 });
    stored.push({ path, name: f.name, size: f.size, mime: f.type || "", at: new Date().toISOString() });
  }

  const row = { partner_id: p.id, city_id: p.city_id, collecte_id: collecteId, items, note: clean(payload.note, 500) || null, contact: clean(payload.contact, 80) || null, files: stored };
  let { error } = await admin.from("partner_declarations").insert({ ...row, don_date: donDate, ...(hasValue ? { value } : {}) });
  if (error && /don_date/i.test(error.message)) {
    // migration 095 pas encore passée : la déclaration est enregistrée sans la colonne de date
    ({ error } = await admin.from("partner_declarations").insert({ ...row, ...(hasValue ? { value } : {}) }));
  }
  if (error && hasValue && /value/i.test(error.message)) {
    // migration 089 pas encore passée : on garde la valeur dans le commentaire plutôt que de la perdre
    ({ error } = await admin.from("partner_declarations").insert({ ...row, note: [row.note, `Valeur déclarée : ${value} €`].filter(Boolean).join(" · ") }));
  }
  if (error) return NextResponse.json({ error: "Déclaration non enregistrée, réessayez dans un instant." }, { status: 500 });
  // partenaire en mode « BL / Valeur » : la valeur qu'il déclare devient la valeur du don de la collecte concernée
  if (hasValue && collecteId) {
    const pm = await admin.from("partners").select("valuation_mode").eq("id", p.id).maybeSingle();
    if ((pm.data as { valuation_mode?: string } | null)?.valuation_mode === "bl") {
      await admin.from("collectes").update({ don_value: value }).eq("id", collecteId).eq("partner_id", p.id);
    }
  }
  return NextResponse.json({ ok: true });
}
