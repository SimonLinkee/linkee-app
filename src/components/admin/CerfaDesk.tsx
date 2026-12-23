"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useCity } from "@/components/admin/CityContext";
import Link from "next/link";
import { isSuper } from "@/lib/roles";
import { openDocument } from "@/lib/documents";
import { cerfaDatePart, cerfaFileName, readOrderNumber } from "@/lib/cerfaName";
import { CERFA_STATUS_LABEL, CERFA_STATUS_STYLE, cerfaPeriodPhrase, cerfaAutoSendOf, cerfaDefaultRecipient, cerfaRecipients, cerfaTargets, defaultCerfaMessage, fmtEuro, fmtLongDate, areEmails, openCerfa, type CerfaMailRow, type CerfaRecipient, type CerfaStatus, CERFA_GENERATION_ENABLED } from "@/lib/cerfa";

type Rel<T> = T | T[] | null;
type Row = {
  id: string;
  partner_id: string;
  city_id: string;
  total_value: number | string;
  status: CerfaStatus;
  refusal_comment: string | null;
  created_at: string;
  issued_at: string | null;
  cerfa_path: string | null;
  cerfa_name: string | null;
  period_start?: string | null; // demande automatique (migration 087) : la période couverte
  period_end?: string | null;
  auto?: boolean;
  cerfa_request_collectes?: { value: number | string; active: boolean; collectes: Rel<{ scheduled_date: string }> }[] | null;
  partners: Rel<{ name: string; fiche: Record<string, unknown> | null }>;
  cities: Rel<{ name: string }>;
  cerfa_request_documents: { document_id: string; active?: boolean; documents: Rel<{ name: string; storage_path: string; don_amount?: number | string | null; doc_date?: string | null; collectes?: Rel<{ scheduled_date: string }> }> }[] | null;
  // déclarations faites depuis le lien / QR code et comptées dans la demande (migration 094)
  cerfa_request_declarations?: { declaration_id: string; value: number | string; active: boolean; partner_declarations: Rel<{ created_at: string; note: string | null; collectes: Rel<{ scheduled_date: string }> }> }[] | null;
};
const SELECT_BASE = "id,partner_id,city_id,total_value,status,refusal_comment,created_at,issued_at,cerfa_path,cerfa_name,partners(name,fiche),cities(name),cerfa_request_documents(document_id,documents(name,storage_path))";
const SELECT_087 = SELECT_BASE + ",period_start,period_end,auto,cerfa_request_collectes(value,active,collectes(scheduled_date))";
// migration 092 : montant et date de chaque justificatif de don
const SELECT_092 = SELECT_087.replace("cerfa_request_documents(document_id,documents(name,storage_path))", "cerfa_request_documents(document_id,active,documents(name,storage_path,don_amount,doc_date,collectes(scheduled_date)))");

const SELECT = SELECT_092 + ",cerfa_request_declarations(declaration_id,value,active,partner_declarations(created_at,note,collectes(scheduled_date)))";

// Ce que l'antenne doit vérifier avant de valider (fonction cerfa_request_checks, migration 092)
type Checks = {
  docs: { id: string; name: string; amount: number | string | null; date: string | null; collecte: "validee" | "a_valider" | "annulee" | "aucune" }[];
  declarations?: { id: string; amount: number | string | null; date: string | null; collecte: "validee" | "a_valider" | "annulee" | "aucune" }[];
  collectes_sans_document: { date: string; status: string }[];
};
const COLLECTE_STATE: Record<string, string> = { validee: "collecte validée", a_valider: "collecte pas encore validée", annulee: "collecte annulée", aucune: "aucune collecte ce jour-là" };
const fmtShort = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });

// Périodes qui attendent des valeurs avant de créer leur Cerfa automatique (migration 087)
type Waiting = { partner_id: string; city_id: string; period_start: string; period_end: string; missing: { collecte_id: string; date: string; reason: string }[]; partners: Rel<{ name: string }> };
const REASON_LABEL: Record<string, string> = {
  non_saisie: "collecte non renseignée", sans_ligne: "aucune ligne de poids", valeur_manquante: "valeur manquante",
  collecte_non_validee: "collecte pas encore validée par le logisticien", aucune_collecte: "aucune collecte validée à cette date (date du justificatif à vérifier)",
};

type Late = { partner_id: string; partner_name: string; city_id: string; frequency: string; period_start: string; period_end: string; due_date: string; doc_count: number };

const first = <T,>(v: Rel<T>): T | null => (Array.isArray(v) ? (v[0] ?? null) : v);
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

type StatusFilter = "actives" | "soumise" | "validee" | "emise" | "refusee" | "all";
const FILTERS: [StatusFilter, string][] = [
  ["actives", "En cours"],
  ["soumise", "À valider"],
  ["validee", "À traiter"],
  ["emise", "Émises"],
  ["refusee", "Refusées"],
  ["all", "Toutes"],
];

function Counter({ label, value, sub, onClick, active }: { label: string; value: number; sub: string; onClick?: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-2xl border bg-[var(--card)] px-[18px] py-4 text-left shadow-[var(--shadow)] ${active ? "border-[var(--navy-deep)]" : "border-[var(--border)]"}`}
    >
      <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">{label}</span>
      <span className="font-display text-[28px] font-black tabular-nums">{value}</span>
      <div className="mt-1 text-[11.5px] text-[var(--slate)]">{sub}</div>
    </button>
  );
}

const selectCls = "rounded-[11px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-3 py-2 text-[12.5px] font-semibold text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

/** Accueil de la Comptabilité (et file "à valider" du Responsable d'antenne) : les demandes de Cerfa fonctionnent
 * comme des tickets — compteurs, file filtrable, validation / refus avec commentaire, téléversement du Cerfa. */
export default function CerfaDesk({ compact = false }: { compact?: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const { ready, role, isAll, cityId: headerCity } = useCity();
  const canIssue = isSuper(role);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [status, setStatus] = useState<StatusFilter>("actives");
  const [pickedCity, setPickedCity] = useState(""); // filtre de ville de la page, utile seulement en vue « toutes les villes »
  const [partnerId, setPartnerId] = useState("");
  const [refusing, setRefusing] = useState<{ id: string; comment: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [late, setLate] = useState<Late[]>([]);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [mails, setMails] = useState<CerfaMailRow[]>([]);
  const [generated, setGenerated] = useState<Record<string, string>>({}); // demandes venues du générateur : demande → numéro de reçu
  const [mailDlg, setMailDlg] = useState<{ row: Row; to: string; custom: boolean; message: string; options: CerfaRecipient[]; busy: boolean; error: string | null } | null>(null);
  const [cityNames, setCityNames] = useState<Record<string, string>>({});
  const [delDlg, setDelDlg] = useState<{ row: Row; busy: boolean; error: string | null } | null>(null); // suppression définitive d'une demande
  const [checks, setChecks] = useState<Record<string, Checks>>({}); // contrôles des demandes à valider
  const [amountEdit, setAmountEdit] = useState<Record<string, string>>({}); // correction d'un montant : « demande:document » → saisie
  // téléversement d'un Cerfa : le numéro d'ordre est lu dans le PDF, la date vient des collectes choisies par le partenaire
  const [issueDlg, setIssueDlg] = useState<{ row: Row; file: File; orderNo: string; detected: boolean; dates: string[]; datesError: boolean; day: string; dupe: string | null; busy: boolean } | null>(null);
  const uploadFor = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lateBox = useRef<HTMLDivElement>(null);

  const fetchRows = async () => {
    const r = await supabase.from("cerfa_requests").select(SELECT).order("created_at", { ascending: false }).limit(2000);
    if (!r.error) return r;
    const r1 = await supabase.from("cerfa_requests").select(SELECT_092).order("created_at", { ascending: false }).limit(2000); // avant la migration 094
    if (!r1.error) return r1;
    const r2 = await supabase.from("cerfa_requests").select(SELECT_087).order("created_at", { ascending: false }).limit(2000); // avant la migration 092
    if (!r2.error) return r2;
    return await supabase.from("cerfa_requests").select(SELECT_BASE).order("created_at", { ascending: false }).limit(2000); // avant la migration 087
  };
  function apply({ data, error }: Awaited<ReturnType<typeof fetchRows>>) {
    if (error) setMsg({ ok: false, text: "Chargement impossible : " + error.message + " (la migration 044 est-elle passée ?)" });
    else {
      const list = (data ?? []) as unknown as Row[];
      setRows(list);
      void loadChecks(list);
    }
    setLoading(false);
  }
  /** Contrôles (collectes sans justificatif, état des collectes) des demandes encore à valider qui contiennent des justificatifs. */
  async function loadChecks(list: Row[]) {
    const todo = list.filter((r) => r.status === "soumise" && ((r.cerfa_request_documents ?? []).length > 0 || (r.cerfa_request_declarations ?? []).length > 0));
    const out: Record<string, Checks> = {};
    await Promise.all(todo.map(async (r) => {
      const { data, error } = await supabase.rpc("cerfa_request_checks", { p_id: r.id });
      if (!error && data) out[r.id] = data as Checks;
    }));
    setChecks(out);
  }
  /** L'antenne corrige le montant d'un justificatif tant que la demande n'est pas validée ; le total de la demande suit. */
  async function saveAmount(r: Row, documentId: string, kind: "doc" | "decl" = "doc") {
    const key = r.id + ":" + documentId;
    const v = Number((amountEdit[key] ?? "").replace(/\s/g, "").replace(",", "."));
    if (!(v > 0)) return setMsg({ ok: false, text: "Indique un montant supérieur à 0." });
    setBusyId(r.id);
    setMsg(null);
    const { error } = kind === "doc"
      ? await supabase.rpc("antenne_set_doc_amount", { p_request: r.id, p_document: documentId, p_amount: v })
      : await supabase.rpc("antenne_set_declaration_amount", { p_request: r.id, p_declaration: documentId, p_amount: v });
    setBusyId(null);
    if (error) return setMsg({ ok: false, text: error.message });
    setAmountEdit((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== key)));
    setMsg({ ok: true, text: "Montant corrigé : le total de la demande est mis à jour." });
    apply(await fetchRows());
  }
  useEffect(() => {
    fetchRows().then(apply);
    supabase.rpc("cerfa_late_partners").then(({ data }) => setLate((data ?? []) as Late[]));
    supabase.from("cerfa_periods").select("partner_id,city_id,period_start,period_end,missing,partners(name)").eq("status", "attente").order("period_start").then(({ data, error }) => !error && setWaiting((data ?? []) as unknown as Waiting[]));
    loadMails();
    // silencieux : réservé à la comptabilité, et la colonne n'existe qu'après la migration 127
    supabase.from("cerfa_receipts").select("number,request_id").not("request_id", "is", null).then(({ data }) => setGenerated(Object.fromEntries((data ?? []).map((r) => [r.request_id as string, r.number as string]))));
    supabase.from("cities").select("id,name").then(({ data }) => setCityNames(Object.fromEntries((data ?? []).map((c) => [c.id as string, c.name as string]))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // La ville choisie en haut de l'écran commande tout : Montpellier ne voit que ses Cerfa, Lyon les siens.
  // Seule la vue « toutes les villes » (Superadmin / Comptabilité) les mélange, avec un filtre de ville en plus.
  const cityId = isAll ? pickedCity : (headerCity ?? "");
  const inScope = useMemo(() => (isAll ? rows : rows.filter((r) => r.city_id === headerCity)), [rows, isAll, headerCity]);
  const lateScoped = isAll ? late : late.filter((l) => l.city_id === headerCity);
  const waitingScoped = isAll ? waiting : waiting.filter((w) => w.city_id === headerCity);
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
  const toValidate = inScope.filter((r) => r.status === "soumise").length;
  const toProcess = inScope.filter((r) => r.status === "validee").length;
  const issuedThisMonth = inScope.filter((r) => r.status === "emise" && (r.issued_at ?? "") >= monthStart).length;

  const cities = useMemo(() => Array.from(new Map(inScope.map((r) => [r.city_id, first(r.cities)?.name ?? "Ville"])).entries()).sort((a, b) => a[1].localeCompare(b[1])), [inScope]);
  const partners = useMemo(
    () => Array.from(new Map(inScope.filter((r) => !cityId || r.city_id === cityId).map((r) => [r.partner_id, first(r.partners)?.name ?? "Partenaire"])).entries()).sort((a, b) => norm(a[1]).localeCompare(norm(b[1]))),
    [inScope, cityId],
  );

  const visible = inScope
    .filter((r) => (status === "all" ? true : status === "actives" ? r.status === "generee" || r.status === "soumise" || r.status === "validee" : r.status === status))
    .filter((r) => !cityId || r.city_id === cityId)
    .filter((r) => !partnerId || r.partner_id === partnerId)
    .sort((a, b) => {
      const aa = a.status === "generee" || a.status === "soumise" || a.status === "validee";
      const bb = b.status === "generee" || b.status === "soumise" || b.status === "validee";
      if (aa !== bb) return aa ? -1 : 1; // en cours d'abord, la plus ancienne en premier ; le reste du plus récent au plus ancien
      return aa ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at);
    });
  const lastIssued = inScope.filter((r) => r.status === "emise").sort((a, b) => (b.issued_at ?? "").localeCompare(a.issued_at ?? "")).slice(0, 10);

  async function review(id: string, decision: "validee" | "refusee", comment?: string) {
    setBusyId(id);
    setMsg(null);
    const { error } = await supabase.rpc("review_cerfa_request", { p_id: id, p_decision: decision, p_comment: comment ?? null });
    setBusyId(null);
    if (error) return setMsg({ ok: false, text: error.message });
    setRefusing(null);
    setMsg({ ok: true, text: decision === "validee" ? "Demande validée : elle est maintenant à traiter par la comptabilité." : "Demande refusée : le partenaire verra votre commentaire." });
    apply(await fetchRows());
  }

  /** Étape 1 : on lit le numéro d'ordre dans le PDF et on récupère les dates de collecte, puis la comptabilité confirme. */
  async function prepareIssue(row: Row, file: File) {
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return setMsg({ ok: false, text: "Le Cerfa doit être un fichier PDF." });
    if (file.size > 15 * 1024 * 1024) return setMsg({ ok: false, text: "Fichier trop lourd (15 Mo maximum)." });
    setBusyId(row.id);
    setMsg(null);
    const [orderNo, datesRes] = await Promise.all([readOrderNumber(file), supabase.rpc("cerfa_request_dates", { p_id: row.id })]);
    setBusyId(null);
    setIssueDlg({
      row, file, orderNo: orderNo ?? "", detected: !!orderNo,
      dates: datesRes.error ? [] : ((datesRes.data ?? []) as string[]), datesError: !!datesRes.error,
      day: new Date().toISOString().slice(0, 10), dupe: null, busy: false,
    });
  }
  /** Étape 2 : après confirmation. Un numéro déjà utilisé par un autre Cerfa est signalé une fois (on peut insister). */
  async function confirmIssue() {
    const d = issueDlg;
    if (!d) return;
    const dp = cerfaDatePart(d.dates, d.day);
    const name = cerfaFileName(d.orderNo, dp.part);
    if (d.dupe === null) {
      setIssueDlg({ ...d, busy: true });
      const { data } = await supabase.from("cerfa_requests").select("id,partners(name)").neq("id", d.row.id).ilike("cerfa_name", `Cerfa_N${d.orderNo.trim()}\\_%`).limit(1);
      const other = (data ?? [])[0] as { partners: Rel<{ name: string }> } | undefined;
      if (other) return setIssueDlg({ ...d, busy: false, dupe: first(other.partners)?.name ?? "un autre partenaire" });
    }
    setIssueDlg(null);
    await issue(d.row, d.file, name);
  }

  async function issue(row: Row, file: File, name: string) {
    setBusyId(row.id);
    setMsg(null);
    const path = `${row.partner_id}/${row.id}-${name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const up = await supabase.storage.from("cerfa").upload(path, file, { contentType: "application/pdf" });
    if (up.error) {
      setBusyId(null);
      return setMsg({ ok: false, text: "Envoi du fichier impossible : " + up.error.message });
    }
    const { error } = await supabase.rpc("issue_cerfa_request", { p_id: row.id, p_path: path, p_name: name });
    setBusyId(null);
    if (error) {
      await supabase.storage.from("cerfa").remove([path]);
      return setMsg({ ok: false, text: error.message });
    }
    setMsg({ ok: true, text: "Cerfa téléversé : le partenaire le retrouve dans « Mes Cerfa »." });
    // envoi par mail tout de suite (si la fiche du partenaire l'autorise) ; en cas d'échec, un nouvel essai part chaque matin
    if (cerfaAutoSendOf(first(row.partners)?.fiche ?? null).enabled) {
      const res = await fetch("/api/cerfa/send-auto", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: row.id }) }).catch(() => null);
      const j = res ? await res.json().catch(() => ({})) : {};
      setMsg(res?.ok && j.sent
        ? { ok: true, text: `Cerfa téléversé et envoyé par mail à ${j.to}.` }
        : { ok: false, text: "Cerfa téléversé, mais l'envoi par mail n'a pas abouti : " + (j.error ?? "réseau indisponible") + ". Un nouvel essai part chaque matin ; tu peux aussi l'envoyer à la main depuis la ligne." });
    }
    apply(await fetchRows());
  }

  /** Supprime la demande, ses documents et ses déclarations (base), puis efface leurs fichiers du stockage. */
  async function confirmDelete() {
    if (!delDlg) return;
    const row = delDlg.row;
    setDelDlg({ ...delDlg, busy: true, error: null });
    const { data, error } = await supabase.rpc("delete_cerfa_request", { p_id: row.id });
    if (error) return setDelDlg((d) => (d ? { ...d, busy: false, error: error.message + " (la migration 099 est-elle passée ?)" } : d));
    const res = (data ?? {}) as { documents?: { bucket: string; path: string }[]; cerfa_path?: string | null };
    // fichiers : au mieux, la base est déjà à jour même si un fichier résiste
    const byBucket = new Map<string, string[]>();
    for (const d of res.documents ?? []) byBucket.set(d.bucket, [...(byBucket.get(d.bucket) ?? []), d.path]);
    if (res.cerfa_path) byBucket.set("cerfa", [...(byBucket.get("cerfa") ?? []), res.cerfa_path]);
    let leftovers = 0;
    for (const [bucket, paths] of byBucket) {
      const rm = await supabase.storage.from(bucket).remove(paths);
      if (rm.error) leftovers += paths.length;
    }
    setDelDlg(null);
    setMsg({ ok: true, text: `Demande de ${first(row.partners)?.name ?? "partenaire"} supprimée avec ses documents.${leftovers ? ` ${leftovers} fichier(s) n'ont pas pu être effacés du stockage (sans conséquence sur la liste).` : ""}` });
    apply(await fetchRows());
    loadMails();
  }

  function loadMails() {
    supabase.from("cerfa_mails").select("id,request_id,to_email,mode,status,error,sent_at").order("sent_at", { ascending: false }).limit(3000).then(({ data }) => setMails((data ?? []) as CerfaMailRow[]));
  }
  function openMail(row: Row) {
    const fiche = first(row.partners)?.fiche ?? null;
    const targets = cerfaTargets(fiche);
    // plusieurs contacts cochés « Reçoit les Cerfa » : un seul mail à tous, proposé en premier
    const options = [...(targets.length > 1 ? [{ email: targets.map((t) => t.email).join(", "), label: "Tous les contacts cochés" }] : []), ...cerfaRecipients(fiche)];
    const def = cerfaDefaultRecipient(fiche);
        const dates = [
      ...(row.cerfa_request_documents ?? []).flatMap((d) => { const doc = first(d.documents); const v = doc?.doc_date ?? first(doc?.collectes ?? null)?.scheduled_date; return v ? [v] : []; }),
      ...(row.cerfa_request_declarations ?? []).flatMap((d) => { const dc = first(d.partner_declarations); const v = first(dc?.collectes ?? null)?.scheduled_date; return v ? [v] : []; }),
      ...(row.cerfa_request_collectes ?? []).flatMap((c) => (first(c.collectes)?.scheduled_date ? [first(c.collectes)!.scheduled_date] : [])),
    ];
    const phrase = cerfaPeriodPhrase({ periodStart: row.period_start, periodEnd: row.period_end, dates });
    setMailDlg({ row, to: def?.email ?? "", custom: !def, message: defaultCerfaMessage(row.total_value, row.issued_at, { phrase, spaceUrl: `${window.location.origin}/espace-partenaire` }), options, busy: false, error: null });
  }
  async function sendMail() {
    if (!mailDlg || !areEmails(mailDlg.to)) return;
    setMailDlg({ ...mailDlg, busy: true, error: null });
    try {
      const res = await fetch("/api/cerfa/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: mailDlg.row.id, to: mailDlg.to.trim(), message: mailDlg.message }) });
      const j = (await res.json().catch(() => ({}))) as { error?: string; to?: string };
      if (!res.ok) return setMailDlg((d) => (d ? { ...d, busy: false, error: j.error ?? "Envoi impossible." } : d));
      setMailDlg(null);
      setMsg({ ok: true, text: `Cerfa envoyé par mail à ${j.to ?? mailDlg.to}.` });
      loadMails();
    } catch (e) {
      setMailDlg((d) => (d ? { ...d, busy: false, error: (e as Error).message } : d));
    }
  }

  const fail = (e: unknown) => setMsg({ ok: false, text: (e as Error).message });

  if (!ready) return <div className="py-10 text-center text-[13px] text-[var(--slate)]">Chargement…</div>;

  return (
    <div>
      <div className="mb-4">
        {CERFA_GENERATION_ENABLED && canIssue && !compact && (
          <Link href="/comptabilite/generateur" className="float-right ml-4 flex items-center gap-2 rounded-[40px] bg-[#eb6834] px-6 py-3 font-display text-[15px] font-black text-white shadow-[var(--shadow)] hover:opacity-90">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5"><path d="M7 3 H14 L19 8 V21 H7 Z" /><path d="M14 3 V8 H19" /><path d="M13 12 V18 M10 15 H16" /></svg>
            Générateur de CERFA
          </Link>
        )}
        <h1 className={`font-display leading-none font-black ${compact ? "text-[28px]" : "text-[32px]"}`}>{canIssue ? "Suivi des Cerfa" : "Cerfa de mon antenne"}</h1>
        {!compact && (
          <p className="mt-1 text-[13.5px] text-[var(--slate)]">
            {canIssue ? "Reçus fiscaux demandés par les partenaires donateurs : validation, émission et archivage." : "Reçus fiscaux demandés par les partenaires de ton antenne : tu valides ou refuses les demandes, la comptabilité émet les Cerfa."}
          </p>
        )}
      </div>

      {/* compact (mobile) : 3 compteurs côte à côte, sans les alertes de retard ni la liste des derniers Cerfa (voir le PC) */}
      <div className={compact ? "mb-4 grid grid-cols-3 gap-2" : `mb-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 ${canIssue ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
        <Counter label="À valider" value={toValidate} sub={compact ? "" : "en attente du responsable d'antenne"} onClick={() => setStatus("soumise")} active={status === "soumise"} />
        <Counter label="À traiter" value={toProcess} sub={compact ? "" : "validées, Cerfa à émettre"} onClick={() => setStatus("validee")} active={status === "validee"} />
        {canIssue && !compact && <Counter label="En retard" value={lateScoped.length} sub="partenaires sans demande" onClick={() => lateBox.current?.scrollIntoView({ behavior: "smooth" })} />}
        <Counter label={compact ? "Émis (mois)" : "Émis ce mois-ci"} value={issuedThisMonth} sub={compact ? "" : "Cerfa téléversés"} onClick={() => setStatus("emise")} active={status === "emise"} />
      </div>

      {!compact && waitingScoped.length > 0 && (
        <div className="mb-5 rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
          <h2 className="font-display text-[16px] font-black text-[var(--navy)]">Cerfa automatiques en attente ({waitingScoped.length})</h2>
          <p className="mb-2.5 text-[11.5px] text-[var(--slate)]">Une demande n&apos;est créée que lorsque les collectes concernées ont été validées par le logisticien (et, pour les boulangeries, valorisées). Dès qu&apos;elles le sont, la demande apparaît toute seule. Si la date d&apos;un justificatif est fausse, le partenaire peut le supprimer et le redéposer.</p>
          <div className="flex flex-col gap-1.5">
            {waitingScoped.map((w) => {
              const by: Record<string, string[]> = {};
              for (const m of w.missing) (by[m.reason] ??= []).push(new Date(m.date + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short" }));
              return (
                <details key={w.partner_id + w.period_start} className="rounded-xl bg-[var(--input-bg)] px-3.5 py-2.5 text-[12.5px]">
                  <summary className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="min-w-[150px] flex-1 font-bold text-[var(--navy)]">{first(w.partners)?.name ?? "Partenaire"}</span>
                    <span className="text-[var(--slate)]">{cityNames[w.city_id] ?? ""}</span>
                    <span className="text-[var(--slate)]">du {new Date(w.period_start + "T12:00:00").toLocaleDateString("fr-FR")} au {new Date(w.period_end + "T12:00:00").toLocaleDateString("fr-FR")}</span>
                    <span className="font-semibold text-[var(--warn)]">{w.missing.length} point{w.missing.length > 1 ? "s" : ""} à régler</span>
                  </summary>
                  <ul className="mt-1.5 ml-4 list-disc text-[var(--slate)]">
                    {Object.entries(by).map(([reason, dates]) => (
                      <li key={reason}>{REASON_LABEL[reason] ?? reason} : {dates.join(", ")}</li>
                    ))}
                  </ul>
                </details>
              );
            })}
          </div>
        </div>
      )}

      {canIssue && !compact && lateScoped.length > 0 && (
        <div ref={lateBox} className="mb-5 rounded-2xl border border-[var(--warn)] bg-[var(--warn-bg)] p-4">
          <h2 className="font-display text-[16px] font-black text-[var(--navy)]">Alertes de retard ({lateScoped.length})</h2>
          <p className="mb-2.5 text-[11.5px] text-[var(--slate)]">Partenaires dont des justificatifs de don sont sans demande de Cerfa plus de 15 jours après la fin de leur période : collecte jamais validée, date du justificatif à vérifier, ou demande refusée à régler avec le partenaire.</p>
          <div className="flex flex-col gap-1.5">
            {lateScoped.map((l) => (
              <div key={l.partner_id} className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl bg-[var(--card)] px-3.5 py-2.5 text-[12.5px]">
                <span className="min-w-[150px] flex-1 font-bold text-[var(--navy)]">{l.partner_name}</span>
                <span className="text-[var(--slate)]">{cityNames[l.city_id] ?? ""}</span>
                <span className="text-[var(--slate)]">{l.frequency} · du {new Date(l.period_start).toLocaleDateString("fr-FR")} au {new Date(l.period_end).toLocaleDateString("fr-FR")}</span>
                <span className="font-semibold text-[var(--warn)]">{l.doc_count} justificatif{l.doc_count > 1 ? "s" : ""} sans Cerfa</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mb-3.5 flex flex-wrap items-center gap-2.5">
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map(([k, l]) => (
            <button
              key={k}
              type="button"
              onClick={() => setStatus(k)}
              className="rounded-[40px] border-[1.5px] px-3.5 py-1.5 text-[12.5px] font-bold whitespace-nowrap"
              style={{ borderColor: status === k ? "var(--navy-deep)" : "var(--border)", background: status === k ? "var(--navy-deep)" : "var(--card)", color: status === k ? "var(--panel-fg)" : "var(--slate)" }}
            >
              {l}
            </button>
          ))}
        </div>
        {!compact && <span className="flex-1" />}
        {!compact && isAll && cities.length > 1 && (
          <select className={selectCls} value={pickedCity} onChange={(e) => { setPickedCity(e.target.value); setPartnerId(""); }}>
            <option value="">Toutes les antennes</option>
            {cities.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
        {!compact && (
          <select className={selectCls} value={partnerId} onChange={(e) => setPartnerId(e.target.value)}>
            <option value="">Tous les partenaires</option>
            {partners.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
      </div>

      {msg && <div className={`mb-3.5 rounded-xl px-3.5 py-2.5 text-[12.5px] font-semibold ${msg.ok ? "bg-[var(--good-bg)] text-[var(--good)]" : "bg-[var(--critical-bg)] text-[var(--critical)]"}`}>{msg.text}</div>}

      <input
        ref={fileInput}
        type="file"
        accept=".pdf,application/pdf"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          const row = rows.find((r) => r.id === uploadFor.current);
          if (f && row) void prepareIssue(row, f);
        }}
      />

      {issueDlg && (() => {
        const d = issueDlg;
        const dp = cerfaDatePart(d.dates, d.day);
        const okNo = /^[0-9A-Za-z-]{3,20}$/.test(d.orderNo.trim());
        const fmtD = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR");
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(0,10,30,0.45)] p-4" onClick={() => !d.busy && setIssueDlg(null)}>
            <div role="dialog" aria-modal="true" className="max-h-[92vh] w-full max-w-[540px] overflow-auto rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
              <h3 className="font-display text-[21px] font-black text-[var(--navy)]">Émettre le Cerfa</h3>
              <p className="mb-3 text-[12.5px] text-[var(--slate)]">{first(d.row.partners)?.name ?? "Partenaire"} · {fmtEuro(d.row.total_value)} · fichier « {d.file.name} »</p>

              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">N° d&apos;ordre du reçu</label>
              <input
                value={d.orderNo}
                onChange={(e) => setIssueDlg({ ...d, orderNo: e.target.value, dupe: null })}
                inputMode="numeric"
                placeholder="Ex. 20260285"
                className="w-full rounded-[11px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 font-display text-[18px] font-black text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
              />
              <p className={`mt-1 text-[11.5px] font-semibold ${d.detected ? "text-[var(--good)]" : "text-[var(--critical)]"}`}>
                {d.detected ? "✓ Lu dans le PDF : vérifie qu'il correspond bien au reçu." : "Numéro introuvable dans le PDF (fichier scanné ou autre modèle) : tape-le ici."}
              </p>

              <label className="mt-3.5 mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Date de collecte</label>
              {d.dates.length > 0 ? (
                <p className="rounded-[11px] bg-[var(--input-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--navy)]">
                  {d.dates.length === 1 ? fmtD(d.dates[0]) : `du ${fmtD(d.dates[0])} au ${fmtD(d.dates[d.dates.length - 1])} (${d.dates.length} collectes)`}
                  <span className="block text-[11.5px] font-normal text-[var(--slate)]">Choisie par le partenaire dans l&apos;app.</span>
                </p>
              ) : (
                <>
                  <input type="date" value={d.day} onChange={(e) => setIssueDlg({ ...d, day: e.target.value || d.day })} className="w-full rounded-[11px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-[13px] text-[var(--navy)] outline-none focus:border-[var(--turquoise)]" />
                  <p className="mt-1 text-[11.5px] font-semibold text-[var(--warn)]">
                    {d.datesError ? "Dates de collecte indisponibles (migration 091 à exécuter) : " : "Le partenaire n'a rattaché aucune collecte à cette demande : "}date à renseigner (par défaut, aujourd&apos;hui).
                  </p>
                </>
              )}

              <div className="mt-4 rounded-[11px] border border-dashed border-[var(--border)] px-3 py-2 text-[12.5px] text-[var(--slate)]">
                Nom du fichier : <strong className="break-all text-[var(--navy)]">{okNo ? cerfaFileName(d.orderNo, dp.part) : "—"}</strong>
              </div>
              {d.dupe && <div className="mt-2 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">Un Cerfa de « {d.dupe} » porte déjà ce numéro d&apos;ordre. Vérifie le fichier avant d&apos;émettre.</div>}

              <div className="mt-4 flex justify-end gap-2">
                <button type="button" disabled={d.busy} onClick={() => setIssueDlg(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--slate)]">Annuler</button>
                <button type="button" disabled={d.busy || !okNo} onClick={confirmIssue} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">
                  {d.busy ? "Vérification…" : d.dupe ? "Émettre quand même" : "Émettre le Cerfa"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {delDlg && (() => {
        const row = delDlg.row;
        const docNames = (row.cerfa_request_documents ?? []).map((d) => first(d.documents)?.name).filter((n): n is string => !!n);
        const nDecl = (row.cerfa_request_declarations ?? []).length;
        const nMails = mails.filter((m) => m.request_id === row.id).length;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(0,10,30,0.45)] p-4" onClick={() => !delDlg.busy && setDelDlg(null)}>
            <div role="dialog" aria-modal="true" className="max-h-[92vh] w-full max-w-[520px] overflow-auto rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
              <h3 className="font-display text-[21px] font-black text-[var(--critical)]">Supprimer cette demande ?</h3>
              <p className="mb-3 text-[12.5px] text-[var(--slate)]">{first(row.partners)?.name ?? "Partenaire"} · {fmtEuro(row.total_value)} · {CERFA_STATUS_LABEL[row.status]}</p>
              <p className="mb-1.5 text-[13px] font-semibold text-[var(--navy)]">Seront supprimés définitivement :</p>
              <ul className="mb-3 ml-5 list-disc text-[13px] text-[var(--navy)]">
                <li>la demande de Cerfa</li>
                {docNames.length > 0 && <li>{docNames.length} document{docNames.length > 1 ? "s" : ""} : {docNames.join(", ")}</li>}
                {nDecl > 0 && <li>{nDecl} déclaration{nDecl > 1 ? "s" : ""} faite{nDecl > 1 ? "s" : ""} par le lien</li>}
                {row.cerfa_path && <li>le <strong>Cerfa émis</strong> ({row.cerfa_name ?? "PDF"})</li>}
                {nMails > 0 && <li>l&apos;historique de {nMails} envoi{nMails > 1 ? "s" : ""} par mail</li>}
              </ul>
              {row.status === "emise" && <div className="mb-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">Ce reçu fiscal a déjà été émis : le partenaire l&apos;a peut-être déjà reçu par mail.</div>}
              <p className="mb-3 text-[12.5px] font-semibold text-[var(--critical)]">Cette action est irréversible.</p>
              {delDlg.error && <div className="mb-3 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--critical)]">{delDlg.error}</div>}
              <div className="flex justify-end gap-2">
                <button type="button" disabled={delDlg.busy} onClick={() => setDelDlg(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--slate)]">Annuler</button>
                <button type="button" disabled={delDlg.busy} onClick={confirmDelete} className="rounded-[40px] bg-[var(--critical)] px-4 py-2 font-display text-[12.5px] font-bold text-white disabled:opacity-50">{delDlg.busy ? "Suppression…" : "Supprimer définitivement"}</button>
              </div>
            </div>
          </div>
        );
      })()}

      {mailDlg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(0,10,30,0.45)] p-4" onClick={() => !mailDlg.busy && setMailDlg(null)}>
          <div role="dialog" aria-modal="true" className="max-h-[92vh] w-full max-w-[540px] overflow-auto rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-display text-[21px] font-black text-[var(--navy)]">Envoyer le Cerfa par mail</h3>
            <p className="mb-3 text-[12.5px] text-[var(--slate)]">{first(mailDlg.row.partners)?.name ?? "Partenaire"} · {fmtEuro(mailDlg.row.total_value)}{mailDlg.row.issued_at ? ` · émis le ${fmtLongDate(mailDlg.row.issued_at)}` : ""}</p>
            <label className="mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Destinataire</label>
            <select
              className={selectCls + " w-full"}
              value={mailDlg.custom ? "__other" : mailDlg.to}
              onChange={(e) => setMailDlg({ ...mailDlg, custom: e.target.value === "__other", to: e.target.value === "__other" ? "" : e.target.value })}
            >
              {mailDlg.options.map((o) => <option key={o.email} value={o.email}>{o.label} · {o.email}</option>)}
              <option value="__other">Autre adresse…</option>
            </select>
            {mailDlg.custom && (
              <input autoFocus type="email" placeholder="adresse@exemple.fr" value={mailDlg.to} onChange={(e) => setMailDlg({ ...mailDlg, to: e.target.value })} className="mt-2 w-full rounded-[11px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-[13px] text-[var(--navy)] outline-none focus:border-[var(--turquoise)]" />
            )}
            {mailDlg.options.length === 0 && !mailDlg.custom && <p className="mt-1 text-[11.5px] font-semibold text-[var(--critical)]">Aucune adresse e-mail sur la fiche du partenaire : choisis « Autre adresse ».</p>}
            <label className="mt-3 mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Message</label>
            <textarea rows={7} value={mailDlg.message} onChange={(e) => setMailDlg({ ...mailDlg, message: e.target.value })} className="w-full rounded-[13px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-[13px] text-[var(--navy)] outline-none focus:border-[var(--turquoise)]" />
            <p className="mt-2 text-[12px] text-[var(--slate)]">📎 Le Cerfa ({mailDlg.row.cerfa_name ?? "PDF"}) est joint automatiquement.</p>
            {mailDlg.error && <div className="mt-2 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--critical)]">{mailDlg.error}</div>}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" disabled={mailDlg.busy} onClick={() => setMailDlg(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--slate)]">Annuler</button>
              <button type="button" disabled={mailDlg.busy || !areEmails(mailDlg.to)} onClick={sendMail} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">{mailDlg.busy ? "Envoi…" : "Envoyer"}</button>
            </div>
          </div>
        </div>
      )}
      {loading ? (
        <p className="py-8 text-center text-[13px] text-[var(--slate)]">Chargement…</p>
      ) : visible.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-8 text-center text-[13px] text-[var(--slate)]">Aucune demande pour ces filtres.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {visible.map((r) => {
            const st = CERFA_STATUS_STYLE[r.status];
            const docLines = (r.cerfa_request_documents ?? []).flatMap((d) => {
              const doc = first(d.documents);
              return doc ? [{ kind: "doc" as const, id: d.document_id, name: doc.name, storage_path: doc.storage_path as string | null, amount: doc.don_amount ?? null, date: doc.doc_date ?? null }] : [];
            });
            const declLines = (r.cerfa_request_declarations ?? []).map((d) => {
              const dc = first(d.partner_declarations);
              return { kind: "decl" as const, id: d.declaration_id, name: `Déclaration par le lien du ${dc ? fmtShort(dc.created_at.slice(0, 10)) : "—"}${dc?.note ? " · « " + dc.note + " »" : ""}`, storage_path: null as string | null, amount: d.value as number | string | null, date: first(dc?.collectes ?? null)?.scheduled_date ?? null };
            });
            const docsFull = [...docLines, ...declLines].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.name.localeCompare(b.name));
            const busy = busyId === r.id;
            return (
              <div key={r.id} className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]" style={{ borderLeft: `4px solid ${st.fg}` }}>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="font-display text-[16px] font-black text-[var(--navy)]">{first(r.partners)?.name ?? "Partenaire"}</span>
                  {generated[r.id] && <span className="rounded-[40px] bg-[var(--track)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--navy)]">Générateur · n° {generated[r.id]}</span>}
                  <span className="text-[12px] font-semibold text-[var(--slate)]">{first(r.cities)?.name ?? ""}</span>
                  {r.auto && r.period_start && r.period_end ? <span className="rounded-[40px] bg-[var(--turq-bg,#e3f5f9)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[#0e6b7a]">{r.period_start === r.period_end ? <>Automatique · collecte du {new Date(r.period_start + "T12:00:00").toLocaleDateString("fr-FR")}</> : <>Automatique · du {new Date(r.period_start + "T12:00:00").toLocaleDateString("fr-FR")} au {new Date(r.period_end + "T12:00:00").toLocaleDateString("fr-FR")}</>}</span> : <span className="text-[12px] text-[var(--slate)]">demandé le {fmtDay(r.created_at)}</span>}
                  <span className="flex-1" />
                  <span className="font-display text-[16px] font-black text-[var(--navy)]">{fmtEuro(r.total_value)}</span>
                  <span className="rounded-[40px] px-2.5 py-1 text-[10.5px] font-bold uppercase" style={{ background: st.bg, color: st.fg }}>{CERFA_STATUS_LABEL[r.status]}</span>
                </div>

                {docsFull.length > 0 && (
                  <div className="mt-2.5">
                    <div className="mb-1.5 text-[12px] font-bold text-[var(--navy)]">
                      {docLines.length > 0 && <>{docLines.length} document{docLines.length > 1 ? "s" : ""}</>}
                      {docLines.length > 0 && declLines.length > 0 && " + "}
                      {declLines.length > 0 && <>{declLines.length} déclaration{declLines.length > 1 ? "s" : ""} par le lien</>}
                      {" "}· total {fmtEuro(r.total_value)}
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {docsFull.map((d) => {
                        const key = r.id + ":" + d.id;
                        const ck = d.kind === "doc" ? checks[r.id]?.docs.find((x) => x.id === d.id) : checks[r.id]?.declarations?.find((x) => x.id === d.id);
                        const editable = r.status === "soumise" && d.amount != null;
                        const edited = amountEdit[key];
                        return (
                          <div key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-[var(--input-bg)] px-3 py-2 text-[12.5px]">
                            {d.storage_path ? (
                              <button type="button" onClick={() => openDocument(supabase, d.storage_path as string).catch(fail)} title="Consulter / télécharger" className="min-w-[140px] max-w-[320px] flex-1 truncate text-left font-semibold text-[var(--navy)] hover:text-[var(--turquoise)]">📎 {d.name}</button>
                            ) : (
                              <span className="min-w-[140px] max-w-[320px] flex-1 truncate font-semibold text-[var(--navy)]" title={d.name}>🔗 {d.name}</span>
                            )}
                            {d.date && <span className="text-[var(--slate)]">collecte du {fmtShort(d.date)}</span>}
                            {ck && ck.collecte !== "validee" && <span className="rounded-[40px] bg-[var(--warn-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--warn)]">{COLLECTE_STATE[ck.collecte]}</span>}
                            <span className="flex-1" />
                            {d.amount != null && editable ? (
                              <span className="flex items-center gap-1.5">
                                <input
                                  inputMode="decimal"
                                  aria-label={`Montant de ${d.name}`}
                                  value={edited ?? String(Number(d.amount)).replace(".", ",")}
                                  onChange={(e) => setAmountEdit({ ...amountEdit, [key]: e.target.value })}
                                  className="w-[96px] rounded-[9px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2 py-1 text-right font-display text-[13px] font-black text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
                                />
                                <span className="text-[var(--slate)]">€</span>
                                {edited !== undefined && (
                                  <button type="button" disabled={busy} onClick={() => saveAmount(r, d.id, d.kind)} className="rounded-[40px] bg-[var(--navy-deep)] px-3 py-1 font-display text-[11.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">Enregistrer</button>
                                )}
                              </span>
                            ) : d.amount != null ? (
                              <span className="font-display text-[13px] font-black text-[var(--navy)]">{fmtEuro(d.amount)}</span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
                {r.status === "soumise" && (checks[r.id]?.collectes_sans_document ?? []).length > 0 && (
                  <div className="mt-2.5 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--warn)]">
                    ⚠ Collectes validées sans justificatif sur la période : {checks[r.id].collectes_sans_document.map((c) => fmtShort(c.date)).join(", ")}. Vérifie avec le partenaire s&apos;il manque des documents avant de valider.
                  </div>
                )}

                {r.auto && (r.cerfa_request_collectes ?? []).length > 0 && (
                  <details className="mt-2 text-[12px]">
                    <summary className="cursor-pointer text-[var(--slate)]">Récapitulatif : {(r.cerfa_request_collectes ?? []).length} collecte{(r.cerfa_request_collectes ?? []).length > 1 ? "s" : ""} de la période</summary>
                    <ul className="mt-1 ml-4 list-disc text-[var(--slate)]">
                      {[...(r.cerfa_request_collectes ?? [])]
                        .sort((a, b) => (first(a.collectes)?.scheduled_date ?? "").localeCompare(first(b.collectes)?.scheduled_date ?? ""))
                        .map((c, i) => (
                          <li key={i}>{first(c.collectes)?.scheduled_date ? new Date(first(c.collectes)!.scheduled_date + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "long" }) : "Collecte"} · {fmtEuro(c.value)}</li>
                        ))}
                    </ul>
                  </details>
                )}
                {r.status === "refusee" && r.refusal_comment && (
                  <div className="mt-2.5 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12px] text-[var(--critical)]"><strong>Motif du refus :</strong> {r.refusal_comment}</div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {r.status === "generee" && (canIssue && CERFA_GENERATION_ENABLED
                    ? <Link href="/comptabilite/generateur#recus" className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)]">Relire et valider</Link>
                    : <span className="text-[12px] text-[var(--slate)]">{CERFA_GENERATION_ENABLED ? "Préparé par la comptabilité, en attente de sa validation." : "Reçu préparé avec le générateur, actuellement en pause."}</span>)}
                  {r.status === "soumise" && (
                    <>
                      <button type="button" disabled={busy} onClick={() => review(r.id, "validee")} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">Valider</button>
                      <button type="button" disabled={busy} onClick={() => setRefusing(refusing?.id === r.id ? null : { id: r.id, comment: "" })} className="rounded-[40px] border-[1.5px] border-[var(--critical)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--critical)] disabled:opacity-50">Refuser</button>
                    </>
                  )}
                  {r.status === "validee" && canIssue && (
                    <button type="button" disabled={busy} onClick={() => { uploadFor.current = r.id; fileInput.current?.click(); }} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">
                      {busy ? "Envoi…" : "Téléverser le Cerfa"}
                    </button>
                  )}
                  {r.status === "validee" && !canIssue && <span className="text-[12px] text-[var(--slate)]">Validée — en attente d&apos;émission par la comptabilité.</span>}
                  {r.status === "emise" && r.cerfa_path && (
                    <button type="button" onClick={() => openCerfa(supabase, r.cerfa_path!).catch(fail)} className="rounded-[40px] border-[1.5px] border-[var(--good)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--good)] hover:bg-[var(--good-bg)]">Télécharger le Cerfa</button>
                  )}
                  {r.status === "emise" && r.cerfa_path && canIssue && (
                    <button type="button" onClick={() => openMail(r)} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)]">
                      ✉ {mails.some((m) => m.request_id === r.id && m.status === "envoye") ? "Renvoyer par mail" : "Envoyer par mail"}
                    </button>
                  )}
                  {canIssue && !generated[r.id] && r.status !== "generee" && (
                    <>
                      <span className="flex-1" />
                      <button type="button" onClick={() => setDelDlg({ row: r, busy: false, error: null })} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-2 font-display text-[12px] font-bold text-[var(--slate)] hover:border-[var(--critical)] hover:bg-[var(--critical-bg)] hover:text-[var(--critical)]">
                        Supprimer
                      </button>
                    </>
                  )}
                </div>


                {r.status === "emise" && (() => {
                  const fiche = first(r.partners)?.fiche ?? null;
                  const ml = mails.filter((m) => m.request_id === r.id);
                  const lastOk = ml.find((m) => m.status === "envoye");
                  const lastErr = ml[0]?.status === "erreur" ? ml[0] : null;
                  const auto = cerfaAutoSendOf(fiche);
                  const dest = cerfaDefaultRecipient(fiche);
                  const when = (iso: string) => new Date(iso).toLocaleString("fr-FR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
                  return (
                    <div className="mt-2.5 text-[12px]">
                      {lastOk ? (
                        <span className="inline-block rounded-[40px] bg-[rgba(42,120,214,.14)] px-2.5 py-1 font-semibold text-[#2a78d6]">✉ Envoyé le {when(lastOk.sent_at)} à {lastOk.to_email}{lastOk.mode === "auto" ? " (envoi automatique)" : ""}</span>
                      ) : auto.enabled && !generated[r.id] ? (
                        <span className={dest ? "text-[var(--slate)]" : "font-semibold text-[var(--critical)]"}>
                          ✉ Envoi automatique dès l&apos;émission{dest ? <> à {dest.email}</> : " — mais aucune adresse e-mail n'est renseignée sur la fiche du partenaire"} (nouvel essai chaque matin en cas d&apos;échec).
                        </span>
                      ) : (
                        <span className="text-[var(--slate)]">✉ Pas encore envoyé par mail{generated[r.id] ? "." : " (envoi à la main, ou envoi automatique désactivé sur la fiche du partenaire)."}</span>
                      )}
                      {lastErr && <div className="mt-1 font-semibold text-[var(--critical)]">Dernier essai en échec ({when(lastErr.sent_at)}) : {lastErr.error}</div>}
                      {ml.length > 0 && (
                        <details className="mt-1.5">
                          <summary className="cursor-pointer text-[var(--slate)]">Historique des envois ({ml.length})</summary>
                          <ul className="mt-1 ml-4 list-disc text-[var(--slate)]">
                            {ml.map((m) => (
                              <li key={m.id}>{when(m.sent_at)} · {m.mode === "auto" ? "automatique" : "manuel"} · {m.to_email} · {m.status === "envoye" ? "envoyé" : "échec : " + m.error}</li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  );
                })()}
                {refusing?.id === r.id && (
                  <div className="mt-3 border-t border-dashed border-[var(--border)] pt-3">
                    <label className="mb-1 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Motif du refus (obligatoire, visible par le partenaire)</label>
                    <textarea
                      rows={2}
                      value={refusing.comment}
                      onChange={(e) => setRefusing({ id: r.id, comment: e.target.value })}
                      className="w-full rounded-[13px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-2.5 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
                    />
                    <div className="mt-2 flex gap-2">
                      <button type="button" disabled={busy || !refusing.comment.trim()} onClick={() => review(r.id, "refusee", refusing.comment)} className="rounded-[40px] bg-[var(--critical)] px-4 py-2 font-display text-[12.5px] font-bold text-white disabled:opacity-50">Confirmer le refus</button>
                      <button type="button" onClick={() => setRefusing(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--slate)]">Annuler</button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!compact && (
        <>
          <div className="mt-9 mb-3.5 flex items-center gap-3.5">
            <h2 className="font-display text-[20px] font-black whitespace-nowrap text-[var(--navy)]">Derniers Cerfa émis</h2>
            <span className="h-px flex-1 bg-[var(--border)]" />
          </div>
          {lastIssued.length === 0 ? (
            <p className="text-[12.5px] text-[var(--slate)]">Aucun Cerfa émis pour l&apos;instant.</p>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--card)]">
              {lastIssued.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--border)] px-4 py-3 last:border-b-0">
                  <span className="min-w-[160px] flex-1 text-[13px] font-bold text-[var(--navy)]">{first(r.partners)?.name ?? "Partenaire"}</span>
                  <span className="text-[12px] text-[var(--slate)]">{first(r.cities)?.name ?? ""}</span>
                  <span className="text-[12px] text-[var(--slate)]">émis le {r.issued_at ? fmtDay(r.issued_at) : "—"}</span>
                  <span className="text-[13px] font-bold text-[var(--navy)]">{fmtEuro(r.total_value)}</span>
                  {r.cerfa_path && (
                    <button type="button" onClick={() => openCerfa(supabase, r.cerfa_path!).catch(fail)} className="rounded-[40px] border-[1.5px] border-[var(--good)] px-3.5 py-1.5 text-[12px] font-bold text-[var(--good)] hover:bg-[var(--good-bg)]">Télécharger</button>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
