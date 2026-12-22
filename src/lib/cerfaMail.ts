import { createClient as createAdminClient, type SupabaseClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";
import { promises as dnsPromises } from "dns";
import { areEmails, cerfaPeriodPhrase, defaultCerfaMessage, isEmail, splitEmails } from "@/lib/cerfa";

// Envoi d'un Cerfa émis par mail. SERVEUR UNIQUEMENT : utilise la clé de service et les identifiants d'envoi.
// Deux moyens d'envoi, au choix (le premier configuré est utilisé) :
//   1) une boîte mail existante, par SMTP : SMTP_HOST, SMTP_PORT (465 par défaut), SMTP_USER, SMTP_PASS ; MAIL_FROM facultatif
//      (par défaut « Linkee <SMTP_USER> ») — rien à changer côté DNS
//   2) Resend : RESEND_API_KEY + MAIL_FROM (ex. « Linkee <cerfa@linkee.co> », domaine vérifié chez Resend)
// MAIL_REPLY_TO (facultatif) : adresse qui reçoit les réponses.
//
// Les Cerfa peuvent partir d'une boîte à part (comptabilite@linkee.co), sans toucher aux autres mails de l'appli :
// CERFA_SMTP_USER + CERFA_SMTP_PASS (mot de passe d'application Google) ; CERFA_MAIL_FROM et CERFA_MAIL_REPLY_TO facultatifs ;
// CERFA_SMTP_HOST / CERFA_SMTP_PORT seulement si ce n'est pas Google (smtp.gmail.com, 465).

export function adminClient(): SupabaseClient | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

/** Adresse IP du serveur SMTP, trouvée par le résolveur DNS direct (c-ares) : évite l'erreur « getaddrinfo EBUSY » du résolveur système. */
async function resolveSmtpHost(host: string): Promise<string> {
  try {
    const ips = await dnsPromises.resolve4(host);
    return ips[Math.floor(Math.random() * ips.length)] ?? host;
  } catch {
    return host; // à défaut, on laisse le résolveur système essayer
  }
}

type Box = { host: string; port: number; user: string; pass: string; from: string; replyTo?: string };

/** La boîte générale de l'appli. */
function mainBox(): Box | null {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASS: pass } = process.env;
  if (!host || !user || !pass) return null;
  return { host, port: Number(process.env.SMTP_PORT) || 465, user, pass, from: process.env.MAIL_FROM || `Linkee <${user}>`, replyTo: process.env.MAIL_REPLY_TO };
}

/** La boîte réservée aux Cerfa, si elle est réglée. */
function cerfaBox(): Box | null {
  const user = process.env.CERFA_SMTP_USER?.trim();
  const pass = process.env.CERFA_SMTP_PASS?.replace(/\s/g, ""); // Google affiche le mot de passe d'application avec des espaces
  if (!user || !pass) return null;
  return { host: process.env.CERFA_SMTP_HOST || "smtp.gmail.com", port: Number(process.env.CERFA_SMTP_PORT) || 465, user, pass, from: process.env.CERFA_MAIL_FROM || `Linkee Comptabilité <${user}>`, replyTo: process.env.CERFA_MAIL_REPLY_TO };
}

const resendConfigured = () => !!process.env.RESEND_API_KEY && !!process.env.MAIL_FROM;
export const mailConfigured = () => !!mainBox() || resendConfigured();
export const cerfaMailConfigured = () => !!cerfaBox() || mailConfigured();

type Mail = { to: string[]; subject: string; html: string; text: string; filename?: string; contentBase64?: string };

/** Envoie le mail par la boîte SMTP donnée (la boîte générale par défaut), sinon par Resend. */
export async function deliver(m: Mail, box: Box | null = mainBox()): Promise<{ ok: true; id: string | null } | { ok: false; error: string }> {
  if (box) {
    const { host, port } = box;
    const message = {
      from: box.from,
      to: m.to.join(", "),
      ...(box.replyTo ? { replyTo: box.replyTo } : {}),
      subject: m.subject,
      text: m.text,
      html: m.html,
      ...(m.filename && m.contentBase64 ? { attachments: [{ filename: m.filename, content: Buffer.from(m.contentBase64, "base64"), contentType: "application/pdf" }] } : {}),
    };
    // Les erreurs réseau passagères (résolution DNS occupée « EBUSY », « EAI_AGAIN », coupure…) sont réessayées jusqu'à 3 fois ;
    // une vraie erreur (mauvais mot de passe, adresse refusée) est renvoyée tout de suite.
    const transient = (e: unknown) => /EBUSY|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|ESOCKET|Greeting never received/i.test(String((e as { code?: string })?.code ?? "") + " " + String((e as Error)?.message ?? ""));
    let last: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const transport = nodemailer.createTransport({ host: await resolveSmtpHost(host), port, secure: port === 465, tls: { servername: host }, auth: { user: box.user, pass: box.pass }, connectionTimeout: 15000, socketTimeout: 30000 });
        const info = await transport.sendMail(message);
        return { ok: true, id: info.messageId ?? null };
      } catch (e) {
        last = e;
        if (!transient(e) || attempt === 3) break;
        await new Promise((r) => setTimeout(r, 1200 * attempt));
      }
    }
    return { ok: false, error: "Envoi par la boîte mail refusé : " + ((last as Error)?.message ?? "erreur inconnue") + (transient(last) ? " (problème réseau passager : réessaie dans un instant)" : "") };
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.MAIL_FROM,
        to: m.to,
        ...(process.env.MAIL_REPLY_TO ? { reply_to: process.env.MAIL_REPLY_TO } : {}),
        subject: m.subject,
        html: m.html,
        text: m.text,
        ...(m.filename && m.contentBase64 ? { attachments: [{ filename: m.filename, content: m.contentBase64 }] } : {}),
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
    if (!res.ok) return { ok: false, error: `Envoi refusé (${res.status}) : ${body.message ?? body.name ?? "erreur inconnue"}` };
    return { ok: true, id: body.id ?? null };
  } catch (e) {
    return { ok: false, error: "Service d'envoi injoignable : " + (e as Error).message };
  }
}

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type Result = { ok: true; to: string } | { ok: false; error: string; code: "not_configured" | "invalid" | "not_found" | "not_issued" | "provider" };

/** Pourquoi la boîte dédiée n'est pas utilisée. Ne renvoie que des NOMS de variables, jamais leurs valeurs. */
function cerfaBoxProblem(): string {
  const missing = ["CERFA_SMTP_USER", "CERFA_SMTP_PASS"].filter((k) => !process.env[k]?.trim());
  const seen = Object.keys(process.env).filter((k) => /cerfa|smtp|smpt/i.test(k)).sort();
  return `Il manque dans Vercel : ${missing.join(" et ")}. Variables que l'appli voit : ${seen.join(", ") || "aucune"}.`;
}

/** Aide après un refus de connexion : l'adresse essayée et la FORME du mot de passe enregistré, jamais son contenu. */
function loginHint(box: Box): string {
  const shape = /^[a-z]{16}$/i.test(box.pass)
    ? "a bien la forme d'un mot de passe d'application (16 lettres) : il a donc été créé sur un autre compte, supprimé, ou mal recopié"
    : `fait ${box.pass.length} caractères${/["']/.test(box.pass) ? ", guillemets compris" : ""} : ce n'est pas la forme d'un mot de passe d'application (16 lettres)`;
  return ` Connexion essayée avec « ${box.user} ». Le mot de passe enregistré dans Vercel ${shape}.`;
}

/** Mail de test, sans pièce jointe : vérifie de quelle adresse partent les Cerfa. */
export async function sendCerfaTest(to: string): Promise<{ ok: true; from: string; dedicated: boolean; problem?: string } | { ok: false; error: string }> {
  if (!isEmail(to)) return { ok: false, error: "Adresse e-mail invalide." };
  if (!cerfaMailConfigured()) return { ok: false, error: "Aucune boîte d'envoi n'est réglée dans Vercel." };
  const box = cerfaBox() ?? mainBox();
  const text = "Bonjour,\n\nCeci est un message de test : les reçus fiscaux (Cerfa) Linkee partiront de cette adresse.\n\nL'équipe Linkee";
  const out = await deliver({ to: [to], subject: "Test d'envoi des Cerfa Linkee", html: esc(text).replace(/\n/g, "<br>"), text }, box);
  return out.ok ? { ok: true, from: box?.from ?? process.env.MAIL_FROM ?? "", dedicated: !!cerfaBox(), problem: cerfaBox() ? undefined : cerfaBoxProblem() }
    : { ok: false, error: out.error + (box && /535|Invalid login/i.test(out.error) ? loginHint(box) : "") };
}

/** Envoie le Cerfa PDF d'une demande émise ; enregistre le résultat dans cerfa_mails. */
type Rel<T> = T | T[] | null;
const one = <T,>(v: Rel<T>): T | null => (Array.isArray(v) ? (v[0] ?? null) : v);

/** À quoi correspond ce Cerfa (jour de collecte, mois, année…), lu dans la base ; vide si on ne sait pas le dire. */
async function periodPhraseOf(admin: SupabaseClient, requestId: string): Promise<string> {
  const { data } = await admin
    .from("cerfa_requests")
    .select("period_start,period_end,cerfa_request_documents(active,documents(doc_date,collectes(scheduled_date))),cerfa_request_declarations(active,partner_declarations(don_date,collectes(scheduled_date))),cerfa_request_collectes(active,collectes(scheduled_date))")
    .eq("id", requestId)
    .maybeSingle();
  if (!data) return "";
  const x = data as unknown as {
    period_start: string | null; period_end: string | null;
    cerfa_request_documents: { active: boolean; documents: Rel<{ doc_date: string | null; collectes: Rel<{ scheduled_date: string }> }> }[] | null;
    cerfa_request_declarations: { active: boolean; partner_declarations: Rel<{ don_date: string | null; collectes: Rel<{ scheduled_date: string }> }> }[] | null;
    cerfa_request_collectes: { active: boolean; collectes: Rel<{ scheduled_date: string }> }[] | null;
  };
  const dates: string[] = [];
  for (const d of x.cerfa_request_documents ?? []) { const doc = one(d.documents); const v = doc?.doc_date ?? one(doc?.collectes ?? null)?.scheduled_date; if (d.active && v) dates.push(v); }
  for (const d of x.cerfa_request_declarations ?? []) { const pd = one(d.partner_declarations); const v = one(pd?.collectes ?? null)?.scheduled_date ?? pd?.don_date; if (d.active && v) dates.push(v); }
  for (const d of x.cerfa_request_collectes ?? []) { const v = one(d.collectes)?.scheduled_date; if (d.active && v) dates.push(v); }
  return cerfaPeriodPhrase({ periodStart: x.period_start, periodEnd: x.period_end, dates });
}

export async function sendCerfaMail(opts: { admin: SupabaseClient; requestId: string; to: string; message?: string; mode: "manuel" | "auto"; sentBy: string | null; appUrl?: string }): Promise<Result> {
  const { admin, requestId, mode, sentBy } = opts;
  const list = splitEmails(opts.to); // un seul mail pour toutes les adresses
  const to = list.join(", ");
  if (!cerfaMailConfigured()) return { ok: false, error: "L'envoi de mails n'est pas encore configuré (à renseigner dans Vercel : une boîte mail SMTP_HOST / SMTP_USER / SMTP_PASS, ou RESEND_API_KEY et MAIL_FROM).", code: "not_configured" };
  if (!areEmails(opts.to)) return { ok: false, error: "Adresse e-mail invalide.", code: "invalid" };

  const { data: req } = await admin.from("cerfa_requests").select("id,status,total_value,issued_at,cerfa_path,cerfa_name,partners(name)").eq("id", requestId).maybeSingle();
  if (!req) return { ok: false, error: "Demande introuvable.", code: "not_found" };
  const r = req as unknown as { status: string; total_value: number | string; issued_at: string | null; cerfa_path: string | null; cerfa_name: string | null; partners: { name: string } | { name: string }[] | null };
  if (r.status !== "emise" || !r.cerfa_path) return { ok: false, error: "Ce Cerfa n'est pas encore émis.", code: "not_issued" };
  const partner = (Array.isArray(r.partners) ? r.partners[0] : r.partners)?.name ?? "Partenaire";

  const log = async (status: "envoye" | "erreur", error: string | null, providerId: string | null) => {
    await admin.from("cerfa_mails").insert({ request_id: requestId, to_email: to, mode, status, error, provider_id: providerId, sent_by: sentBy });
  };

  const file = await admin.storage.from("cerfa").download(r.cerfa_path);
  if (file.error || !file.data) {
    const msg = "Fichier du Cerfa introuvable : " + (file.error?.message ?? "inconnu");
    await log("erreur", msg, null);
    return { ok: false, error: msg, code: "provider" };
  }
  const content = Buffer.from(await file.data.arrayBuffer()).toString("base64");
  const appUrl = (opts.appUrl || process.env.APP_URL || "").replace(/\/+$/, "");
  const phrase = (opts.message ?? "").trim() ? "" : await periodPhraseOf(admin, requestId).catch(() => "");
  const text = (opts.message ?? "").trim() || defaultCerfaMessage(r.total_value, r.issued_at, { phrase, spaceUrl: appUrl ? `${appUrl}/espace-partenaire` : undefined });
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1a1a18">${esc(text).replace(/\n/g, "<br>")}</div>`;
  const filename = (r.cerfa_name || `Cerfa-${partner}.pdf`).replace(/[^\w.\- ()]/g, "_");

  const subject = `Votre reçu fiscal Linkee${r.issued_at ? " — Cerfa du " + new Date(r.issued_at).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" }) : ""}`;
  const out = await deliver({ to: list, subject, html, text, filename, contentBase64: content }, cerfaBox() ?? mainBox());
  if (!out.ok) {
    await log("erreur", out.error, null);
    return { ok: false, error: out.error, code: "provider" };
  }
  await log("envoye", null, out.id);
  return { ok: true, to };
}