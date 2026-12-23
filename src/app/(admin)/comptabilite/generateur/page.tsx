"use client";

// Générateur de Cerfa (migration 126) — Comptabilité et Superadmin : on saisit l'essentiel, l'appli cherche l'entreprise,
// écrit le montant en lettres, numérote le reçu et le range dans le tableau du bas.
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useCity } from "@/components/admin/CityContext";
import { isSuper } from "@/lib/roles";
import { parseAddress, searchCompanies, type Company } from "@/lib/companySearch";
import { defaultDescription, kilos, money, type ReceiptData } from "@/lib/cerfaPdf";
import { amountInWords } from "@/lib/frenchWords";
import { legalFormLabel, type SirenInfo } from "@/lib/siren";
import { archiveReceipt, loadReceipts, loadSignature, makeReceiptPdf, RECEIPT_STATE, receiptData, receiptFileName, receiptState, saveFile, SIGNATURE_PATH, partnerOf, type Receipt } from "@/lib/cerfaReceipts";
import { donDays, type DonDay } from "@/lib/cerfaCollectes";
import { STAT_SELECT, SUBCAT_SELECT, subMap, type StatRow, type SubCat } from "@/lib/stats";
import { normalizeSubs } from "@/lib/valeursAConfirmer";
import CerfaReceiptActions, { type Notice } from "@/components/admin/CerfaReceiptActions";
import { CERFA_GENERATION_ENABLED } from "@/lib/cerfa";

type Partner = { id: string; name: string; category: string | null; address: string | null; valuation_mode?: string | null; fiche: Record<string, unknown> | null; cities: { name: string } | { name: string }[] | null };
type Form = Company & { amount: string; kg: string; dateFrom: string; dateTo: string };

const EMPTY: Form = { name: "", legalForm: "", siren: "", addrNumber: "", addrStreet: "", postalCode: "", city: "", amount: "", kg: "", dateFrom: "", dateTo: "" };
const parseNumber = (s: string) => {
  let t = s.replace(/[\s€]/g, "");
  if (/^\d{1,3}(\.\d{3})+(,\d*)?$/.test(t)) t = t.replace(/\./g, ""); // « 1.250 » : mille deux cent cinquante, pas un virgule vingt-cinq
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
};
const day = (iso: string) => iso.split("-").reverse().join("/");
const norm = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const sirenOf = (p: Partner) => String(p.fiche?.siren ?? "").replace(/\s/g, "");
const infoOf = (p: Partner) => (p.fiche?.sirenInfo ?? null) as SirenInfo | null;
const cityOf = (p: Partner) => (Array.isArray(p.cities) ? p.cities[0] : p.cities)?.name ?? "";
const monthLabel = (ym: string) => new Date(ym + "-15T12:00:00").toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
const period = (r: Receipt) => (r.date_to && r.date_to !== r.date_from ? `${day(r.date_from)} → ${day(r.date_to)}` : day(r.date_from));
const today = () => new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" }).format(new Date());

/** Rend le fond blanc transparent et retire les marges, pour poser la signature sur le formulaire. */
async function prepareSignature(file: File): Promise<Blob> {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / image.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const p = pixels.data;
  let left = canvas.width, top = canvas.height, right = 0, bottom = 0;
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const i = (y * canvas.width + x) * 4;
      if (Math.min(p[i], p[i + 1], p[i + 2]) > 242) p[i + 3] = 0;
      if (p[i + 3] > 20) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  if (right <= left || bottom <= top) throw new Error("L'image est vide.");
  ctx.putImageData(pixels, 0, 0);
  const cut = document.createElement("canvas");
  cut.width = right - left + 1;
  cut.height = bottom - top + 1;
  cut.getContext("2d")!.drawImage(canvas, left, top, cut.width, cut.height, 0, 0, cut.width, cut.height);
  return new Promise((resolve, reject) => cut.toBlob((b) => (b ? resolve(b) : reject(new Error("Image illisible."))), "image/png"));
}

export default function CerfaGeneratorPage() {
  const supabase = useMemo(() => createClient(), []);
  const { ready, role } = useCity();
  const allowed = isSuper(role);

  const [form, setForm] = useState<Form>(EMPTY);
  const [typed, setTyped] = useState<string | null>(null); // description retouchée à la main
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Company[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [signature, setSignature] = useState<{ url: string } | null | undefined>(undefined);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Notice | null>(null);
  const [missingSql, setMissingSql] = useState<126 | 127 | null>(null);
  const [mode, setMode] = useState<"partenaire" | "libre">("partenaire");
  const [partners, setPartners] = useState<Partner[]>([]);
  const [partnerQuery, setPartnerQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [partner, setPartner] = useState<Partner | null>(null);
  const [days, setDays] = useState<DonDay[] | null>(null);
  const [checked, setChecked] = useState<string[]>([]); // jours cochés
  const [month, setMonth] = useState("");
  const [testTo, setTestTo] = useState("");
  const [version, setVersion] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const wantedPartner = useRef<string | null>(null); // réponses d'un partenaire quitté entre-temps : ignorées

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void loadReceipts(supabase).then(({ receipts: list, missing, error }) => {
      if (!live) return;
      setMissingSql(missing);
      if (error) setMsg({ ok: false, text: "Liste non chargée : " + error });
      setReceipts(list);
    });
    return () => {
      live = false;
    };
  }, [supabase, allowed, version]);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void loadSignature(supabase).then((blob) => {
      if (live) setSignature(blob ? { url: URL.createObjectURL(blob) } : null);
    });
    return () => {
      live = false;
    };
  }, [supabase, allowed, version]);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    async function load() {
      const columns = "id,name,category,address,fiche,cities(name)";
      const full = await supabase.from("partners").select(columns + ",valuation_mode").is("deleted_at", null).order("name").limit(3000);
      const res = full.error ? await supabase.from("partners").select(columns).is("deleted_at", null).order("name").limit(3000) : full;
      if (!live) return;
      const list = (res.data ?? []) as unknown as Partner[];
      setPartners(list);
      // arrivée depuis la fiche d'un partenaire : il est déjà choisi
      const wanted = new URLSearchParams(window.location.search).get("partenaire");
      const found = list.find((x) => x.id === wanted);
      if (found) void pickPartner(found);
    }
    void load();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, allowed]);

  const amount = parseNumber(form.amount);
  const kg = parseNumber(form.kg);
  const description = typed ?? (amount ? defaultDescription(amount, kg) : "");
  const set = (key: keyof Form) => (e: ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const siren = form.siren.replace(/\s/g, "");
  const chosen = (days ?? []).filter((d) => checked.includes(d.day));
  const chosenTotal = Math.round(chosen.reduce((t, d) => t + (d.value ?? 0), 0) * 100) / 100;
  const linked = mode === "partenaire" ? partner : null;
  const missing = [
    mode === "partenaire" && !partner && "le partenaire (ou choisis « Hors partenaire »)",
    !form.name.trim() && "le nom de l'entreprise",
    !form.legalForm.trim() && "la forme juridique",
    !/^\d{9}$/.test(siren) && "le SIREN (9 chiffres)",
    !form.addrStreet.trim() && "la rue",
    !form.postalCode.trim() && "le code postal",
    !form.city.trim() && "la commune",
    !amount && "le montant",
    !form.dateFrom && "la date du don",
    !!form.dateTo && form.dateTo < form.dateFrom && "une date de fin après la date de début",
    !signature && "la signature (ci-dessus)",
  ].filter(Boolean) as string[];

  async function search(text = query) {
    if (text.trim().length < 3) return;
    setSearching(true);
    setMsg(null);
    try {
      const found = await searchCompanies(text);
      setResults(found);
      if (found.length === 1) pick(found[0]);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      setResults(null);
    }
    setSearching(false);
  }
  function pick(c: Company) {
    setForm((f) => ({ ...f, ...c }));
    setResults(null);
  }

  function reset() {
    wantedPartner.current = null;
    setForm(EMPTY);
    setTyped(null);
    setQuery("");
    setResults(null);
    setPartner(null);
    setPartnerQuery("");
    setDays(null);
    setChecked([]);
    setMonth("");
  }
  function switchMode(next: "partenaire" | "libre") {
    reset();
    setMsg(null);
    setMode(next);
  }

  /** Partenaire choisi : on remplit l'entreprise (fiche puis annuaire) et on charge ses collectes. */
  async function pickPartner(p: Partner) {
    reset();
    wantedPartner.current = p.id;
    setMode("partenaire");
    setPartner(p);
    const info = infoOf(p);
    const siren9 = sirenOf(p);
    setForm({
      ...EMPTY,
      name: (info && !info.notFound && info.raisonSociale) || p.name,
      legalForm: legalFormLabel(info?.formeJuridiqueCode),
      siren: siren9,
      ...parseAddress({ adresse: info?.adresseSiege ?? p.address ?? "" }),
    });
    void loadDays(p);
    try {
      const found = await searchCompanies(/^\d{9}$/.test(siren9) ? siren9 : p.name);
      if (wantedPartner.current !== p.id) return;
      const exact = found.find((c) => c.siren === siren9);
      // on ne remplace que les champs que l'annuaire connaît
      if (exact) setForm((f) => ({ ...f, ...Object.fromEntries(Object.entries(exact).filter(([, v]) => v)) }));
      else setResults(found); // pas de SIREN sur la fiche : à toi de choisir la bonne entreprise
    } catch {
      /* annuaire indisponible : les informations de la fiche restent */
    }
  }

  async function loadDays(p: Partner) {
    const [cols, subs, docs, decls, covered] = await Promise.all([
      supabase.from("collectes").select(STAT_SELECT).eq("partner_id", p.id).eq("status", "collecte").in("kind", ["partner", "exceptionnel", "demande_client"]).order("scheduled_date", { ascending: false }).limit(1500),
      supabase.from("partner_subcategories").select(SUBCAT_SELECT).eq("partner_id", p.id),
      supabase.from("documents").select("id,doc_date,don_amount").eq("partner_id", p.id).not("don_amount", "is", null),
      supabase.from("partner_declarations").select("value,don_date,collectes(scheduled_date)").eq("partner_id", p.id).gt("value", 0),
      supabase.rpc("cerfa_covered_collectes", { p_partner: p.id }),
    ]);
    if (wantedPartner.current !== p.id) return;
    if (cols.error) {
      setMsg({ ok: false, text: "Collectes non chargées : " + cols.error.message });
      return setDays([]);
    }
    const documents = (docs.data ?? []) as { id: string; doc_date: string; don_amount: number | string }[];
    // un justificatif relié collecte par collecte est déjà compté dans la valeur de chacune
    const links = documents.length ? await supabase.from("document_collectes").select("document_id").in("document_id", documents.map((d) => d.id)) : null;
    if (wantedPartner.current !== p.id) return;
    const split = new Set((links?.data ?? []).map((l) => l.document_id as string));
    const declarations = (decls.data ?? []) as unknown as { value: number | string; don_date: string | null; collectes: { scheduled_date: string } | { scheduled_date: string }[] | null }[];
    setDays(donDays({
      collectes: (cols.data ?? []) as unknown as StatRow[],
      subs: subMap(normalizeSubs((subs.data ?? []) as unknown as SubCat[])),
      bakery: /boulang/i.test(p.category ?? ""),
      grid: p.valuation_mode !== "bl",
      documents: documents.filter((d) => !split.has(d.id)).map((d) => ({ day: d.doc_date, amount: Number(d.don_amount) })),
      declarations: declarations.map((d) => ({ day: (Array.isArray(d.collectes) ? d.collectes[0] : d.collectes)?.scheduled_date ?? d.don_date ?? "", value: Number(d.value) })),
      covered: new Set(((covered.data ?? []) as string[])),
    }));
  }

  /** Les collectes cochées donnent le montant, le poids et la période (tout reste modifiable). */
  function select(next: string[]) {
    setChecked(next);
    const list = (days ?? []).filter((d) => next.includes(d.day));
    const total = Math.round(list.reduce((t, d) => t + (d.value ?? 0), 0) * 100) / 100;
    const weight = Math.round(list.reduce((t, d) => t + d.kg, 0) * 100) / 100;
    const sorted = list.map((d) => d.day).sort();
    const fr = (n: number) => (n ? String(n).replace(".", ",") : "");
    setForm((f) => ({ ...f, amount: fr(total), kg: fr(weight), dateFrom: sorted[0] ?? "", dateTo: sorted.length > 1 ? sorted[sorted.length - 1] : "" }));
    setTyped(null);
  }

  async function saveSignature(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const png = await prepareSignature(file);
      const { error } = await supabase.storage.from("cerfa").upload(SIGNATURE_PATH, png, { upsert: true, contentType: "image/png", cacheControl: "0" });
      if (error) throw new Error(error.message);
      setSignature({ url: URL.createObjectURL(png) });
      setMsg({ ok: true, text: "Signature enregistrée." });
    } catch (e) {
      setMsg({ ok: false, text: "Signature non enregistrée : " + (e as Error).message });
    }
    setBusy(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  const formData = (number: string): ReceiptData => ({
    number, donorName: form.name.trim(), legalForm: form.legalForm.trim(), siren, addrNumber: form.addrNumber.trim(), addrStreet: form.addrStreet.trim(),
    postalCode: form.postalCode.trim(), city: form.city.trim(), amount: amount!, kg, description, dateFrom: form.dateFrom, dateTo: form.dateTo || null, signedOn: today(),
  });

  async function preview() {
    setBusy(true);
    setMsg(null);
    try {
      saveFile(await makeReceiptPdf(supabase, formData("APERÇU"), "APERÇU - NON VALABLE"), receiptFileName("apercu", form.name));
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  async function generate() {
    const twin = (receipts ?? []).find((r) => r.status === "emis" && r.siren === siren && r.date_from === form.dateFrom && (r.date_to ?? "") === form.dateTo);
    const warnings = [
      twin && `ATTENTION : le reçu n° ${twin.number} (${money(Number(twin.amount))} €) existe déjà pour cette entreprise sur la même période.`,
      linked && chosen.length === 0 && "ATTENTION : aucune collecte cochée. Rien ne sera marqué comme compté : ces dons pourraient recevoir un second Cerfa.",
      mode === "libre" && "Sans partenaire (déconseillé) : le reçu n'apparaîtra sur aucune fiche et ses collectes pourraient être comptées une seconde fois.",
    ].filter(Boolean);
    if (!window.confirm(`${warnings.join("\n\n")}${warnings.length ? "\n\n" : ""}Générer le reçu de ${money(amount!)} € pour ${form.name.trim()} ?\n\nSon numéro est définitif : en cas d'erreur, le reçu s'annule mais ne se supprime pas.`)) return;
    setBusy(true);
    setMsg(null);
    try {
      await makeReceiptPdf(supabase, formData("000000000")); // on vérifie que le PDF se fabrique avant de prendre un numéro
      // la valeur de chaque jour est notée sur sa première collecte
      const values = Object.fromEntries(chosen.flatMap((d) => d.ids.map((id, i) => [id, i === 0 ? (d.value ?? 0) : 0])));
      const { data, error } = await supabase.rpc("create_cerfa_receipt", { p: { ...formData(""), amount, kg, partnerId: linked?.id ?? null, collecteIds: linked ? chosen.flatMap((d) => d.ids) : [], values } });
      if (error) throw new Error(error.message);
      const receipt = data as Receipt;
      const file = await makeReceiptPdf(supabase, receiptData(receipt));
      const up = await archiveReceipt(supabase, receipt.number, file);
      saveFile(file, receiptFileName(receipt.number, receipt.donor_name));
      const next = linked ? ` Il est sur la fiche de ${linked.name}, à valider dans le tableau ci-dessous.` : "";
      setMsg(up.error
        ? { ok: false, text: `Reçu n° ${receipt.number} créé et téléchargé, mais non archivé (${up.error.message}) : il sera refait au prochain « Télécharger ».` }
        : { ok: true, text: `Reçu n° ${receipt.number} généré et téléchargé.${next}` });
      reset();
    } catch (e) {
      setMsg({ ok: false, text: "Reçu non généré : " + (e as Error).message });
    }
    setVersion((v) => v + 1);
    setBusy(false);
  }

  async function testMail() {
    setBusy(true);
    setMsg(null);
    const res = await fetch("/api/cerfa/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: testTo.trim() }) }).catch(() => null);
    const j = res ? ((await res.json().catch(() => ({}))) as { error?: string; from?: string; dedicated?: boolean; problem?: string }) : {};
    setBusy(false);
    if (!res?.ok) return setMsg({ ok: false, text: "Mail de test non envoyé : " + (j.error ?? "réseau indisponible") });
    setMsg(j.dedicated
      ? { ok: true, text: `Mail de test envoyé à ${testTo.trim()} depuis ${j.from}.` }
      : { ok: false, text: `Mail de test envoyé depuis ${j.from} : la boîte dédiée aux Cerfa n'est pas encore réglée. ${j.problem ?? ""}` });
  }

  function done(notice: Notice) {
    setMsg(notice);
    setVersion((v) => v + 1);
    // les collectes d'un reçu annulé redeviennent disponibles
    if (partner) {
      setChecked([]);
      void loadDays(partner);
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  if (!CERFA_GENERATION_ENABLED) return <p className="text-[13.5px] text-[var(--slate)]">La génération de Cerfa dans l&apos;appli est en pause : la comptabilité dépose ses Cerfa dans <Link href="/comptabilite" className="font-bold underline">le suivi des Cerfa</Link>.</p>;
  if (!ready) return <div className="py-10 text-center text-[13px] text-[var(--slate)]">Chargement…</div>;
  if (!allowed) return <p className="text-[13.5px] text-[var(--slate)]">Le générateur de Cerfa est réservé à la Comptabilité et au Superadmin.</p>;

  const q = filter.trim().toLowerCase();
  const shown = (receipts ?? []).filter((r) => !q || [r.number, r.donor_name, r.siren, r.city, partnerOf(r)?.name ?? ""].some((v) => norm(v).includes(norm(q))));
  const words = norm(partnerQuery).split(/\s+/).filter(Boolean);
  const matches = words.length
    ? partners
        .filter((p) => words.every((w) => norm(`${p.name} ${infoOf(p)?.raisonSociale ?? ""} ${sirenOf(p)} ${cityOf(p)}`).includes(w)))
        .sort((a, b) => Number(norm(b.name).startsWith(words[0])) - Number(norm(a.name).startsWith(words[0])))
        .slice(0, 8)
    : [];
  const months = Array.from(new Set((days ?? []).map((d) => d.day.slice(0, 7))));
  const visibleDays = (days ?? []).filter((d) => !month || d.day.startsWith(month));
  const checkable = visibleDays.filter((d) => !d.covered).map((d) => d.day);
  const card = "rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]";
  const field = "w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
  const label = "mb-1 block text-[11.5px] font-semibold text-[var(--slate)]";
  const outline = "rounded-[40px] border-[1.5px] border-[var(--navy)] px-4 py-2 font-display text-[13px] font-bold text-[var(--navy)] disabled:opacity-50";
  const text = (key: keyof Form, title: string, className: string, placeholder = "") => (
    <div className={className}>
      <label className={label} htmlFor={`cerfa-${key}`}>{title}</label>
      <input id={`cerfa-${key}`} className={field} value={form[key]} onChange={set(key)} placeholder={placeholder} />
    </div>
  );

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-[32px] leading-none font-black">Générateur de Cerfa</h1>
          <p className="mt-1 text-[13.5px] text-[var(--slate)]">Dons en nature des entreprises (formulaire 16216*02). Le numéro est attribué automatiquement.</p>
        </div>
        <Link href="/comptabilite" className={outline}>← Suivi des Cerfa</Link>
      </div>

      {missingSql && <div className="mb-3 rounded-2xl border-[1.5px] border-[var(--warn)] bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">{missingSql === 126 ? "Le générateur demande les migrations 126 puis 127 (Supabase → SQL Editor)." : "Pour rattacher un reçu à un partenaire, exécute la migration 127 (Supabase → SQL Editor)."}</div>}
      {msg && (
        <div role="status" className={`mb-3 rounded-2xl px-4 py-3 text-[13px] font-semibold ${msg.ok ? "bg-[var(--good-bg)] text-[var(--good)]" : "bg-[var(--critical-bg)] text-[var(--critical)]"}`}>{msg.text}</div>
      )}

      <div className={`${card} mb-4 flex flex-wrap items-center gap-3 ${signature === null ? "border-[var(--warn)]" : ""}`}>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-bold text-[var(--navy)]">Signature et cachet</div>
          <div className="text-[12px] text-[var(--slate)]">{signature === undefined ? "Chargement…" : signature ? "Posée automatiquement sur chaque reçu." : "À déposer une seule fois (image du cachet signé). Elle reste dans un espace privé."}</div>
        </div>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {signature && <img src={signature.url} alt="Signature enregistrée" className="h-14 rounded-lg bg-white p-1" />}
        <input ref={fileInput} type="file" accept="image/png,image/jpeg" className="hidden" onChange={(e) => void saveSignature(e.target.files?.[0])} />
        <button type="button" disabled={busy} onClick={() => fileInput.current?.click()} className={outline}>{signature ? "Remplacer" : "Déposer l'image"}</button>
      </div>

      <form
        className={`${card} mb-4 flex flex-wrap items-center gap-3`}
        onSubmit={(e) => {
          e.preventDefault();
          void testMail();
        }}
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-bold text-[var(--navy)]">Adresse d&apos;envoi des Cerfa</div>
          <div className="text-[12px] text-[var(--slate)]">Reçois un mail de test pour vérifier de quelle adresse ils partent. Aucun numéro n&apos;est utilisé.</div>
        </div>
        <input type="email" aria-label="Adresse qui reçoit le test" className={`${field} !w-[240px]`} value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="ton adresse e-mail" />
        <button type="submit" disabled={busy || !testTo.includes("@")} className={outline}>Envoyer un test</button>
      </form>

      <div className={`${card} mb-4`}>
        <div role="radiogroup" aria-label="Type de reçu" className="mb-4 flex flex-wrap gap-2">
          {([["partenaire", "Pour un partenaire (conseillé)"], ["libre", "Hors partenaire, ponctuel"]] as const).map(([k, title]) => (
            <button key={k} type="button" role="radio" aria-checked={mode === k} onClick={() => mode !== k && switchMode(k)} className={`rounded-[40px] border-[1.5px] px-4 py-2 font-display text-[13px] font-bold ${mode === k ? "border-[var(--navy-deep)] bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "border-[var(--border)] text-[var(--slate)]"}`}>{title}</button>
          ))}
        </div>
        {mode === "libre" && <p className="mb-3 rounded-xl bg-[var(--warn-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--warn)]">Déconseillé : le reçu n&apos;apparaîtra sur aucune fiche partenaire, et ses collectes ne seront pas marquées comme comptées.</p>}

        {mode === "partenaire" && (
          <div className="mb-5">
            <h2 className="mb-2 font-display text-[17px] font-black text-[var(--navy)]">Partenaire et collectes</h2>
            {partner ? (
              <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-[var(--input-bg)] px-3.5 py-2.5">
                <span className="text-[14px] font-bold text-[var(--navy)]">{partner.name}</span>
                <span className="text-[12px] text-[var(--slate)]">{cityOf(partner)}</span>
                <button type="button" onClick={reset} className="ml-auto text-[12.5px] font-bold text-[#2a78d6]">Changer</button>
              </div>
            ) : (
              <div className="mb-3">
                <input
                  role="combobox"
                  aria-expanded={matches.length > 0}
                  aria-controls="cerfa-partners"
                  aria-label="Rechercher un partenaire"
                  autoComplete="off"
                  className={field}
                  value={partnerQuery}
                  onChange={(e) => { setPartnerQuery(e.target.value); setCursor(0); }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(c + 1, matches.length - 1)); }
                    if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); }
                    if (e.key === "Enter" && matches[cursor]) { e.preventDefault(); void pickPartner(matches[cursor]); }
                  }}
                  placeholder="Tape le nom du partenaire, sa ville ou son SIREN…"
                />
                <div id="cerfa-partners" role="listbox" className="mt-1.5 flex flex-col gap-1">
                  {matches.map((p, i) => (
                    <button key={p.id} type="button" role="option" aria-selected={i === cursor} onClick={() => void pickPartner(p)} className={`flex flex-wrap items-baseline gap-x-2 rounded-xl border px-3 py-2 text-left hover:border-[#2a78d6] ${i === cursor ? "border-[#2a78d6]" : "border-[var(--border)]"}`}>
                      <span className="text-[13px] font-bold text-[var(--navy)]">{p.name}</span>
                      <span className="text-[11.5px] text-[var(--slate)]">{[p.category, cityOf(p), sirenOf(p) && `SIREN ${sirenOf(p)}`].filter(Boolean).join(" · ")}</span>
                    </button>
                  ))}
                  {words.length > 0 && matches.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucun partenaire à ce nom.</p>}
                </div>
              </div>
            )}

            {partner && days === null && <p className="text-[12.5px] text-[var(--slate)]">Chargement des collectes…</p>}
            {partner && days?.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucune collecte réalisée pour ce partenaire : saisis le montant et la date à la main.</p>}
            {partner && !!days?.length && (
              <>
                <div className="mb-2 flex flex-wrap items-center gap-2.5">
                  <select aria-label="Mois" className={`${field} !w-auto`} value={month} onChange={(e) => setMonth(e.target.value)}>
                    <option value="">Toutes les périodes</option>
                    {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
                  </select>
                  <button type="button" disabled={!checkable.length} onClick={() => select(Array.from(new Set([...checked, ...checkable])))} className="text-[12.5px] font-bold text-[#2a78d6] disabled:opacity-40">Tout cocher</button>
                  <button type="button" disabled={!checked.length} onClick={() => select([])} className="text-[12.5px] font-bold text-[var(--slate)] disabled:opacity-40">Tout décocher</button>
                  <span className="ml-auto text-[12.5px] font-bold text-[var(--navy)]">{chosen.length} cochée{chosen.length > 1 ? "s" : ""} · {money(chosenTotal)} €</span>
                </div>
                <div className="max-h-[320px] overflow-auto rounded-xl border border-[var(--border)]">
                  {visibleDays.map((d) => (
                    <label key={d.day} className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border)] px-3 py-2 text-[12.5px] last:border-b-0 ${d.covered ? "opacity-50" : "cursor-pointer"}`}>
                      <input type="checkbox" disabled={d.covered} checked={checked.includes(d.day)} onChange={(e) => select(e.target.checked ? [...checked, d.day] : checked.filter((x) => x !== d.day))} className="h-[16px] w-[16px]" />
                      <span className="min-w-[150px] flex-1 font-semibold text-[var(--navy)]">Collecte du {day(d.day)}{d.ids.length > 1 ? ` (${d.ids.length} passages)` : ""}</span>
                      <span className="text-[var(--slate)]">{d.kg ? `${kilos(d.kg)} kg` : "poids non saisi"}</span>
                      {d.covered ? (
                        <span className="font-semibold text-[var(--slate)]">déjà dans un Cerfa</span>
                      ) : d.value ? (
                        <span className="min-w-[150px] text-right"><strong className="text-[var(--navy)]">{money(d.value)} €</strong> <span className="text-[11px] text-[var(--slate)]">{d.source}</span></span>
                      ) : (
                        <span className="min-w-[150px] text-right font-semibold text-[var(--warn)]">sans valeur</span>
                      )}
                    </label>
                  ))}
                </div>
                {chosen.some((d) => !d.value) && <p className="mt-1.5 text-[12px] font-semibold text-[var(--warn)]">Des collectes cochées n&apos;ont pas de valeur : vérifie le montant du reçu.</p>}
                {chosen.length > 0 && !!amount && amount !== chosenTotal && <p className="mt-1.5 text-[12px] font-semibold text-[var(--warn)]">Le montant du reçu diffère du total des collectes cochées ({money(chosenTotal)} €).</p>}
              </>
            )}
          </div>
        )}

        <h2 className="mb-2 font-display text-[17px] font-black text-[var(--navy)]">Entreprise donatrice</h2>
        <form
          className="mb-3 flex flex-wrap items-end gap-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <div className="min-w-[260px] flex-1">
            <label className={label} htmlFor="cerfa-search">Rechercher par SIRET, SIREN ou nom</label>
            <input id="cerfa-search" className={field} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Ex : 123 456 789 00012" />
          </div>
          <button type="submit" disabled={searching || query.trim().length < 3} className="rounded-[40px] bg-[#2a78d6] px-5 py-2.5 font-display text-[13px] font-bold text-white disabled:opacity-50">{searching ? "Recherche…" : "Rechercher"}</button>
        </form>
        {results && (
          <div className="mb-3 flex flex-col gap-1.5">
            {results.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucune entreprise trouvée : remplis les champs à la main.</p>}
            {results.map((c) => (
              <button key={c.siren} type="button" onClick={() => pick(c)} className="rounded-xl border border-[var(--border)] px-3 py-2 text-left hover:border-[#2a78d6]">
                <span className="block text-[13px] font-bold text-[var(--navy)]">{c.name}</span>
                <span className="block text-[11.5px] text-[var(--slate)]">SIREN {c.siren} · {[c.addrNumber, c.addrStreet, c.postalCode, c.city].filter(Boolean).join(" ")}</span>
              </button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
          {text("name", "Dénomination", "sm:col-span-6")}
          {text("legalForm", "Forme juridique", "sm:col-span-3", "SAS, SARL…")}
          {text("siren", "SIREN", "sm:col-span-3")}
          {text("addrNumber", "N°", "sm:col-span-2")}
          {text("addrStreet", "Rue", "sm:col-span-5")}
          {text("postalCode", "Code postal", "sm:col-span-2")}
          {text("city", "Commune", "sm:col-span-3")}
        </div>

        <h2 className="mt-5 mb-2 font-display text-[17px] font-black text-[var(--navy)]">Don</h2>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
          {text("amount", "Valeur du don (€)", "sm:col-span-3", "1 250,00")}
          {text("kg", "Poids (kg, facultatif)", "sm:col-span-3")}
          <div className="sm:col-span-3">
            <label className={label} htmlFor="cerfa-from">Du (ou le)</label>
            <input id="cerfa-from" type="date" className={field} value={form.dateFrom} onChange={set("dateFrom")} />
          </div>
          <div className="sm:col-span-3">
            <label className={label} htmlFor="cerfa-to">Au (vide si un seul jour)</label>
            <input id="cerfa-to" type="date" className={field} value={form.dateTo} onChange={set("dateTo")} />
          </div>
          {amount && <p className="text-[12.5px] font-semibold text-[var(--navy)] sm:col-span-12">En toutes lettres : {amountInWords(amount)}</p>}
          <div className="sm:col-span-12">
            <label className={label} htmlFor="cerfa-description">Description des biens reçus</label>
            <textarea id="cerfa-description" rows={3} maxLength={500} className={field} value={description} onChange={(e) => setTyped(e.target.value)} />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2.5">
          {missing.length > 0 && <span className="mr-auto text-[12px] text-[var(--slate)]">Il manque : {missing.join(", ")}.</span>}
          <button type="button" disabled={busy || missing.length > 0} onClick={() => void preview()} className={outline}>Aperçu</button>
          <button type="button" disabled={busy || missing.length > 0 || missingSql === 126 || (missingSql === 127 && mode === "partenaire")} onClick={() => void generate()} className="rounded-[40px] bg-[var(--navy-deep)] px-6 py-3 font-display text-[14.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">{busy ? "Un instant…" : "Générer le CERFA"}</button>
        </div>
      </div>

      <div id="recus" className={card}>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <h2 className="font-display text-[17px] font-black text-[var(--navy)]">Reçus générés</h2>
          <input type="search" aria-label="Rechercher un reçu" className={`${field} !w-[260px]`} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Numéro, entreprise, SIREN…" />
          <span className="ml-auto text-[12px] text-[var(--slate)]">{shown.length} reçu{shown.length > 1 ? "s" : ""}</span>
        </div>
        {receipts === null && <p className="text-[13px] text-[var(--slate)]">Chargement…</p>}
        {receipts !== null && shown.length === 0 && <p className="text-[13px] text-[var(--slate)]">Aucun reçu pour l&apos;instant.</p>}
        {shown.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-[12.5px]">
              <thead className="text-[11px] text-[var(--slate)] uppercase">
                <tr><th className="py-1 pr-3">Numéro</th><th className="pr-3">Émis le</th><th className="pr-3">Entreprise</th><th className="pr-3">Période</th><th className="pr-3 text-right">Valeur</th><th className="pr-3 text-right">Poids</th><th className="pr-3">Statut</th><th></th></tr>
              </thead>
              <tbody className="text-[var(--navy)]">
                {shown.map((r) => {
                  const st = RECEIPT_STATE[receiptState(r)];
                  return (
                    <tr key={r.id} className="border-t border-[var(--border)] align-top">
                      <td className="py-2 pr-3 font-bold">{r.number}</td>
                      <td className="py-2 pr-3">{day(r.issued_on)}</td>
                      <td className="py-2 pr-3"><span className="font-semibold">{r.donor_name}</span><span className="block text-[11px] text-[var(--slate)]">{partnerOf(r) ? `Partenaire : ${partnerOf(r)!.name}` : `SIREN ${r.siren} · ${r.city}`}</span></td>
                      <td className="py-2 pr-3 whitespace-nowrap">{period(r)}</td>
                      <td className="py-2 pr-3 text-right whitespace-nowrap">{money(Number(r.amount))} €</td>
                      <td className="py-2 pr-3 text-right whitespace-nowrap">{r.kg == null ? "—" : `${kilos(Number(r.kg))} kg`}</td>
                      <td className="py-2 pr-3"><span title={r.cancel_reason ?? (r.sentTo ? `Envoyé à ${r.sentTo}` : undefined)} className="rounded-[40px] px-2 py-px text-[10.5px] font-bold whitespace-nowrap" style={{ background: st.bg, color: st.fg }}>{st.label}</span></td>
                      <td className="py-2 text-right whitespace-nowrap"><CerfaReceiptActions receipt={r} onDone={done} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
