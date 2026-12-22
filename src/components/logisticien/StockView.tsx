"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useTourChoices } from "@/lib/useTourChoices";
import { STOCK_CATEGORIES } from "@/lib/stats";
import { CONTAINERS, DEFAULT_CONTAINER, containerName, isWeightMode } from "@/lib/stockContainers";

type Item = { id: string; name: string; category: string | null; grammage: number; colis: number; upc: number; kg: number; ddm: string | null; dlc: string | null; container: string };
// gram = poids d'une unité (g) pour un colis détaillé, OU poids total d'un contenant (kg) quand le contenant se saisit au poids
type Form = { gram: string; upc: string; colis: string; kind: "dlc" | "ddm"; date: string; container: string };
type Dest = { id: string | null; name: string };
type OutLine = { uid: string; productId: string; units: string }; // sortie : on saisit des UNITÉS, l'appli en déduit les colis

const OTHER = "Autre bénéficiaire / à préciser";
const isoOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const fmtDate = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
const daysUntil = (iso: string) => Math.round((new Date(iso + "T12:00:00").getTime() - Date.now()) / 86400000);
/** Une référence saisie sans détail : « 1 colis de 1 unité » (poids total seulement). */
const isIncomplete = (i: Item) => !isWeightMode(i.container) && i.colis <= 1 && i.upc <= 1;
/** Poids total d'un contenant « au poids », en kg (sans zéros inutiles). */
const kgPer = (i: Item) => r2(i.grammage / 1000);
const uid = () => Math.random().toString(36).slice(2, 9);
const field = "h-[52px] w-full rounded-2xl border-2 border-[var(--border)] bg-[var(--input-bg)] px-4 text-[16px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
const label = "mb-1.5 block text-[13px] font-bold text-[var(--navy)]";

/** Onglet « Stock » de Ma journée : voir le stock, saisir une entrée (un produit à la fois) et planifier une sortie le jour de son choix. */
export default function StockView({ cityId, onPlanned }: { cityId: string | null; onPlanned: () => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [items, setItems] = useState<Item[]>([]);
  const [dests, setDests] = useState<Dest[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"" | "in" | "out">("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  // entrée
  const [inName, setInName] = useState("");
  const [inCat, setInCat] = useState(STOCK_CATEGORIES[0]);
  const [inFrom, setInFrom] = useState("");
  const [inContainer, setInContainer] = useState<string>(DEFAULT_CONTAINER);
  const [inGram, setInGram] = useState("");
  const [inUpc, setInUpc] = useState("");
  const [inColis, setInColis] = useState("");
  const [inKind, setInKind] = useState<"dlc" | "ddm">("dlc");
  const [inDate, setInDate] = useState("");
  // sortie
  const [outDest, setOutDest] = useState("");
  const [outDate, setOutDate] = useState(() => isoOf(new Date()));
  const [outTime, setOutTime] = useState("");
  const [lines, setLines] = useState<OutLine[]>([{ uid: uid(), productId: "", units: "" }]);
  const { multi, choices, tourNo, setTourNo, tourLabel } = useTourChoices(supabase, cityId, outDate, true); // sa tournée, rien d'autre
  // compléter une référence
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<Form>({ gram: "", upc: "", colis: "", kind: "dlc", date: "", container: DEFAULT_CONTAINER });
  const [editBusy, setEditBusy] = useState(false);
  const [editMsg, setEditMsg] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!cityId) return;
    const { data, error } = await supabase.from("stock_items").select("id,name,category,grammage,colis,upc,kg,ddm,dlc,container").eq("city_id", cityId).order("name");
    if (error) setMsg("Stock illisible : " + error.message);
    setItems(((data ?? []) as { id: string; name: string; category: string | null; grammage: number | string; colis: number; upc: number; kg: number | string; ddm: string | null; dlc: string | null; container: string | null }[]).map((r) => ({ ...r, grammage: Number(r.grammage), kg: Number(r.kg), container: r.container ?? DEFAULT_CONTAINER })));
  }, [supabase, cityId]);

  useEffect(() => {
    if (!cityId) return;
    let cancelled = false;
    (async () => {
      const { data: bs } = await supabase.from("beneficiaries").select("id,name").eq("city_id", cityId).eq("active", true).is("deleted_at", null).order("name");
      if (cancelled) return;
      const d: Dest[] = [...((bs ?? []) as Dest[]), { id: null, name: OTHER }];
      setDests(d);
      setOutDest((cur) => cur || d[0].name);
      await reload();
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [supabase, cityId, reload]);

  const totalKg = r2(items.reduce((a, i) => a + i.kg, 0));
  const todayIso = isoOf(new Date());
  const names = Array.from(new Set(items.map((i) => i.name)));

  function openEdit(i: Item) {
    if (editId === i.id) return setEditId(null);
    const blank = isIncomplete(i); // saisie sans détail : on part d'une feuille vierge plutôt que d'un faux « 1 colis »
    const byWeight = isWeightMode(i.container);
    setForm({
      container: i.container,
      gram: blank ? "" : byWeight ? String(kgPer(i)) : String(i.grammage),
      upc: blank ? "" : String(i.upc),
      colis: blank ? "" : String(i.colis),
      kind: i.ddm && !i.dlc ? "ddm" : "dlc",
      date: i.dlc ?? i.ddm ?? "",
    });
    setEditMsg(null);
    setEditId(i.id);
  }

  const formByWeight = isWeightMode(form.container);
  const formKg = (() => {
    const g = parseFloat(form.gram.replace(",", ".")) || 0;
    const c = parseInt(form.colis, 10) || 0;
    if (formByWeight) return g > 0 && c > 0 ? r2(c * g) : 0;
    const u = parseInt(form.upc, 10) || 0;
    return g > 0 && u > 0 && c > 0 ? r2((c * u * g) / 1000) : 0;
  })();

  async function saveEdit(i: Item) {
    setEditMsg(null);
    const byWeight = isWeightMode(form.container);
    const raw = parseFloat(form.gram.replace(",", "."));
    const g = byWeight ? Math.round(raw * 100000) / 100 : raw; // contenant au poids : kg saisis → grammes stockés
    const u = byWeight ? 1 : parseInt(form.upc, 10);
    const c = parseInt(form.colis, 10);
    if (!(g > 0)) return setEditMsg(byWeight ? `Indiquez le poids total d'une ${containerName(form.container, 1)} (en kg).` : "Indiquez le poids d'une unité (en grammes).");
    if (!(u >= 1)) return setEditMsg("Indiquez le nombre d'unités par colis.");
    if (!(c >= 1)) return setEditMsg(byWeight ? `Indiquez le nombre de ${containerName(form.container)}.` : "Indiquez le nombre de colis.");
    if (!form.date) return setEditMsg("Indiquez la date limite (DLC ou DDM).");
    if (!navigator.onLine) return setEditMsg("Il faut du réseau pour enregistrer.");
    setEditBusy(true);
    const { error } = await supabase.rpc("complete_stock_item", { p_id: i.id, p_grammage: g, p_upc: u, p_colis: c, p_date_kind: form.kind, p_date: form.date, p_container: form.container });
    setEditBusy(false);
    if (error) return setEditMsg("Enregistrement impossible : " + error.message);
    setEditId(null);
    setOk(byWeight ? `« ${i.name} » est à jour : ${c} ${containerName(form.container, c)}, ${formKg} kg.` : `« ${i.name} » est à jour : ${c} colis de ${u} unité${u > 1 ? "s" : ""}, ${formKg} kg.`);
    await reload();
  }

  function open(m: "in" | "out") {
    setMode(mode === m ? "" : m);
    setMsg(null);
    setOk(null);
  }

  const inByWeight = isWeightMode(inContainer);
  const inKgCalc = (() => {
    const g = parseFloat(inGram.replace(",", ".")) || 0;
    const c = parseInt(inColis, 10) || 0;
    if (inByWeight) return g > 0 && c > 0 ? r2(c * g) : 0;
    const u = parseInt(inUpc, 10) || 0;
    return g > 0 && u > 0 && c > 0 ? r2((c * u * g) / 1000) : 0;
  })();

  async function saveIn() {
    setMsg(null);
    setOk(null);
    if (!cityId) return setMsg("Compte sans ville : contacte l'administrateur.");
    if (!navigator.onLine) return setMsg("Il faut du réseau pour enregistrer une entrée de stock.");
    const name = inName.trim();
    const from = inFrom.trim();
    const raw = parseFloat(inGram.replace(",", "."));
    const g = inByWeight ? Math.round(raw * 100000) / 100 : raw; // contenant au poids : kg saisis → grammes stockés
    const u = inByWeight ? 1 : parseInt(inUpc, 10);
    const c = parseInt(inColis, 10);
    if (!name) return setMsg("Donne un nom au produit.");
    if (!from) return setMsg("Indique d'où ça vient.");
    if (!(g > 0)) return setMsg(inByWeight ? `Indique le poids total d'une ${containerName(inContainer, 1)} (en kg).` : "Indique le poids d'une unité (en grammes).");
    if (!(u >= 1)) return setMsg("Indique le nombre d'unités par colis.");
    if (!(c >= 1)) return setMsg(inByWeight ? `Indique le nombre de ${containerName(inContainer)}.` : "Indique le nombre de colis.");
    if (!inDate) return setMsg("Indique la date limite (DLC ou DDM).");
    setBusy(true);
    const { error } = await supabase.rpc("add_stock_item", {
      p_city: cityId, p_name: name, p_category: inCat, p_provenance: from,
      p_grammage: g, p_upc: u, p_colis: c, p_date_kind: inKind, p_date: inDate, p_day: isoOf(new Date()), p_container: inContainer,
    });
    setBusy(false);
    if (error) return setMsg("Entrée impossible : " + error.message);
    setOk(inByWeight ? `« ${name} » ajouté au stock : ${c} ${containerName(inContainer, c)}, ${inKgCalc} kg.` : `« ${name} » ajouté au stock : ${c} colis de ${u} unité${u > 1 ? "s" : ""}, ${inKgCalc} kg.`);
    setInName("");
    setInFrom("");
    setInGram("");
    setInUpc("");
    setInColis("");
    setInContainer(DEFAULT_CONTAINER);
    setInDate("");
    await reload();
  }

  async function saveOut() {
    setMsg(null);
    setOk(null);
    if (!cityId) return setMsg("Compte sans ville : contacte l'administrateur.");
    if (!navigator.onLine) return setMsg("Il faut du réseau pour planifier une sortie de stock.");
    if (lines.some((l) => (l.productId && !(parseInt(l.units, 10) > 0)) || (!l.productId && l.units))) return setMsg("Pour chaque ligne, choisis le produit ET indique le nombre d'unités.");
    const valid = lines.filter((l) => l.productId && parseInt(l.units, 10) > 0);
    if (!valid.length) return setMsg("Ajoute au moins un produit et un nombre d'unités.");
    if (!outDate || outDate < todayIso) return setMsg("Choisis aujourd'hui ou un jour à venir.");
    const wantedUnits = new Map<string, number>();
    for (const l of valid) wantedUnits.set(l.productId, (wantedUnits.get(l.productId) ?? 0) + parseInt(l.units, 10));
    const needs = new Map<string, { colis: number; units: number }>();
    for (const [id, u] of wantedUnits) {
      const it = items.find((x) => x.id === id);
      if (!it) return setMsg("Produit introuvable : recharge l'onglet.");
      const colis = Math.ceil(u / Math.max(1, it.upc));
      if (colis > it.colis) return setMsg(`Il ne reste que ${it.colis * it.upc} unités (${it.colis} colis) pour ${it.name}.`);
      needs.set(id, { colis, units: colis * it.upc });
    }
    if (multi && choices.length === 0) return setMsg("Aucune tournée ne t'est attribuée ce jour-là : la sortie doit être planifiée par ton responsable logistique.");
    if (multi && !tourNo) return setMsg("Choisis laquelle de tes tournées charge.");
    const dest = dests.find((d) => d.name === outDest);
    setBusy(true);
    const { error } = await supabase.rpc("plan_stock_out", {
      p_city: cityId,
      p_day: outDate,
      p_time: outTime || null,
      p_dest_id: dest?.id ?? null,
      p_dest_name: outDest,
      p_planned: Array.from(needs.entries()).map(([id, n]) => ({ id, colis: n.colis })),
      ...(tourNo ? { p_tour: tourNo } : {}), // migration 123
    });
    setBusy(false);
    if (error) return setMsg("Planification impossible : " + error.message + (error.code === "PGRST202" ? " (la migration 123 est-elle passée ?)" : ""));
    const long = new Date(outDate + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    setOk(`Sortie planifiée le ${long} pour ${outDest}. ${tourLabel ? `Elle est sur ta tournée (${tourLabel})` : "Elle apparaît dans l'onglet Jour de ce jour-là"} ; le stock baissera quand la prise sera confirmée.`);
    setLines([{ uid: uid(), productId: "", units: "" }]);
    onPlanned();
  }

  if (!cityId && !loading) return <p className="py-6 text-center text-[13px] text-[var(--slate)]">Compte sans ville : contacte l&apos;administrateur.</p>;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-[var(--card)] p-3.5 shadow-[var(--shadow)]">
          <div className="text-[12px] font-semibold text-[var(--slate)]">Références</div>
          <div className="font-display text-[28px] font-black text-[var(--navy)]">{items.length}</div>
        </div>
        <div className="rounded-2xl bg-[var(--card)] p-3.5 shadow-[var(--shadow)]">
          <div className="text-[12px] font-semibold text-[var(--slate)]">Poids total</div>
          <div className="font-display text-[28px] font-black text-[var(--navy)]">{totalKg} kg</div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <button type="button" onClick={() => open("in")} className={`h-[64px] rounded-2xl font-display text-[20px] font-black ${mode === "in" ? "bg-[var(--good)] text-white" : "border-2 border-[var(--good)] text-[var(--good)]"}`}>＋ Entrée</button>
        <button type="button" onClick={() => open("out")} className={`h-[64px] rounded-2xl font-display text-[20px] font-black ${mode === "out" ? "bg-[#b97600] text-white" : "border-2 border-[#b97600] text-[#b97600]"}`}>－ Sortie</button>
      </div>

      {msg && <div className="rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[13px] font-semibold text-[var(--critical)]">{msg}</div>}
      {ok && <div className="rounded-xl bg-[var(--good-bg)] px-3.5 py-2.5 text-[13px] font-semibold text-[var(--good)]">{ok}</div>}

      {mode === "in" && (
        <div className="flex flex-col gap-3.5 rounded-[20px] border-2 border-[var(--good)] bg-[var(--card)] p-4">
          <h2 className="font-display text-[20px] font-extrabold text-[var(--navy)]">Entrée de stock</h2>
          <p className="-mt-2 text-[12px] text-[var(--slate)]">Un produit à la fois. Tous les champs sont obligatoires : le suivi du stock est strict.</p>
          <div>
            <span className={label}>Nom du produit *</span>
            <input className={field} value={inName} onChange={(e) => setInName(e.target.value)} list="stock-names" autoComplete="off" />
            <datalist id="stock-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
          </div>
          <div>
            <span className={label}>Catégorie *</span>
            <select className={field} value={inCat} onChange={(e) => setInCat(e.target.value)}>{STOCK_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>
          </div>
          <div>
            <span className={label}>D&apos;où ça vient ? *</span>
            <input className={field} value={inFrom} onChange={(e) => setInFrom(e.target.value)} placeholder="Ex. Banque alimentaire, don particulier…" />
          </div>
          <div>
            <span className={label}>Contenant *</span>
            <select className={field} value={inContainer} onChange={(e) => { setInContainer(e.target.value); setInGram(""); }}>{CONTAINERS.map((c) => <option key={c}>{c}</option>)}</select>
          </div>
          {inByWeight ? (
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <span className={label}>Nombre de {containerName(inContainer)} *</span>
                <input inputMode="numeric" className={`${field} !px-2 text-center`} value={inColis} onChange={(e) => setInColis(e.target.value)} placeholder="2" />
              </div>
              <div>
                <span className={label}>Poids total par {containerName(inContainer, 1)} (kg) *</span>
                <input inputMode="decimal" className={`${field} !px-2 text-center`} value={inGram} onChange={(e) => setInGram(e.target.value)} placeholder="450" />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <span className={label}>Poids d&apos;une unité (g) *</span>
                <input inputMode="decimal" className={`${field} !px-2 text-center`} value={inGram} onChange={(e) => setInGram(e.target.value)} placeholder="500" />
              </div>
              <div>
                <span className={label}>Unités par colis *</span>
                <input inputMode="numeric" className={`${field} !px-2 text-center`} value={inUpc} onChange={(e) => setInUpc(e.target.value)} placeholder="12" />
              </div>
              <div>
                <span className={label}>Nombre de colis *</span>
                <input inputMode="numeric" className={`${field} !px-2 text-center`} value={inColis} onChange={(e) => setInColis(e.target.value)} placeholder="10" />
              </div>
            </div>
          )}
          <div>
            <span className={label}>Date limite *</span>
            <div className="mb-2 flex gap-2" role="radiogroup" aria-label="Type de date">
              {(["dlc", "ddm"] as const).map((k) => (
                <button key={k} type="button" role="radio" aria-checked={inKind === k} onClick={() => setInKind(k)} className={`h-[44px] flex-1 rounded-2xl border-2 text-[14px] font-bold ${inKind === k ? "border-[var(--navy-deep)] bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "border-[var(--border)] text-[var(--slate)]"}`}>
                  {k === "dlc" ? "DLC (à consommer jusqu'au)" : "DDM (de préférence avant)"}
                </button>
              ))}
            </div>
            <input type="date" className={field} value={inDate} onChange={(e) => setInDate(e.target.value)} />
          </div>
          {inKgCalc > 0 && (
            <div className="rounded-xl bg-[var(--input-bg)] px-3.5 py-2.5 text-[13px] text-[var(--navy)]">
              Total : <strong>{inKgCalc} kg</strong> ({inByWeight ? `${inColis} ${containerName(inContainer, parseInt(inColis, 10) || 0)} × ${inGram} kg` : `${inColis} colis × ${inUpc} unités × ${inGram} g`})
            </div>
          )}
          <button type="button" disabled={busy} onClick={saveIn} className="h-[58px] rounded-2xl bg-[var(--good)] font-display text-[19px] font-bold text-white disabled:opacity-50">{busy ? "Enregistrement…" : "Enregistrer l'entrée"}</button>
        </div>
      )}

      {mode === "out" && (
        <div className="flex flex-col gap-3.5 rounded-[20px] border-2 border-[#b97600] bg-[var(--card)] p-4">
          <h2 className="font-display text-[20px] font-extrabold text-[var(--navy)]">Sortie de stock</h2>
          <div>
            <span className={label}>Destination</span>
            <select className={field} value={outDest} onChange={(e) => setOutDest(e.target.value)}>{dests.map((d) => <option key={d.name}>{d.name}</option>)}</select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={label}>Jour</span>
              <input type="date" className={field} value={outDate} min={todayIso} onChange={(e) => setOutDate(e.target.value)} />
            </div>
            <div>
              <span className={label}>Heure (facultatif)</span>
              <input type="time" className={field} value={outTime} onChange={(e) => setOutTime(e.target.value)} />
            </div>
          </div>
          {lines.map((l, i) => {
            const it = items.find((x) => x.id === l.productId);
            return (
              <div key={l.uid} className="flex flex-col gap-2 rounded-2xl bg-[var(--input-bg)] p-3">
                <select className={field} value={l.productId} onChange={(e) => setLines(lines.map((x, k) => (k === i ? { ...x, productId: e.target.value } : x)))}>
                  <option value="">Produit…</option>
                  {items.filter((x) => x.colis > 0).map((x) => <option key={x.id} value={x.id}>{x.name} ({isWeightMode(x.container) ? `${x.colis} ${containerName(x.container, x.colis)}` : `${x.colis * x.upc} unités`})</option>)}
                </select>
                <div className="flex items-center gap-2">
                  <input type="number" inputMode="numeric" min={1} className={`${field} text-center font-display !text-[22px] font-black`} value={l.units} onChange={(e) => setLines(lines.map((x, k) => (k === i ? { ...x, units: e.target.value } : x)))} placeholder={it && isWeightMode(it.container) ? `Nombre de ${containerName(it.container)}` : "Unités"} />
                  {lines.length > 1 && <button type="button" onClick={() => setLines(lines.filter((_, k) => k !== i))} aria-label="Retirer" className="flex h-[52px] w-[52px] flex-none items-center justify-center rounded-2xl bg-[var(--critical-bg)] text-[22px] text-[var(--critical)]">×</button>}
                </div>
                {it && (() => {
                  const n = parseInt(l.units, 10) || 0;
                  const colis = n > 0 ? Math.ceil(n / Math.max(1, it.upc)) : 0;
                  if (isWeightMode(it.container)) {
                    return (
                      <span className="text-[12px] text-[var(--slate)]">
                        {it.colis} {containerName(it.container, it.colis)} disponible{it.colis > 1 ? "s" : ""} · {kgPer(it)} kg par {containerName(it.container, 1)}
                        {colis > 0 && <strong className={`mt-0.5 block text-[13px] ${colis > it.colis ? "text-[var(--critical)]" : "text-[var(--navy)]"}`}>→ {colis} {containerName(it.container, colis)} à sortir ({r2(colis * kgPer(it))} kg)</strong>}
                      </span>
                    );
                  }
                  return (
                    <span className="text-[12px] text-[var(--slate)]">
                      {it.upc} unité(s) par colis · {it.colis} colis ({it.colis * it.upc} unités) disponibles
                      {colis > 0 && <strong className={`mt-0.5 block text-[13px] ${colis > it.colis ? "text-[var(--critical)]" : "text-[var(--navy)]"}`}>→ {colis} colis à sortir ({colis * it.upc} unités){colis * it.upc !== n ? ` : colis entiers, arrondi au-dessus de ${n}` : ""}</strong>}
                    </span>
                  );
                })()}
              </div>
            );
          })}
          <button type="button" onClick={() => setLines([...lines, { uid: uid(), productId: "", units: "" }])} className="h-[52px] rounded-2xl border-2 border-dashed border-[#b97600] text-[15px] font-bold text-[#b97600]">+ Ajouter un produit</button>
          {multi && (choices.length === 0 ? (
            <p className="rounded-2xl bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">Aucune tournée ne t&apos;est attribuée ce jour-là : la sortie doit être planifiée par ton responsable logistique.</p>
          ) : choices.length === 1 ? (
            <div>
              <span className={label}>Qui charge</span>
              <p className="rounded-2xl bg-[var(--input-bg)] px-4 py-3 text-[15px] font-bold text-[var(--navy)]">{choices[0].label} (ta tournée)</p>
            </div>
          ) : (
            <div>
              <span className={label}>Laquelle de tes tournées charge ?</span>
              <select className={field} value={tourNo ?? ""} onChange={(e) => setTourNo(e.target.value ? Number(e.target.value) : null)}>
                <option value="">Choisir…</option>
                {choices.map((c) => <option key={c.number} value={c.number}>{c.label}</option>)}
              </select>
            </div>
          ))}
          <button type="button" disabled={busy} onClick={saveOut} className="h-[58px] rounded-2xl bg-[#b97600] font-display text-[19px] font-bold text-white disabled:opacity-50">{busy ? "Planification…" : "Planifier la sortie"}</button>
          <p className="text-center text-[12px] text-[var(--slate)]">Indique des unités : les colis à sortir sont calculés (colis entiers). Deux arrêts sont créés le jour choisi : la prise au dépôt, puis la dépose chez le destinataire. Le stock baisse quand tu confirmes la prise.</p>
        </div>
      )}

      <h2 className="mt-1 font-display text-[18px] font-extrabold text-[var(--navy)]">En stock</h2>
      {loading && <p className="py-4 text-center text-[14px] text-[var(--slate)]">Chargement…</p>}
      {!loading && items.length === 0 && <p className="py-4 text-center text-[14px] text-[var(--slate)]">Le stock est vide.</p>}
      <div className="flex flex-col gap-2">
        {items.map((i) => {
          const dateIso = i.dlc ?? i.ddm;
          const dateKind = i.dlc ? "DLC" : "DDM";
          const dd = dateIso ? daysUntil(dateIso) : null;
          const dateCls = dd != null && dd < 0 ? "bg-[var(--critical-bg)] text-[var(--critical)]" : dd != null && dd <= 30 ? "bg-[var(--warn-bg)] text-[var(--warn)]" : "bg-[var(--track)] text-[var(--slate)]";
          const isOpen = editId === i.id;
          const gNum = parseFloat(form.gram.replace(",", ".")) || 0;
          const diff = formKg > 0 && i.kg > 0 ? Math.abs(formKg - i.kg) / i.kg : 0;
          return (
            <div key={i.id} className={`rounded-2xl border-2 bg-[var(--card)] ${isOpen ? "border-[var(--turquoise)]" : "border-[var(--border)]"}`}>
              <button type="button" onClick={() => openEdit(i)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left" aria-expanded={isOpen}>
                <span className="min-w-0">
                  <span className="block truncate text-[16px] font-bold text-[var(--navy)]">{i.name}</span>
                  <span className="block text-[12.5px] text-[var(--slate)]">{i.category} · {isWeightMode(i.container) ? `${i.container} · ${kgPer(i)} kg pièce` : `${i.upc} u/colis${i.grammage > 0 && !isIncomplete(i) ? ` · ${i.grammage} g l'unité` : ""}`}</span>
                  <span className="mt-1 flex flex-wrap gap-1.5">
                    {dateIso ? <span className={`rounded-[40px] px-2 py-0.5 text-[11px] font-bold ${dateCls}`}>{dateKind} {fmtDate(dateIso)}</span> : <span className="rounded-[40px] bg-[var(--track)] px-2 py-0.5 text-[11px] font-bold text-[var(--slate)]">pas de date</span>}
                    {isIncomplete(i) && <span className="rounded-[40px] bg-[var(--warn-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--warn)]">à compléter</span>}
                  </span>
                </span>
                <span className="flex-none text-right">
                  <span className="block font-display text-[22px] font-black text-[var(--navy)]">{i.colis}</span>
                  <span className="block text-[11.5px] text-[var(--slate)]">{containerName(i.container, i.colis)} · {r2(i.kg)} kg</span>
                </span>
              </button>
              {isOpen && (
                <div className="flex flex-col gap-3 border-t border-[var(--border)] px-4 pt-3 pb-4">
                  <div>
                    <span className={label}>Contenant</span>
                    <select className={field} value={form.container} onChange={(e) => setForm({ ...form, container: e.target.value, gram: "", upc: isWeightMode(e.target.value) ? "1" : "" })}>{CONTAINERS.map((c) => <option key={c}>{c}</option>)}</select>
                  </div>
                  {formByWeight ? (
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <span className={label}>Nombre de {containerName(form.container)}</span>
                        <input inputMode="numeric" className={`${field} !px-2 text-center`} value={form.colis} onChange={(e) => setForm({ ...form, colis: e.target.value })} placeholder="2" />
                      </div>
                      <div>
                        <span className={label}>Poids total par {containerName(form.container, 1)} (kg)</span>
                        <input inputMode="decimal" className={`${field} !px-2 text-center`} value={form.gram} onChange={(e) => setForm({ ...form, gram: e.target.value })} placeholder="450" />
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-2.5">
                      <div>
                        <span className={label}>Poids d&apos;une unité (g)</span>
                        <input inputMode="decimal" className={`${field} !px-2 text-center`} value={form.gram} onChange={(e) => setForm({ ...form, gram: e.target.value })} placeholder="500" />
                      </div>
                      <div>
                        <span className={label}>Unités par colis</span>
                        <input inputMode="numeric" className={`${field} !px-2 text-center`} value={form.upc} onChange={(e) => setForm({ ...form, upc: e.target.value })} placeholder="12" />
                      </div>
                      <div>
                        <span className={label}>Nombre de colis</span>
                        <input inputMode="numeric" className={`${field} !px-2 text-center`} value={form.colis} onChange={(e) => setForm({ ...form, colis: e.target.value })} placeholder="10" />
                      </div>
                    </div>
                  )}
                  <div>
                    <span className={label}>Date limite *</span>
                    <div className="mb-2 flex gap-2" role="radiogroup" aria-label="Type de date">
                      {(["dlc", "ddm"] as const).map((k) => (
                        <button key={k} type="button" role="radio" aria-checked={form.kind === k} onClick={() => setForm({ ...form, kind: k })} className={`h-[44px] flex-1 rounded-2xl border-2 text-[14px] font-bold ${form.kind === k ? "border-[var(--navy-deep)] bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "border-[var(--border)] text-[var(--slate)]"}`}>
                          {k === "dlc" ? "DLC (à consommer jusqu'au)" : "DDM (à consommer de préférence avant)"}
                        </button>
                      ))}
                    </div>
                    <input type="date" className={field} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                  </div>
                  {formKg > 0 && (
                    <div className="rounded-xl bg-[var(--input-bg)] px-3.5 py-2.5 text-[13px] text-[var(--navy)]">
                      Total : <strong>{formKg} kg</strong> ({formByWeight ? `${form.colis} × ${gNum} kg` : `${form.colis} × ${form.upc} × ${gNum} g`}){diff > 0.05 ? <span className="mt-0.5 block font-semibold text-[var(--warn)]">Avant : {r2(i.kg)} kg. Vérifiez les chiffres.</span> : null}
                    </div>
                  )}
                  {editMsg && <div className="rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[13px] font-semibold text-[var(--critical)]">{editMsg}</div>}
                  <div className="flex gap-2.5">
                    <button type="button" onClick={() => setEditId(null)} className="h-[52px] flex-1 rounded-2xl border-2 border-[var(--border)] text-[15px] font-bold text-[var(--slate)]">Fermer</button>
                    <button type="button" disabled={editBusy} onClick={() => saveEdit(i)} className="h-[52px] flex-[2] rounded-2xl bg-[var(--good)] font-display text-[16px] font-bold text-white disabled:opacity-50">{editBusy ? "Enregistrement…" : "Enregistrer"}</button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
