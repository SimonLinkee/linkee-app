"use client";

// Générateur de Cerfa (migration 126) — Comptabilité et Superadmin : on saisit l'essentiel, l'appli cherche l'entreprise,
// écrit le montant en lettres, numérote le reçu et le range dans le tableau du bas.
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useCity } from "@/components/admin/CityContext";
import { isSuper } from "@/lib/roles";
import { searchCompanies, type Company } from "@/lib/companySearch";
import { buildCerfaPdf, defaultDescription, kilos, money, type ReceiptData } from "@/lib/cerfaPdf";
import { amountInWords } from "@/lib/frenchWords";

const TEMPLATE_URL = "/modeles/cerfa-16216.pdf";
const SIGNATURE_PATH = "modele/signature.png"; // coffre privé « cerfa » : lisible par la Comptabilité et le Superadmin seulement
const filePath = (number: string) => `generateur/${number}.pdf`;

type Receipt = {
  id: string; number: string; issued_on: string; donor_name: string; legal_form: string; siren: string; addr_number: string; addr_street: string;
  postal_code: string; city: string; amount: number; kg: number | null; description: string; date_from: string; date_to: string | null;
  status: "emis" | "annule"; cancel_reason: string | null;
};
type Form = Company & { amount: string; kg: string; dateFrom: string; dateTo: string };

const EMPTY: Form = { name: "", legalForm: "", siren: "", addrNumber: "", addrStreet: "", postalCode: "", city: "", amount: "", kg: "", dateFrom: "", dateTo: "" };
const parseNumber = (s: string) => {
  let t = s.replace(/[\s€]/g, "");
  if (/^\d{1,3}(\.\d{3})+(,\d*)?$/.test(t)) t = t.replace(/\./g, ""); // « 1.250 » : mille deux cent cinquante, pas un virgule vingt-cinq
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
};
const day = (iso: string) => iso.split("-").reverse().join("/");
const period = (r: Receipt) => (r.date_to && r.date_to !== r.date_from ? `${day(r.date_from)} → ${day(r.date_to)}` : day(r.date_from));
const today = () => new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" }).format(new Date());

const toData = (r: Receipt): ReceiptData => ({
  number: r.number, donorName: r.donor_name, legalForm: r.legal_form, siren: r.siren, addrNumber: r.addr_number, addrStreet: r.addr_street,
  postalCode: r.postal_code, city: r.city, amount: Number(r.amount), kg: r.kg == null ? null : Number(r.kg), description: r.description,
  dateFrom: r.date_from, dateTo: r.date_to, signedOn: r.issued_on,
});

function download(bytes: Uint8Array | Blob, number: string, name: string) {
  const blob = bytes instanceof Blob ? bytes : new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Cerfa_N${number}_Linkee_${name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "")}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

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
  const [signature, setSignature] = useState<{ bytes: ArrayBuffer; url: string } | null | undefined>(undefined);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [needsMigration, setNeedsMigration] = useState(false);
  const [version, setVersion] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void supabase.from("cerfa_receipts").select("*").order("number", { ascending: false }).limit(1000).then(({ data, error }) => {
      if (!live) return;
      if (error?.code === "PGRST205" || error?.code === "42P01") setNeedsMigration(true);
      else if (error) setMsg({ ok: false, text: "Liste non chargée : " + error.message });
      setReceipts((data ?? []) as Receipt[]);
    });
    return () => {
      live = false;
    };
  }, [supabase, allowed, version]);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void supabase.storage.from("cerfa").download(SIGNATURE_PATH).then(async ({ data }) => {
      const loaded = data ? { bytes: await data.arrayBuffer(), url: URL.createObjectURL(data) } : null;
      if (live) setSignature(loaded);
    });
    return () => {
      live = false;
    };
  }, [supabase, allowed, version]);

  const amount = parseNumber(form.amount);
  const kg = parseNumber(form.kg);
  const description = typed ?? (amount ? defaultDescription(amount, kg) : "");
  const set = (key: keyof Form) => (e: ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const siren = form.siren.replace(/\s/g, "");
  const missing = [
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

  async function search() {
    if (query.trim().length < 3) return;
    setSearching(true);
    setMsg(null);
    try {
      const found = await searchCompanies(query);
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

  async function saveSignature(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const png = await prepareSignature(file);
      const { error } = await supabase.storage.from("cerfa").upload(SIGNATURE_PATH, png, { upsert: true, contentType: "image/png", cacheControl: "0" });
      if (error) throw new Error(error.message);
      setSignature({ bytes: await png.arrayBuffer(), url: URL.createObjectURL(png) });
      setMsg({ ok: true, text: "Signature enregistrée." });
    } catch (e) {
      setMsg({ ok: false, text: "Signature non enregistrée : " + (e as Error).message });
    }
    setBusy(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function pdfFor(data: ReceiptData, stamp?: string) {
    if (!signature) throw new Error("La signature n'est pas enregistrée.");
    const res = await fetch(TEMPLATE_URL);
    if (!res.ok) throw new Error("Le formulaire vierge ne se charge pas.");
    return buildCerfaPdf(await res.arrayBuffer(), signature.bytes, data, { stamp });
  }
  const formData = (number: string): ReceiptData => ({
    number, donorName: form.name.trim(), legalForm: form.legalForm.trim(), siren, addrNumber: form.addrNumber.trim(), addrStreet: form.addrStreet.trim(),
    postalCode: form.postalCode.trim(), city: form.city.trim(), amount: amount!, kg, description, dateFrom: form.dateFrom, dateTo: form.dateTo || null, signedOn: today(),
  });

  async function preview() {
    setBusy(true);
    setMsg(null);
    try {
      download(await pdfFor(formData("APERÇU"), "APERÇU - NON VALABLE"), "apercu", form.name);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
  }

  async function generate() {
    const twin = (receipts ?? []).find((r) => r.status === "emis" && r.siren === siren && r.date_from === form.dateFrom && (r.date_to ?? "") === form.dateTo);
    const warning = twin ? `ATTENTION : le reçu n° ${twin.number} (${money(Number(twin.amount))} €) existe déjà pour cette entreprise sur la même période.\n\n` : "";
    if (!window.confirm(`${warning}Générer le reçu de ${money(amount!)} € pour ${form.name.trim()} ?\n\nSon numéro est définitif : en cas d'erreur, le reçu s'annule mais ne se supprime pas.`)) return;
    setBusy(true);
    setMsg(null);
    try {
      await pdfFor(formData("000000000")); // on vérifie que le PDF se fabrique avant de prendre un numéro
      const { data, error } = await supabase.rpc("create_cerfa_receipt", { p: { ...formData(""), amount, kg } });
      if (error) throw new Error(error.message);
      const receipt = data as Receipt;
      const bytes = await pdfFor(toData(receipt));
      const up = await supabase.storage.from("cerfa").upload(filePath(receipt.number), new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), { contentType: "application/pdf" });
      download(bytes, receipt.number, receipt.donor_name);
      setMsg(up.error ? { ok: false, text: `Reçu n° ${receipt.number} créé et téléchargé, mais non archivé (${up.error.message}) : clique sur « Télécharger » dans le tableau pour réessayer.` } : { ok: true, text: `Reçu n° ${receipt.number} généré : il est téléchargé et ajouté au tableau.` });
      setForm(EMPTY);
      setTyped(null);
      setQuery("");
    } catch (e) {
      setMsg({ ok: false, text: "Reçu non généré : " + (e as Error).message });
    }
    setVersion((v) => v + 1);
    setBusy(false);
  }

  async function get(r: Receipt) {
    setMsg(null);
    try {
      if (r.status === "annule") return download(await pdfFor(toData(r), "ANNULÉ"), r.number, r.donor_name);
      const stored = await supabase.storage.from("cerfa").download(filePath(r.number));
      if (stored.data) return download(stored.data, r.number, r.donor_name);
      // fichier jamais archivé : on le refait à partir des informations enregistrées
      const bytes = await pdfFor(toData(r));
      await supabase.storage.from("cerfa").upload(filePath(r.number), new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), { contentType: "application/pdf" });
      download(bytes, r.number, r.donor_name);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  }

  async function cancel(r: Receipt) {
    const reason = window.prompt(`Annuler le reçu n° ${r.number} (${r.donor_name}) ?\nLe numéro reste dans le tableau, marqué « Annulé ».\n\nMotif :`);
    if (reason == null) return;
    const { error } = await supabase.rpc("cancel_cerfa_receipt", { p_id: r.id, p_reason: reason });
    setMsg(error ? { ok: false, text: error.message } : { ok: true, text: `Reçu n° ${r.number} annulé.` });
    setVersion((v) => v + 1);
  }

  if (!ready) return <div className="py-10 text-center text-[13px] text-[var(--slate)]">Chargement…</div>;
  if (!allowed) return <p className="text-[13.5px] text-[var(--slate)]">Le générateur de Cerfa est réservé à la Comptabilité et au Superadmin.</p>;

  const q = filter.trim().toLowerCase();
  const shown = (receipts ?? []).filter((r) => !q || [r.number, r.donor_name, r.siren, r.city].some((v) => v.toLowerCase().includes(q)));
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

      {needsMigration && <div className="mb-3 rounded-2xl border-[1.5px] border-[var(--warn)] bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">Le générateur demande la migration 126 (Supabase → SQL Editor).</div>}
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

      <div className={`${card} mb-4`}>
        <h2 className="mb-2 font-display text-[17px] font-black text-[var(--navy)]">1. Entreprise donatrice</h2>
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

        <h2 className="mt-5 mb-2 font-display text-[17px] font-black text-[var(--navy)]">2. Don</h2>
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
          <button type="button" disabled={busy || missing.length > 0 || needsMigration} onClick={() => void generate()} className="rounded-[40px] bg-[var(--navy-deep)] px-6 py-3 font-display text-[14.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">{busy ? "Un instant…" : "Générer le CERFA"}</button>
        </div>
      </div>

      <div className={card}>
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
                {shown.map((r) => (
                  <tr key={r.id} className="border-t border-[var(--border)] align-top">
                    <td className="py-2 pr-3 font-bold">{r.number}</td>
                    <td className="pr-3 py-2">{day(r.issued_on)}</td>
                    <td className="pr-3 py-2"><span className="font-semibold">{r.donor_name}</span><span className="block text-[11px] text-[var(--slate)]">SIREN {r.siren} · {r.city}</span></td>
                    <td className="pr-3 py-2 whitespace-nowrap">{period(r)}</td>
                    <td className="pr-3 py-2 text-right whitespace-nowrap">{money(Number(r.amount))} €</td>
                    <td className="pr-3 py-2 text-right whitespace-nowrap">{r.kg == null ? "—" : `${kilos(Number(r.kg))} kg`}</td>
                    <td className="pr-3 py-2"><span title={r.cancel_reason ?? undefined} className="rounded-[40px] px-2 py-px text-[10.5px] font-bold" style={r.status === "emis" ? { background: "var(--good-bg)", color: "var(--good)" } : { background: "var(--critical-bg)", color: "var(--critical)" }}>{r.status === "emis" ? "Émis" : "Annulé"}</span></td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <button type="button" onClick={() => void get(r)} className="mr-3 font-bold text-[#2a78d6]">Télécharger</button>
                      {r.status === "emis" && <button type="button" onClick={() => void cancel(r)} className="font-semibold text-[var(--slate)]">Annuler</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
