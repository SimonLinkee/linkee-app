import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { STAT_SELECT, SUBCAT_SELECT, subMap, type StatRow, type SubCat } from "@/lib/stats";
import { VALUE_ALERT_DELAY_DAYS, normalizeSubs, pendingValues } from "@/lib/valeursAConfirmer";
import { parisYmd } from "@/lib/cerfa";

export const dynamic = "force-dynamic";

// Appelée chaque matin par Vercel Cron (voir vercel.json) : prévient le Responsable d'antenne des collectes RÉALISÉES dont la valeur du
// don n'est toujours pas confirmée après VALUE_ALERT_DELAY_DAYS jours (même règle que le tableau de bord et que l'onglet « Valeurs à confirmer »
// de la fiche partenaire). Notification interne dans la cloche UNIQUEMENT : aucun mail, aucun message au partenaire.
//  • une notification par partenaire et par antenne, renvoyée au plus une fois tous les 7 jours tant que des valeurs manquent ;
//  • on ne regarde que les 120 derniers jours (pas de pluie d'alertes sur l'historique ancien).
// Vercel envoie « Authorization: Bearer <CRON_SECRET> ».
const WINDOW_DAYS = 120;
const REPEAT_DAYS = 7;
const PAGE = 1000;

const ymdPlus = (today: string, days: number) => new Date(new Date(today + "T12:00:00Z").getTime() + days * 86400000).toISOString().slice(0, 10);
const fmtDm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return NextResponse.json({ error: "SUPABASE_SERVICE_ROLE_KEY manquante" }, { status: 500 });
  const admin = createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, { auth: { autoRefreshToken: false, persistSession: false } });

  const today = parisYmd(new Date());
  const from = ymdPlus(today, -WINDOW_DAYS);

  // collectes réalisées de la fenêtre (par pages : l'API plafonne le nombre de lignes par requête)
  const rows: StatRow[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await admin.from("collectes").select(STAT_SELECT).eq("status", "collecte").gte("scheduled_date", from).lte("scheduled_date", today).order("scheduled_date").range(offset, offset + PAGE - 1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    rows.push(...((data ?? []) as unknown as StatRow[]));
    if (!data || data.length < PAGE) break;
  }
  const subList: SubCat[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await admin.from("partner_subcategories").select(SUBCAT_SELECT).range(offset, offset + PAGE - 1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    subList.push(...((data ?? []) as unknown as SubCat[]));
    if (!data || data.length < PAGE) break;
  }

  const pending = pendingValues(rows, subMap(normalizeSubs(subList)), today).filter((r) => r.overdue && r.partnerId);
  if (!pending.length) return NextResponse.json({ alertsSent: 0, pending: 0 });

  // partenaires encore actifs, et leur antenne
  const pids = Array.from(new Set(pending.map((r) => r.partnerId)));
  const { data: partners, error: pe } = await admin.from("partners").select("id,name,city_id,active,deleted_at").in("id", pids);
  if (pe) return NextResponse.json({ error: pe.message }, { status: 500 });
  const partnerBy = new Map((partners ?? []).filter((p) => p.active && !p.deleted_at && p.city_id).map((p) => [p.id as string, p as { id: string; name: string; city_id: string }]));

  const cityIds = Array.from(new Set(Array.from(partnerBy.values()).map((p) => p.city_id)));
  const { data: staff } = await admin.from("profiles").select("id,city_id").eq("role", "admin_local").eq("active", true).in("city_id", cityIds);
  const adminsByCity = new Map<string, string[]>();
  for (const s of staff ?? []) adminsByCity.set(s.city_id as string, [...(adminsByCity.get(s.city_id as string) ?? []), s.id as string]);

  const since = new Date(Date.now() - REPEAT_DAYS * 86400000).toISOString();
  let sent = 0;
  for (const pid of pids) {
    const p = partnerBy.get(pid);
    if (!p) continue;
    const mine = pending.filter((r) => r.partnerId === pid).sort((a, b) => a.date.localeCompare(b.date));
    const k = `valeur:${pid}`;
    const body = `${mine.length} collecte${mine.length > 1 ? "s" : ""} réalisée${mine.length > 1 ? "s" : ""} sans valeur du don depuis plus de ${VALUE_ALERT_DELAY_DAYS} jours (la plus ancienne : ${fmtDm(mine[0].date)}). À réclamer au partenaire (bon de livraison, facture) pour qu'elle entre dans son Cerfa.`;
    for (const u of adminsByCity.get(p.city_id) ?? []) {
      const { data: recent } = await admin.from("notifications").select("id").eq("user_id", u).eq("key", k).gte("created_at", since).limit(1);
      if (recent && recent.length) continue;
      const { error } = await admin.rpc("notify", { p_user: u, p_city: p.city_id, p_type: "cerfa", p_title: `Valeur à confirmer : ${p.name}`, p_body: body, p_link: `/partenaires?fiche=${pid}&volet=valeurs`, p_key: k });
      if (!error) sent++;
    }
  }
  return NextResponse.json({ alertsSent: sent, pending: pending.length, partners: pids.length });
}
