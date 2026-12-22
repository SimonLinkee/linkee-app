import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { createClient as createAdminClient, type SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

// Account creation / password reset need the Supabase *service role* key, which must never reach the browser.
// It lives only in the server environment variable SUPABASE_SERVICE_ROLE_KEY.

const ROLES = ["en_attente", "admin_principal", "comptabilite", "resp_rh", "admin_local", "resp_distribution", "resp_logistique", "supercoordo", "logisticien", "partenaire", "beneficiaire", "linker"];

async function requireMainAdmin() {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return null;
  const { data: prof } = await supabase.from("profiles").select("role,active").eq("id", auth.user.id).maybeSingle();
  return prof?.role === "admin_principal" && prof.active !== false ? auth.user : null;
}

// Pièces jointes des remontées (coffre privé "remontees", dossier <id du compte>/<id de la remontée>/) : effacées
// avec le compte, ou à son anonymisation, pour qu'une capture d'écran ne survive pas à la personne.
async function removeFeedbackFiles(admin: SupabaseClient, uid: string) {
  // photo de profil (coffre privé "avatars", dossier <id du compte>/) : effacée avec le compte, comme les pièces jointes
  const avatars = admin.storage.from("avatars");
  const { data: photos } = await avatars.list(uid, { limit: 100 });
  if (photos?.length) await avatars.remove(photos.map((f) => `${uid}/${f.name}`));
  const bucket = admin.storage.from("remontees");
  const { data: dirs } = await bucket.list(uid, { limit: 1000 });
  const paths: string[] = [];
  for (const d of dirs ?? []) {
    const { data: files } = await bucket.list(`${uid}/${d.name}`, { limit: 1000 });
    for (const f of files ?? []) paths.push(`${uid}/${d.name}/${f.name}`);
  }
  if (paths.length) await bucket.remove(paths);
}

function adminClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

export async function POST(request: Request) {
  if (!(await requireMainAdmin())) return NextResponse.json({ error: "Réservé à l'administrateur principal." }, { status: 403 });
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "La clé serveur SUPABASE_SERVICE_ROLE_KEY n'est pas configurée sur Vercel." }, { status: 500 });

  const body = (await request.json().catch(() => null)) as {
    email?: string;
    password?: string;
    full_name?: string;
    role?: string;
    city_id?: string | null;
    partner_ids?: string[];
    beneficiary_ids?: string[];
  } | null;
  const email = body?.email?.trim().toLowerCase();
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) return NextResponse.json({ error: "Adresse email invalide." }, { status: 400 });
  if (!body?.password || body.password.length < 8) return NextResponse.json({ error: "Mot de passe : 8 caractères minimum." }, { status: 400 });
  const role = body.role && ROLES.includes(body.role) ? body.role : "en_attente";

  const created = await admin.auth.admin.createUser({ email, password: body.password, email_confirm: true });
  if (created.error || !created.data.user) {
    const msg = created.error?.message ?? "Création impossible";
    return NextResponse.json({ error: /already|registered|exists/i.test(msg) ? "Un compte existe déjà avec cet email." : msg }, { status: 400 });
  }
  const id = created.data.user.id;

  // the on_auth_user_created trigger already inserted the profile row; complete it
  const upd = await admin
    .from("profiles")
    .upsert({ id, email, full_name: body.full_name?.trim() || null, role, city_id: body.city_id || null, active: true });
  if (upd.error) return NextResponse.json({ error: /enum user_role/i.test(upd.error.message) ? "Compte créé, mais sans son rôle : exécute d'abord la migration qui ajoute ce rôle, puis change le rôle du compte ci-dessous." : upd.error.message }, { status: 500 });

  if (role === "partenaire" && body.partner_ids?.length) {
    const links = await admin.from("partner_users").insert(body.partner_ids.map((partner_id) => ({ profile_id: id, partner_id })));
    if (links.error) return NextResponse.json({ error: links.error.message }, { status: 500 });
  }
  if (role === "beneficiaire" && body.beneficiary_ids?.length) {
    const links = await admin.from("beneficiary_users").insert(body.beneficiary_ids.map((beneficiary_id) => ({ profile_id: id, beneficiary_id })));
    if (links.error) return NextResponse.json({ error: links.error.message }, { status: 500 });
  }
  return NextResponse.json({ id });
}

// Permanently delete an account (main admin only). Accounts with recorded work days must be deactivated instead,
// so the working-time history of the dashboard stays intact. A Linker (a private individual volunteer) who has
// at least one Link to their name can't be hard-deleted either (collectes history would break) — offer to
// anonymize their personal fields instead, so the RGPD right-to-erasure request is actually honoured.
export async function DELETE(request: Request) {
  const me = await requireMainAdmin();
  if (!me) return NextResponse.json({ error: "Réservé à l'administrateur principal." }, { status: 403 });
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "La clé serveur SUPABASE_SERVICE_ROLE_KEY n'est pas configurée sur Vercel." }, { status: 500 });
  const body = (await request.json().catch(() => null)) as { id?: string; anonymize?: boolean } | null;
  if (!body?.id) return NextResponse.json({ error: "Compte manquant." }, { status: 400 });
  if (body.id === me.id) return NextResponse.json({ error: "Tu ne peux pas supprimer ton propre compte." }, { status: 400 });

  const { count } = await admin.from("day_sessions").select("id", { count: "exact", head: true }).eq("logisticien_id", body.id);
  if (count && count > 0) {
    return NextResponse.json(
      { error: `Ce compte a ${count} journée(s) de travail enregistrée(s). Pour conserver l'historique, désactive-le plutôt que de le supprimer.` },
      { status: 409 },
    );
  }

  const prof = await admin.from("profiles").select("role").eq("id", body.id).maybeSingle();
  if (prof.data?.role === "linker") {
    const { count: linkCount } = await admin.from("links").select("id", { count: "exact", head: true }).eq("linker_id", body.id);
    if (linkCount && linkCount > 0) {
      if (!body.anonymize) {
        return NextResponse.json(
          {
            error: `Ce Linker a ${linkCount} Link(s) à son actif : la suppression casserait cet historique. Utilise "Anonymiser" pour retirer son nom, son téléphone et son adresse tout en gardant les statistiques.`,
            canAnonymize: true,
          },
          { status: 409 },
        );
      }
      await removeFeedbackFiles(admin, body.id);
      const anonEmail = `linker-efface-${body.id.slice(0, 8)}@anonymise.linkee.local`;
      const p1 = await admin.from("profiles").update({ full_name: "Ancien bénévole", phone: null, email: anonEmail, active: false }).eq("id", body.id);
      if (p1.error) return NextResponse.json({ error: p1.error.message }, { status: 500 });
      const p2 = await admin.from("linkers").update({ address_ref: null }).eq("id", body.id);
      if (p2.error) return NextResponse.json({ error: p2.error.message }, { status: 500 });
      const p3 = await admin.auth.admin.updateUserById(body.id, { email: anonEmail, password: randomUUID() + randomUUID() });
      if (p3.error) return NextResponse.json({ error: "Anonymisé partiellement (identifiants de connexion non modifiés) : " + p3.error.message }, { status: 500 });
      return NextResponse.json({ ok: true, anonymized: true });
    }
  }

  await removeFeedbackFiles(admin, body.id);
  const res = await admin.auth.admin.deleteUser(body.id);
  if (res.error) return NextResponse.json({ error: res.error.message }, { status: 400 });
  return NextResponse.json({ ok: true });
}

// Set a new password for an existing account (the admin passes it on to the person).
export async function PATCH(request: Request) {
  if (!(await requireMainAdmin())) return NextResponse.json({ error: "Réservé à l'administrateur principal." }, { status: 403 });
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "La clé serveur SUPABASE_SERVICE_ROLE_KEY n'est pas configurée sur Vercel." }, { status: 500 });
  const body = (await request.json().catch(() => null)) as { id?: string; password?: string } | null;
  if (!body?.id || !body.password || body.password.length < 8) return NextResponse.json({ error: "Mot de passe : 8 caractères minimum." }, { status: 400 });
  const res = await admin.auth.admin.updateUserById(body.id, { password: body.password });
  if (res.error) return NextResponse.json({ error: res.error.message }, { status: 400 });
  return NextResponse.json({ ok: true });
}
