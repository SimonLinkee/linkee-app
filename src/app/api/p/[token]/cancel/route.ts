import { NextResponse } from "next/server";
import { adminClient, clean, partnerByToken } from "@/lib/partnerLink";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Annulation d'une collecte depuis le lien du partenaire, jusqu'à 1 heure avant (règle appliquée par la base : fonction
// cancel_collecte_for_partner, migration 096). L'antenne et les logisticiens sont prévenus.
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "Service indisponible." }, { status: 503 });
  const p = await partnerByToken(admin, token);
  if (!p) return NextResponse.json({ error: "Ce lien n'est pas ou plus valable." }, { status: 404 });
  const body = (await req.json().catch(() => null)) as { collecteId?: string; motif?: string } | null;
  if (!body?.collecteId || !UUID.test(body.collecteId)) return NextResponse.json({ error: "Collecte inconnue." }, { status: 400 });
  const motif = clean(body.motif, 300);
  if (motif.length < 3) return NextResponse.json({ error: "Indiquez le motif de l'annulation." }, { status: 400 });
  const { error } = await admin.rpc("cancel_collecte_for_partner", { p_partner: p.id, p_collecte: body.collecteId, p_motif: motif });
  if (error) {
    // les messages de la base sont rédigés pour le partenaire ; une erreur technique (migration absente…) reste générique
    const known = /collecte|annul|tard|écrivez-nous/i.test(error.message) && !/function|schema|relation|permission/i.test(error.message);
    return NextResponse.json({ error: known ? error.message : "Annulation impossible pour le moment : écrivez-nous au 07 87 65 42 60." }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}
