"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import PhotoStrip from "@/components/PhotoStrip";
import LinkeeLogo from "@/components/LinkeeLogo";
import RemonteesLink from "@/components/RemonteesLink";

/* Espace SuperCoordo (bénévole) : une distribution du jour ou de la veille, et rien d'autre.
 * Aucune lecture directe des tables : tout passe par les fonctions sc_* (migration 128). */

type Dist = { beneficiaryId: string; date: string; place: string; address: string | null; status: string };
type Home = { cityId: string; city: string; today: string; distributions: Dist[] };
type Item = { denree: string | null; name: string | null; kg: number };
type Collecte = { id: string; date: string; partner: string; status: string; items: Item[] };
type LinkRow = { id: string; status: string; partner: string | null; linker: string | null; kgEstime: number; kg: number | null; denree: string | null; items: Item[]; received: boolean };
type Named = { id: string; name: string };
type Line = { uid: string; id?: string; supplier: string; category: string; product: string; kg: string; src: string | null };
type Inter = { associationId: string; comment: string; photoPaths: string[] };
type Form = { registered: string; baskets: string; volunteers: string; coordinators: string; comment: string; photoPaths: string[]; eventPhotos: string[]; interventions: Inter[] };
type Row = { uid: string; denree: string; name: string; kg: string };
type Data = { collectes: Collecte[]; links: LinkRow[]; partners: Named[]; associations: Named[]; status: string };
type Payload = {
  dist: { registered: number | null; baskets: number | null; volunteers: number | null; coordinators: number | null; comment: string | null; photoPaths: string[]; eventPhotos: string[]; status: string };
  lines: { id: string; supplier: string | null; category: string | null; product: string | null; kg: number | null; src: string | null }[];
  interventions: { associationId: string; comment: string | null; photoPaths: string[] }[];
  collectes: Collecte[];
  links: LinkRow[];
  partners: Named[];
  associations: Named[];
};

const DENREES = ["Fruits et légumes", "Boulangerie", "Secs", "Produits frais", "Plats préparés", "Hygiène", "Autres"];
const CATS = ["F&L", "Boulang", "Sec", "Frais", "Plats préparés", "Hygiène", "Autre"]; // mêmes catégories que le tableau des Distributions
const DENREE_TO_CAT: Record<string, string> = { "Fruits et légumes": "F&L", Boulangerie: "Boulang", Secs: "Sec", "Produits frais": "Frais", "Plats préparés": "Plats préparés", Hygiène: "Hygiène" };
const OTHER_SRC = "Autre / stock";
const catOf = (denree: string | null) => (denree && DENREE_TO_CAT[denree]) || "Autre";

let uidN = 0;
const newUid = () => "l" + Date.now().toString(36) + (uidN++).toString(36);
const num = (s: string) => {
  const v = parseFloat(String(s).replace(",", "."));
  return Number.isFinite(v) ? v : 0;
};
const r2 = (n: number) => Math.round(n * 100) / 100;
const s = (v: number | null) => (v == null ? "" : String(v));
const kgFr = (n: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: 2 });
const fmtDay = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
const dayBefore = (iso: string) => {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
const newRow = (): Row => ({ uid: newUid(), denree: "Fruits et légumes", name: "", kg: "" });
const rowsTotal = (rows: Row[]) => r2(rows.reduce((t, r) => t + num(r.kg), 0));
const rowsItems = (rows: Row[]) => rows.filter((r) => num(r.kg) > 0).map((r) => ({ denree: r.denree, name: r.name, kg: num(r.kg) }));
const rowsLines = (rows: Row[], supplier: string): Line[] => rowsItems(rows).map((i) => ({ uid: newUid(), supplier, category: catOf(i.denree), product: i.name, kg: String(r2(i.kg)), src: null }));

const card = "rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]";
const field = "h-11 w-full rounded-xl border border-[var(--border)] bg-[var(--input-bg)] px-3 text-[15px] font-semibold text-[var(--navy)] outline-none focus:border-[var(--turquoise)] disabled:opacity-60";
const primary = "h-12 rounded-[40px] bg-[var(--navy-deep)] px-5 font-display text-[14.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50";
const outline = "min-h-11 rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 text-[13.5px] font-bold text-[var(--navy)] disabled:opacity-50";
const label = "mb-1 block text-[11px] font-bold tracking-[0.04em] text-[var(--slate)] uppercase";

function Title({ children, sub }: { children: ReactNode; sub?: string }) {
  return (
    <div className="mb-3">
      <h2 className="font-display text-[19px] leading-tight font-black text-[var(--navy)]">{children}</h2>
      {sub && <p className="mt-0.5 text-[12.5px] text-[var(--slate)]">{sub}</p>}
    </div>
  );
}

/** Saisie « un produit, un poids » (Link, conducteur ou donateur). */
function RowsEditor({ rows, onChange, disabled }: { rows: Row[]; onChange: (r: Row[]) => void; disabled?: boolean }) {
  const set = (uid: string, patch: Partial<Row>) => onChange(rows.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r) => (
        <div key={r.uid} className="flex items-center gap-2">
          <select aria-label="Type de produit" disabled={disabled} className={`${field} min-w-0 flex-1`} value={r.denree} onChange={(e) => set(r.uid, { denree: e.target.value })}>
            {Array.from(new Set([...DENREES, r.denree])).map((d) => <option key={d}>{d}</option>)}
          </select>
          <input aria-label="Poids en kg" disabled={disabled} type="number" inputMode="decimal" min={0} step="0.1" placeholder="kg" className={`${field} !w-[92px] flex-none text-right`} value={r.kg} onChange={(e) => set(r.uid, { kg: e.target.value })} />
          {rows.length > 1 && <button type="button" disabled={disabled} aria-label="Retirer ce produit" onClick={() => onChange(rows.filter((x) => x.uid !== r.uid))} className="h-11 w-9 flex-none text-[22px] text-[var(--slate)]">×</button>}
        </div>
      ))}
      <button type="button" disabled={disabled} onClick={() => onChange([...rows, newRow()])} className="self-start text-[13px] font-bold text-[#2a78d6] disabled:opacity-50">+ Autre produit</button>
    </div>
  );
}

function LinkCard({ link, disabled, onReceive }: { link: LinkRow; disabled: boolean; onReceive: (rows: Row[], edited: boolean) => Promise<boolean> }) {
  const [rows, setRows] = useState<Row[]>(() =>
    link.items.length
      ? link.items.map((i) => ({ uid: newUid(), denree: i.denree || "Autres", name: i.name ?? "", kg: String(i.kg) }))
      : [{ uid: newUid(), denree: link.denree && DENREES.includes(link.denree) ? link.denree : "Fruits et légumes", name: "", kg: String(link.kg ?? link.kgEstime ?? "") }],
  );
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const taken = link.status !== "proposee";
  return (
    <div className="rounded-2xl border border-[var(--border)] bg-[var(--input-bg)] p-3">
      <div className="text-[14px] font-bold text-[var(--navy)]">{link.partner ?? "Partenaire"}</div>
      <div className="mb-2 text-[12.5px] text-[var(--slate)]">{taken ? `Apporté par ${link.linker ?? "un Linker"}` : "Personne n'a encore pris ce Link"} · annoncé {kgFr(Number(link.kgEstime))} kg</div>
      {link.received ? (
        <div className="rounded-xl bg-[var(--good-bg)] px-3 py-2 text-[13px] font-bold text-[var(--good)]">✓ Reçu{link.kg != null ? ` : ${kgFr(Number(link.kg))} kg` : ""}</div>
      ) : taken ? (
        <>
          <RowsEditor rows={rows} disabled={disabled} onChange={(r) => { setRows(r); setEdited(true); }} />
          <button type="button" disabled={disabled || busy || rowsTotal(rows) <= 0} onClick={async () => { setBusy(true); await onReceive(rows, edited); setBusy(false); }} className={`${primary} mt-2 w-full`}>
            Bien reçu · {kgFr(rowsTotal(rows))} kg
          </button>
        </>
      ) : null}
    </div>
  );
}

const TABS = [
  ["links", "Links", "🔗"],
  ["lignes", "Distribué", "🧺"],
  ["photos", "Photos", "📷"],
  ["cloture", "Clôture", "✅"],
] as const;
type Tab = (typeof TABS)[number][0];

export default function SuperCoordoPage() {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const [home, setHome] = useState<Home | null>(null);
  const [sel, setSel] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [tab, setTab] = useState<Tab>("links");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState<{ id: string; rows: Row[] } | null>(null); // collecte saisie à la place du conducteur
  const [don, setDon] = useState<{ partnerId: string; rows: Row[]; note: string } | null>(null); // don saisi à la place du donateur

  // les valeurs à jour pour l'enregistrement différé
  const formRef = useRef<Form | null>(null);
  const linesRef = useRef<Line[]>([]);
  const removed = useRef<string[]>([]);
  const loadedKey = useRef("");
  const dirty = useRef(false);
  const timer = useRef<number | null>(null);
  const lock = useRef<Promise<unknown>>(Promise.resolve());

  const [benId, date] = sel.split("|");
  const dist = home?.distributions.find((d) => `${d.beneficiaryId}|${d.date}` === sel);
  const closed = data?.status === "distribuee" || data?.status === "annulee";

  const fail = (text: string) => setMsg({ ok: false, text: /find the function|schema cache/i.test(text) ? "L'espace SuperCoordo n'est pas encore activé dans la base (migration 128)." : text });

  async function loadHome(keep?: string) {
    const { data: h, error } = await supabase.rpc("sc_home");
    if (error) return fail(error.message);
    const next = h as Home;
    setHome(next);
    const key = (d: Dist) => `${d.beneficiaryId}|${d.date}`;
    const pick = next.distributions.find((d) => key(d) === keep) ?? next.distributions.find((d) => d.date === next.today && d.status === "prevue") ?? next.distributions.find((d) => d.status === "prevue") ?? next.distributions[0];
    setSel(pick ? key(pick) : "");
  }

  async function load(key = sel) {
    const [b, d] = key.split("|");
    if (!b || !d) return;
    const res = await supabase.rpc("sc_distribution", { p_beneficiary: b, p_date: d });
    if (res.error) return fail(res.error.message);
    const p = res.data as Payload;
    const f: Form = {
      registered: s(p.dist.registered), baskets: s(p.dist.baskets), volunteers: s(p.dist.volunteers), coordinators: s(p.dist.coordinators),
      comment: p.dist.comment ?? "", photoPaths: p.dist.photoPaths, eventPhotos: p.dist.eventPhotos,
      interventions: p.interventions.map((i) => ({ associationId: i.associationId, comment: i.comment ?? "", photoPaths: i.photoPaths })),
    };
    const l = p.lines.map((x) => ({ uid: x.id, id: x.id, supplier: x.supplier ?? "", category: x.category ?? "Autre", product: x.product ?? "", kg: s(x.kg), src: x.src }));
    loadedKey.current = key;
    formRef.current = f;
    linesRef.current = l;
    removed.current = [];
    dirty.current = false;
    setForm(f);
    setLines(l);
    setData({ collectes: p.collectes, links: p.links, partners: p.partners, associations: p.associations, status: p.dist.status });
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadHome();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(sel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel]);
  /* ---------- enregistrement ---------- */
  function save(close = false): Promise<boolean> {
    const run = lock.current.then(async () => {
      const f = formRef.current;
      const [b, d] = loadedKey.current.split("|");
      if (!f || !b || !d || (!dirty.current && !close)) return true;
      dirty.current = false;
      setSaveState("saving");
      const gone = [...removed.current];
      const { data: res, error } = await supabase.rpc("sc_save", { p_beneficiary: b, p_date: d, p_close: close, p: { ...f, lines: linesRef.current, removed: gone } });
      if (error) {
        dirty.current = true;
        setSaveState("idle");
        fail("Enregistrement impossible : " + error.message);
        return false;
      }
      removed.current = removed.current.filter((id) => !gone.includes(id));
      const ids = (res as { ids: Record<string, string> }).ids;
      // ligne supprimée pendant que son ajout partait : elle sera retirée au prochain envoi
      const orphans = Object.entries(ids).filter(([uid]) => !linesRef.current.some((l) => l.uid === uid)).map(([, id]) => id);
      linesRef.current = linesRef.current.map((l) => (!l.id && ids[l.uid] ? { ...l, id: ids[l.uid] } : l));
      setLines(linesRef.current);
      setSaveState("saved");
      if (orphans.length) {
        removed.current.push(...orphans);
        later();
      }
      return true;
    });
    lock.current = run;
    return run;
  }
  function later() {
    dirty.current = true;
    setSaveState("idle");
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void save(), 900);
  }
  function flush() {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    return save();
  }
  // téléphone verrouillé ou appli quittée : on n'attend pas la fin du délai pour enregistrer
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") void flush(); };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function change(patch: Partial<Form>) {
    if (!formRef.current) return;
    formRef.current = { ...formRef.current, ...patch };
    setForm(formRef.current);
    later();
  }
  function changeLines(next: Line[]) {
    linesRef.current = next;
    setLines(next);
    later();
  }
  async function switchTo(key: string) {
    if (!(await flush()) && !window.confirm("Des modifications ne sont pas enregistrées. Changer quand même de distribution ?")) return;
    dirty.current = false;
    setData(null);
    setForm(null);
    setMsg(null);
    setRecording(null);
    setDon(null);
    setSaveState("idle");
    setSel(key);
  }

  /* ---------- à la place du Linker, du conducteur, du donateur ---------- */
  async function receive(link: LinkRow, rows: Row[], edited: boolean) {
    const items = rowsItems(rows);
    const { error } = await supabase.rpc("sc_receive_link", { p_link: link.id, p_kg: rowsTotal(rows), p_items: edited || !link.items.length ? items : null });
    if (error) {
      fail(error.message);
      return false;
    }
    setData((d) => d && { ...d, links: d.links.map((l) => (l.id === link.id ? { ...l, received: true, kg: rowsTotal(rows) } : l)) });
    changeLines([...linesRef.current, ...rowsLines(rows, link.partner ?? OTHER_SRC)]);
    await flush();
    setMsg({ ok: true, text: "Link validé, ajouté à ce qui a été distribué." });
    return true;
  }
  async function recordCollecte(c: Collecte) {
    if (!recording || !window.confirm(`Saisir la collecte « ${c.partner} » à la place du conducteur ?\n\nÀ faire seulement s'il ne l'a pas saisie.`)) return;
    setBusy(true);
    if (!(await flush())) return setBusy(false);
    const { error } = await supabase.rpc("sc_record_collecte", { p_collecte: c.id, p_items: rowsItems(recording.rows) });
    if (error) fail(error.message);
    else {
      setRecording(null);
      await load();
      setMsg({ ok: true, text: "Collecte enregistrée. Tu peux maintenant l'importer." });
    }
    setBusy(false);
  }
  async function declareDon() {
    if (!don || !data) return;
    const partner = data.partners.find((p) => p.id === don.partnerId);
    if (!partner) return;
    setBusy(true);
    const { error } = await supabase.rpc("sc_declare_don", { p_partner: partner.id, p_date: date, p_items: rowsItems(don.rows), p_note: don.note });
    if (error) fail(error.message);
    else {
      changeLines([...linesRef.current, ...rowsLines(don.rows, partner.name)]);
      await flush();
      setDon(null);
      setMsg({ ok: true, text: `Don de ${partner.name} enregistré et ajouté à ce qui a été distribué.` });
    }
    setBusy(false);
  }
  function importDay(day: string) {
    if (!data) return;
    const added: Line[] = [];
    for (const c of data.collectes.filter((x) => x.date === day && x.status === "collecte")) {
      const byCat = new Map<string, number>();
      for (const i of c.items) byCat.set(catOf(i.denree), (byCat.get(catOf(i.denree)) ?? 0) + (Number(i.kg) || 0));
      for (const [category, kg] of byCat)
        if (kg > 0 && !linesRef.current.some((l) => l.src === c.id && l.category === category)) added.push({ uid: newUid(), supplier: c.partner, category, product: "", kg: String(r2(kg)), src: c.id });
    }
    if (!added.length) return setMsg({ ok: false, text: `Rien de nouveau à importer pour le ${fmtDay(day)}.` });
    changeLines([...linesRef.current, ...added]);
    setMsg({ ok: true, text: `${added.length} ligne${added.length > 1 ? "s" : ""} importée${added.length > 1 ? "s" : ""}. Ajuste les poids si besoin.` });
  }
  function removeLine(line: Line) {
    if (line.id) removed.current.push(line.id);
    changeLines(linesRef.current.filter((l) => l.uid !== line.uid));
  }
  async function close() {
    const f = formRef.current;
    if (!f) return;
    const missing = [!f.registered && "le nombre d'inscrits", !f.baskets && "le nombre de paniers", !f.volunteers && "les bénévoles présents", !f.coordinators && "les coordinateurs", !linesRef.current.length && "ce qui a été distribué", !f.photoPaths.length && "les photos des paniers"].filter(Boolean);
    if (!window.confirm(`${missing.length ? `Il manque : ${missing.join(", ")}.\n\n` : ""}Clôturer cette distribution ?\n\nEnsuite, seul le responsable d'antenne pourra la corriger.`)) return;
    setBusy(true);
    if (timer.current) window.clearTimeout(timer.current);
    if (await save(true)) {
      await load();
      await loadHome(sel);
      setMsg({ ok: true, text: "Distribution clôturée. Merci !" });
    }
    setBusy(false);
  }
  async function signOut() {
    await flush();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  const section = (t: Tab) => `${card} ${tab === t ? "" : "hidden lg:block"}`;
  const total = r2(lines.reduce((a, l) => a + num(l.kg), 0));
  const todo = data?.collectes.filter((c) => c.status === "todo") ?? [];
  const folder = `${home?.cityId}/dist-${benId}-${date}`;
  const free = data && form ? data.associations.filter((a) => !form.interventions.some((i) => i.associationId === a.id)) : [];
  const photos = (key: "photoPaths" | "eventPhotos", accent: string) => {
    const mine = sel; // un envoi qui finit après un changement de distribution est ignoré
    return <PhotoStrip key={sel + key} paths={form![key]} folder={folder} readOnly={closed} accent={accent} size={96} onChange={(p) => { if (loadedKey.current === mine) change({ [key]: p }); }} />;
  };

  return (
    <div className="mx-auto min-h-screen w-full max-w-[520px] px-4 pt-4 pb-28 lg:max-w-[1100px] lg:pb-10">
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <LinkeeLogo h={30} />
        <span className="flex items-center gap-3 text-[12px] font-semibold text-[var(--slate)]">
          <RemonteesLink className="!min-h-[30px] !px-3 !text-[11.5px]" />
          <button type="button" onClick={signOut} className="underline">Se déconnecter</button>
        </span>
      </header>

      {msg && (
        <div role="status" className="mb-3 flex items-start justify-between gap-3 rounded-xl px-3.5 py-2.5 text-[13px] font-semibold" style={{ background: msg.ok ? "var(--good-bg)" : "var(--critical-bg)", color: msg.ok ? "var(--good)" : "var(--critical)" }}>
          <span>{msg.text}</span>
          <button type="button" onClick={() => setMsg(null)} aria-label="Fermer">×</button>
        </div>
      )}

      {!home ? (
        !msg && <p className="py-10 text-center text-[14px] text-[var(--slate)]">Chargement…</p>
      ) : !home.distributions.length ? (
        <p className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-10 text-center text-[14px] text-[var(--slate)]">Aucune distribution aujourd&apos;hui ni hier à {home.city}. Si c&apos;est une erreur, préviens ton responsable d&apos;antenne.</p>
      ) : (
        <>
          <div className="mb-3 rounded-[20px] bg-[#2a78d6] p-4 text-white">
            <label className="mb-1.5 block text-[11px] font-bold tracking-[0.06em] uppercase opacity-85" htmlFor="sc-dist">Distribution · {home.city}</label>
            <select id="sc-dist" value={sel} onChange={(e) => void switchTo(e.target.value)} className="h-12 w-full rounded-xl border-0 bg-white px-3 text-[15px] font-bold text-[#0a1a3f]">
              {home.distributions.map((d) => (
                <option key={`${d.beneficiaryId}|${d.date}`} value={`${d.beneficiaryId}|${d.date}`}>
                  {d.place} — {d.date === home.today ? "aujourd'hui" : "hier"}{d.status === "distribuee" ? " · clôturée" : ""}
                </option>
              ))}
            </select>
            <div className="mt-2 text-[12.5px] opacity-90">
              {dist ? fmtDay(dist.date) : ""}{dist?.address ? ` · ${dist.address}` : ""} · {closed ? "clôturée" : saveState === "saving" ? "enregistrement…" : saveState === "saved" ? "enregistré ✓" : "tout s'enregistre tout seul"}
            </div>
          </div>

          {!data || !form ? (
            <p className="py-10 text-center text-[14px] text-[var(--slate)]">Chargement…</p>
          ) : (
            <div className="flex flex-col gap-3 lg:grid lg:grid-cols-2 lg:items-start">
              <div className="flex flex-col gap-3">
                <section className={section("links")}>
                  <Title sub="Vérifie le poids à l'arrivée, puis « Bien reçu ».">Links à valider</Title>
                  {!data.links.length ? (
                    <p className="text-[13px] text-[var(--slate)]">Aucun Link pour cette distribution.</p>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {data.links.map((l) => <LinkCard key={l.id} link={l} disabled={closed} onReceive={(rows, edited) => receive(l, rows, edited)} />)}
                    </div>
                  )}
                </section>

                <section className={section("photos")}>
                  <Title>Photos des paniers</Title>
                  {photos("photoPaths", "var(--cat-4)")}
                  <h3 className="mt-5 mb-2 text-[14px] font-bold text-[var(--navy)]">Photos de la distribution</h3>
                  {photos("eventPhotos", "#2a78d6")}
                </section>
              </div>

              <div className="flex flex-col gap-3">
                <section className={section("lignes")}>
                  <Title sub="Provenance, type et poids de ce qui est parti aux bénéficiaires.">Ce qui a été distribué</Title>
                  <div className="mb-3 grid grid-cols-2 gap-2">
                    <button type="button" disabled={closed} onClick={() => importDay(date)} className={outline}>Importer le jour</button>
                    <button type="button" disabled={closed} onClick={() => importDay(dayBefore(date))} className={outline}>Importer la veille</button>
                  </div>
                  {!lines.length && <p className="mb-2 rounded-xl border border-dashed border-[var(--border)] px-3 py-4 text-center text-[13px] text-[var(--slate)]">Aucune ligne pour l&apos;instant.</p>}
                  <div className="flex flex-col gap-2">
                    {lines.map((l) => {
                      const set = (patch: Partial<Line>) => changeLines(linesRef.current.map((x) => (x.uid === l.uid ? { ...x, ...patch } : x)));
                      return (
                        <div key={l.uid} className="rounded-2xl bg-[var(--track)] p-2.5">
                          <select aria-label="Provenance" disabled={closed} className={field} value={l.supplier} onChange={(e) => set({ supplier: e.target.value })}>
                            {Array.from(new Set([l.supplier, ...data.partners.map((p) => p.name), OTHER_SRC])).map((n) => <option key={n} value={n}>{n || "Provenance ?"}</option>)}
                          </select>
                          <div className="mt-2 flex items-center gap-2">
                            <select aria-label="Type" disabled={closed} className={`${field} min-w-0 flex-1`} value={l.category} onChange={(e) => set({ category: e.target.value })}>
                              {Array.from(new Set([...CATS, l.category])).map((c) => <option key={c}>{c}</option>)}
                            </select>
                            <input aria-label="Poids en kg" disabled={closed} type="number" inputMode="decimal" min={0} step="0.1" placeholder="kg" className={`${field} !w-[92px] flex-none text-right`} value={l.kg} onChange={(e) => set({ kg: e.target.value })} />
                            <button type="button" disabled={closed} aria-label="Supprimer la ligne" onClick={() => removeLine(l)} className="h-11 w-9 flex-none text-[22px] text-[var(--slate)] disabled:opacity-40">×</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <button type="button" disabled={closed} onClick={() => changeLines([...linesRef.current, { uid: newUid(), supplier: OTHER_SRC, category: "F&L", product: "", kg: "", src: null }])} className="mt-2 h-12 w-full rounded-2xl border-2 border-dashed border-[var(--border)] font-display text-[15px] font-bold text-[var(--navy)] disabled:opacity-50">+ Ajouter une ligne</button>
                  <div className="mt-2 flex items-center justify-between rounded-2xl bg-[var(--track)] px-4 py-3">
                    <span className="text-[14px] font-bold text-[var(--slate)]">Total distribué</span>
                    <span className="font-display text-[26px] font-black text-[var(--navy)] tabular-nums">{kgFr(total)} kg</span>
                  </div>

                  {!closed && todo.length > 0 && (
                    <div className="mt-4">
                      <h3 className="mb-1 text-[14px] font-bold text-[var(--navy)]">Collectes pas encore saisies</h3>
                      {todo.map((c) => (
                        <div key={c.id} className="border-b border-[var(--border)] py-2.5 last:border-b-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 text-[13.5px] font-semibold text-[var(--navy)]">{c.partner} <span className="font-normal text-[var(--slate)]">· {c.date === date ? "ce jour" : "la veille"}</span></span>
                            <button type="button" onClick={() => setRecording(recording?.id === c.id ? null : { id: c.id, rows: [newRow()] })} className="flex-none text-[13px] font-bold text-[#2a78d6]">{recording?.id === c.id ? "Fermer" : "Saisir"}</button>
                          </div>
                          {recording?.id === c.id && (
                            <div className="mt-2">
                              <RowsEditor rows={recording.rows} onChange={(rows) => setRecording({ id: c.id, rows })} />
                              <button type="button" disabled={busy || rowsTotal(recording.rows) <= 0} onClick={() => void recordCollecte(c)} className={`${primary} mt-2 w-full`}>Enregistrer la collecte</button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {!closed && (
                    <div className="mt-4">
                      <button type="button" aria-expanded={!!don} onClick={() => setDon(don ? null : { partnerId: "", rows: [newRow()], note: "" })} className={`${outline} w-full`}>{don ? "Fermer" : "Saisir un don à la place du donateur"}</button>
                      {don && (
                        <div className="mt-2 flex flex-col gap-2">
                          <select aria-label="Donateur" className={field} value={don.partnerId} onChange={(e) => setDon({ ...don, partnerId: e.target.value })}>
                            <option value="">Quel partenaire a donné ?</option>
                            {data.partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                          <RowsEditor rows={don.rows} onChange={(rows) => setDon({ ...don, rows })} />
                          <input aria-label="Précision" className={field} value={don.note} onChange={(e) => setDon({ ...don, note: e.target.value })} placeholder="Précision (facultatif)" />
                          <button type="button" disabled={busy || !don.partnerId || rowsTotal(don.rows) <= 0} onClick={() => void declareDon()} className={primary}>Enregistrer le don</button>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                <section className={section("cloture")}>
                  <Title sub="Les chiffres à remplir avant de clôturer.">Clôture</Title>
                  <div className="grid grid-cols-2 gap-3">
                    {([["registered", "Inscrits"], ["baskets", "Paniers distribués"], ["volunteers", "Bénévoles présents"], ["coordinators", "dont coordos"]] as const).map(([k, l]) => (
                      <label key={k}>
                        <span className={label}>{l}</span>
                        <input type="number" inputMode="numeric" min={0} disabled={closed} className={`${field} !h-14 text-center !text-[24px] !font-black`} value={form[k]} onChange={(e) => change({ [k]: e.target.value })} />
                      </label>
                    ))}
                  </div>
                  {num(form.registered) > 0 && num(form.baskets) > 0 && <p className="mt-2 text-center text-[13px] text-[var(--slate)]">Taux de présence : <strong className="text-[var(--navy)]">{Math.round((num(form.baskets) / num(form.registered)) * 100)} %</strong></p>}
                  {num(form.coordinators) > num(form.volunteers) && <p className="mt-2 text-center text-[12.5px] font-semibold text-[var(--critical)]">Les coordos sont compris dans le total des bénévoles.</p>}

                  <h3 className="mt-4 mb-2 text-[14px] font-bold text-[var(--navy)]">Associations présentes</h3>
                  {!closed && (
                    <select aria-label="Ajouter une association" className={field} value="" onChange={(e) => e.target.value && change({ interventions: [...form.interventions, { associationId: e.target.value, comment: "", photoPaths: [] }] })}>
                      <option value="">{free.length ? "Ajouter une association…" : "Aucune association à ajouter"}</option>
                      {free.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  )}
                  {form.interventions.map((i) => (
                    <div key={i.associationId} className="mt-2 flex items-center justify-between gap-3 rounded-2xl bg-[var(--track)] px-4 py-2.5">
                      <span className="min-w-0 truncate text-[14px] font-semibold text-[var(--navy)]">{data.associations.find((a) => a.id === i.associationId)?.name ?? "Association"}</span>
                      {!closed && <button type="button" aria-label="Retirer" onClick={() => change({ interventions: form.interventions.filter((x) => x.associationId !== i.associationId) })} className="h-9 w-9 flex-none text-[22px] text-[var(--slate)]">×</button>}
                    </div>
                  ))}

                  <label className="mt-4 block">
                    <span className={label}>Commentaire</span>
                    <textarea rows={3} maxLength={2000} disabled={closed} className={`${field} !h-auto py-2`} value={form.comment} onChange={(e) => change({ comment: e.target.value })} placeholder="Ce qu'il faut savoir sur cette distribution…" />
                  </label>

                  {closed ? (
                    <div className="mt-4 flex h-14 items-center justify-center rounded-2xl bg-[var(--good-bg)] font-display text-[16px] font-bold text-[var(--good)]">✓ Distribution clôturée</div>
                  ) : (
                    <button type="button" disabled={busy} onClick={() => void close()} className="mt-4 h-16 w-full rounded-2xl bg-[var(--navy-deep)] font-display text-[18px] font-bold text-[var(--panel-fg)] disabled:opacity-50">Clôturer la distribution</button>
                  )}
                </section>
              </div>
            </div>
          )}

          <nav aria-label="Rubriques" className="fixed inset-x-0 bottom-0 z-20 border-t border-[var(--border)] bg-[var(--card)] pb-[env(safe-area-inset-bottom)] lg:hidden">
            <div className="mx-auto grid max-w-[520px] grid-cols-4">
              {TABS.map(([k, l, icon]) => (
                <button key={k} type="button" aria-current={tab === k ? "page" : undefined} onClick={() => { setTab(k); window.scrollTo({ top: 0 }); }} className={`flex flex-col items-center gap-0.5 py-2.5 text-[11.5px] font-bold ${tab === k ? "text-[#2a78d6]" : "text-[var(--slate)]"}`}>
                  <span aria-hidden="true" className="text-[19px] leading-none">{icon}</span>
                  {l}
                </button>
              ))}
            </div>
          </nav>
        </>
      )}
    </div>
  );
}
