import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { sendCerfaTest } from "@/lib/cerfaMail";

export const dynamic = "force-dynamic";

// Mail de test de la boîte qui envoie les Cerfa. Réservé au Superadmin et à la Comptabilité.
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return NextResponse.json({ error: "Non connecté." }, { status: 401 });
  const { data: prof } = await supabase.from("profiles").select("role,active").eq("id", auth.user.id).maybeSingle();
  if (!prof || prof.active === false || !["admin_principal", "comptabilite"].includes(prof.role as string)) return NextResponse.json({ error: "Accès refusé." }, { status: 403 });

  const body = (await request.json().catch(() => null)) as { to?: string } | null;
  const r = await sendCerfaTest((body?.to ?? "").trim());
  return r.ok ? NextResponse.json(r) : NextResponse.json({ error: r.error }, { status: 400 });
}
