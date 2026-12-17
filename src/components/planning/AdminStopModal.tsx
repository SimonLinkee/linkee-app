"use client";

import { trancheOptions } from "@/lib/tranches";
import { STOCK_CATEGORIES } from "@/lib/stats";
import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { uploadPrivatePhoto } from "@/lib/photos";
import { BAREME_SELECT, CAT_KEYS, CAT_LABELS, SUBCAT_SELECT, UNIT_LABEL, isBaremSub, itemValue, kgFromQuantity, mergeBareme, subMap, type Bareme, type SubCat } from "@/lib/stats";

export type AdminStop = { id: string; name: string; kind: string; partnerId: string | null; cat: string; stockIn?: boolean };
export type AdminStopSaved = { status: "collecte" | "annule" | "todo"; photoPaths: string[] };

type Row = { denree: string; sub: string; qty: string; note?: string };
type StockItem = { id: string; name: string; category: string | null; colis: number; upc: number; grammage: number | string };
type DropItem = { key: string; sourceId: string; from: string; denree: string | null; name: string | null; kg: number };

const fieldCls = "w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
const labelCls = "mb-1 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase";
const PICKUP = ["partner", "exceptionnel", "demande_client"];

/** Lets the Superadmin do what the logisticien does: mark a stop collected/delivered (goods, weights), cancelled (reason) — and change it afterwards, or put it back to "to do". */
export default function AdminStopModal({ stop, cityId, date, current = "todo", mode = "status", onClose, onSaved }: { stop: AdminStop; cityId: string; date: string; current?: string; mode?: "status" | "data"; onClose: () => void; onSaved: (r: AdminStopSaved) => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [pick, setPick] = useState<"collecte" | "annule" | "todo">(mode === "data" ? "collecte" : current === "annule" ? "annule" : current === "collecte" && stop.kind === "stock" && !stop.stockIn ? "todo" : "collecte");
  const [existingPhotos, setExistingPhotos] = useState<string[]>([]);
  const alreadyDone = current === "collecte";
  const [rows, setRows] = useState<Row[]>([{ denree: "", sub: "", qty: "" }]);
  const [subs, setSubs] = useState<SubCat[]>([]);
  const [valueOverride, setValueOverride] = useState(""); // valeur du don saisie à la main ("" = calcul automatique)
  const [blMode, setBlMode] = useState(false); // partenaire en mode « BL / Valeur » : la valeur se saisit ici (ou vient d'un BL relié), pas de calcul par la grille
  const [stock, setStock] = useState<StockItem[]>([]);
  const [stockCounts, setStockCounts] = useState<Record<string, number>>({});
  const [drops, setDrops] = useState<DropItem[]>([]);
  const [dropChecked, setDropChecked] = useState<Set<string>>(new Set());
  const [dropQty, setDropQty] = useState<Record<string, string>>({}); // kg déposés par ligne cochée (vide = tout ce qui reste)
  const [dropName, setDropName] = useState<Record<string, string>>({}); // dépose au stock : nom précis du produit en texte libre (vide = nom de la denrée)
  const [usedElsewhere, setUsedElsewhere] = useState<Record<string, number>>({}); // kg déjà laissés ailleurs, par ligne collectée
  const [motif, setMotif] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const isPickup = PICKUP.includes(stop.kind);
  const stockIn = stop.kind === "stock" && !!stop.stockIn; // dépose au stock : les produits déposés créent des lignes de stock
  const isOut = stop.kind === "stock" && !stop.stockIn; // prise au stock
  const [movementId, setMovementId] = useState<string | null>(null); // entrée de stock créée par cette dépose

  useEffect(() => {
    (async () => {
      // what is already recorded on this stop (when it is edited after the fact)
      const cur = await supabase.from("collectes").select("motif,photo_paths,collecte_items!collecte_id(denree,name,kg,subcategory_id,quantity,unit,source_collecte_id,value_snapshot)").eq("id", stop.id).maybeSingle();
      const rec = cur.data as unknown as { motif: string | null; photo_paths: string[] | null; collecte_items: { denree: string | null; name: string | null; kg: number | string; subcategory_id: string | null; quantity: number | string | null; unit: string | null; source_collecte_id: string | null; value_snapshot: number | string | null }[] | null } | null;
      const existing = rec?.collecte_items ?? [];
      setExistingPhotos(rec?.photo_paths ?? []);
      if (current === "annule" && rec?.motif) setMotif(rec.motif);
      if (isPickup) {
        // mode de valorisation du partenaire + valeur déjà enregistrée sur la collecte (saisie ou venue d'un BL) — tolère l'absence de la migration 113
        const [pm, dv] = await Promise.all([
          stop.partnerId ? supabase.from("partners").select("valuation_mode").eq("id", stop.partnerId).maybeSingle() : Promise.resolve({ data: null }),
          supabase.from("collectes").select("don_value").eq("id", stop.id).maybeSingle(),
        ]);
        const isBl = (pm.data as { valuation_mode?: string } | null)?.valuation_mode === "bl";
        setBlMode(isBl);
        const dvv = (dv.data as { don_value?: number | string | null } | null)?.don_value;
        if (dvv != null && Number(dvv) >= 0 && current === "collecte") setValueOverride(String(Math.round(Number(dvv) * 100) / 100));
      }
      if (current === "collecte" && isPickup && existing.length) {
        setRows(existing.map((it) => ({ denree: it.denree ?? "", note: it.denree === "Autres" ? it.name ?? "" : "", sub: it.subcategory_id ?? "", qty: it.subcategory_id && it.quantity != null ? String(it.quantity) : String(Number(it.kg)) })));
      }
      if (isPickup && stop.partnerId) {
        // sous-catégories propres au partenaire + celles du barème de sa catégorie (ex. Boulangerie → Baguettes, Viennoiseries…)
        const [own, bar] = await Promise.all([
          supabase.from("partner_subcategories").select(SUBCAT_SELECT).eq("partner_id", stop.partnerId).order("name"),
          supabase.from("category_baremes").select(BAREME_SELECT).eq("partner_category", stop.cat),
        ]);
        const num = <T extends { unit_price: number | null; unit_weight_kg: number | null }>(s: T): T => ({ ...s, unit_price: s.unit_price == null ? null : Number(s.unit_price), unit_weight_kg: s.unit_weight_kg == null ? null : Number(s.unit_weight_kg) });
        const merged = mergeBareme(stop.cat, ((bar.data ?? []) as unknown as Bareme[]).map(num), ((own.data ?? []) as unknown as SubCat[]).map(num));
        setSubs(merged);
        // une valeur déjà enregistrée qui diffère du calcul automatique a été saisie à la main : on la réaffiche telle quelle
        if (current === "collecte" && existing.length && existing.every((it) => it.value_snapshot != null)) {
          const saved = existing.reduce((s, it) => s + Number(it.value_snapshot), 0);
          const auto = existing.reduce((s, it) => s + itemValue({ kg: it.kg, subcategory_id: it.subcategory_id, quantity: it.quantity }, subMap(merged)).value, 0);
          if (Math.abs(saved - auto) > 0.01) setValueOverride(String(Math.round(saved * 100) / 100));
        }
      }
      // le partenaire a déclaré son don depuis son lien : poids et valeur totale pré-remplis (à revalider ou corriger)
      if (isPickup && current !== "collecte") {
        let dec = await supabase.from("partner_declarations").select("items,value").eq("collecte_id", stop.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (dec.error) dec = (await supabase.from("partner_declarations").select("items").eq("collecte_id", stop.id).order("created_at", { ascending: false }).limit(1).maybeSingle()) as typeof dec; // avant la migration 089
        const d = dec.data as { items?: { denree: string; kg: number }[] | null; value?: number | string | null } | null;
        if (d?.items?.length) setRows(d.items.map((i) => ({ denree: i.denree, note: "", sub: "", qty: String(i.kg) })));
        if (d?.value && Number(d.value) > 0) setValueOverride(String(Math.round(Number(d.value) * 100) / 100));
      }
      if (stockIn) {
        const mv = await supabase.from("collectes").select("stock_movement_id").eq("id", stop.id).maybeSingle();
        setMovementId((mv.data as { stock_movement_id: string | null } | null)?.stock_movement_id ?? null);
      }
      if (isOut) {
        const [st, planned] = await Promise.all([
          supabase.from("stock_items").select("id,name,category,colis,upc,grammage").eq("city_id", cityId).gt("colis", 0).order("name"),
          supabase.from("collectes").select("planned_items").eq("id", stop.id).maybeSingle(),
        ]);
        setStock((st.data ?? []) as StockItem[]);
        const pl = (planned.data?.planned_items ?? []) as { id: string; colis: number }[];
        setStockCounts(Object.fromEntries(pl.map((p) => [p.id, p.colis])));
      }
      if (stop.kind === "dropoff" || stockIn) {
        const { data } = await supabase
          .from("collectes")
          .select("id,label,kind,stock_direction,partners(name),beneficiaries(name),collecte_items!collecte_id(id,denree,name,kg)")
          .eq("city_id", cityId)
          .eq("scheduled_date", date)
          .eq("status", "collecte")
          .eq("source", "planning")
          .in("kind", ["partner", "exceptionnel", "demande_client", "stock"]);
        const list: DropItem[] = [];
        for (const c of (data ?? []) as unknown as { id: string; label: string | null; kind: string; stock_direction: string | null; partners: { name: string } | { name: string }[] | null; beneficiaries: { name: string } | { name: string }[] | null; collecte_items: { id: string; denree: string | null; name: string | null; kg: number | string }[] | null }[]) {
          if (c.kind === "stock" && c.stock_direction === "entree") continue; // ce qui a déjà été déposé au stock ne se redépose pas
          const p = Array.isArray(c.partners) ? c.partners[0] : c.partners;
          const b = Array.isArray(c.beneficiaries) ? c.beneficiaries[0] : c.beneficiaries;
          for (const it of c.collecte_items ?? []) list.push({ key: it.id, sourceId: c.id, from: p?.name ?? b?.name ?? c.label ?? "Point", denree: it.denree, name: it.name, kg: Number(it.kg) });
        }
        setDrops(list);
        // ce qui a déjà été laissé AILLEURS (autres déposes du jour) : un produit peut être déposé en plusieurs fois
        const used: Record<string, number> = {};
        if (list.length) {
          const other = await supabase.from("collecte_items").select("collecte_id,denree,name,kg,source_collecte_id").in("source_collecte_id", Array.from(new Set(list.map((d) => d.sourceId)))).neq("collecte_id", stop.id);
          for (const o of (other.data ?? []) as { denree: string | null; name: string | null; kg: number | string; source_collecte_id: string }[]) {
            const line = list.find((d) => d.sourceId === o.source_collecte_id && d.denree === o.denree && d.name === o.name);
            if (line) used[line.key] = (used[line.key] ?? 0) + Number(o.kg);
          }
        }
        setUsedElsewhere(used);
        if (current === "collecte" && existing.length) {
          const same = (d: DropItem, it: (typeof existing)[number]) => d.sourceId === it.source_collecte_id && d.denree === it.denree && d.name === it.name;
          const mine = list.filter((d) => existing.some((it) => same(d, it)));
          setDropChecked(new Set(mine.map((d) => d.key)));
          setDropQty(Object.fromEntries(mine.map((d) => [d.key, String(Number(existing.find((it) => same(d, it))!.kg))])));
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const subFor = (r: Row) => subs.find((s) => s.id === r.sub);
  function rowKg(r: Row): number | null {
    const q = parseFloat(r.qty.replace(",", "."));
    if (!Number.isFinite(q) || q <= 0) return null;
    const s = subFor(r);
    return s ? kgFromQuantity(q, s.unit, s.unit_weight_kg) : q;
  }
  const patchRow = (i: number, p: Partial<Row>) => setRows((prev) => prev.map((r, k) => (k === i ? { ...r, ...p } : r)));

  async function save() {
    setErr("");
    setBusy(true);
    try {
      if (pick === "todo") {
        if (alreadyDone && !window.confirm(stockIn ? "Remettre cet arrêt « à faire » ? Les poids saisis seront effacés et les lignes ajoutées au stock seront retirées." : "Remettre cet arrêt « à faire » ? Les poids déjà saisis seront effacés.")) {
          setBusy(false);
          return;
        }
        if (alreadyDone && stockIn && movementId) {
          const undo = await supabase.rpc("undo_stock_movement", { p_id: movementId });
          if (undo.error) throw new Error("Stock non retiré : " + undo.error.message);
        }
        const wipe = await supabase.from("collecte_items").delete().eq("collecte_id", stop.id);
        if (wipe.error) throw new Error(wipe.error.message);
        const { error } = await supabase.from("collectes").update({ status: "todo", motif: null, done_at: null, logisticien_id: null }).eq("id", stop.id);
        if (error) throw new Error(error.message);
        onSaved({ status: "todo", photoPaths: existingPhotos });
        return;
      }
      if (pick === "annule") {
        if (!motif.trim()) throw new Error("Le motif d'annulation est obligatoire.");
        if (alreadyDone && stockIn && movementId) {
          const undo = await supabase.rpc("undo_stock_movement", { p_id: movementId });
          if (undo.error) throw new Error("Stock non retiré : " + undo.error.message);
        }
        if (alreadyDone) await supabase.from("collecte_items").delete().eq("collecte_id", stop.id);
        const { error } = await supabase.from("collectes").update({ status: "annule", motif: motif.trim(), done_at: new Date().toISOString() }).eq("id", stop.id);
        if (error) throw new Error(error.message);
        onSaved({ status: "annule", photoPaths: existingPhotos });
        return;
      }
      let newMovementId: string | null = null;
      let items: { denree: string | null; name: string | null; kg: number; subcategory_id?: string | null; quantity?: number | null; unit?: string | null; source_collecte_id?: string | null; value_snapshot?: number }[] = [];
      if (stop.kind === "dechetterie" || stop.kind === "mission") {
        items = [];
      } else if (isOut) {
        const taken = stock.filter((it) => (stockCounts[it.id] ?? 0) > 0);
        if (taken.length < 1) throw new Error("Indique au moins un produit pris en stock (nombre de colis).");
        const take = await supabase.rpc("take_stock", { p_items: taken.map((it) => ({ id: it.id, colis: stockCounts[it.id] })), p_destination: `Tournée du ${date}`, p_day: date, p_time: null });
        if (take.error) throw new Error("Stock non mis à jour : " + take.error.message);
        items = taken.map((it) => ({ denree: it.category || null, name: it.name, kg: Math.round(((stockCounts[it.id] ?? 0) * it.upc * Number(it.grammage)) / 10) / 100 }));
      } else if (stop.kind === "dropoff" || stockIn) {
        const chosen = drops.filter((d) => dropChecked.has(d.key));
        if (chosen.length < 1) throw new Error("Coche au moins un produit déposé ici.");
        items = chosen.map((d) => {
          const rem = Math.max(0, Math.round((d.kg - (usedElsewhere[d.key] ?? 0)) * 100) / 100);
          const raw = dropQty[d.key];
          const q = raw === undefined || raw === "" ? rem : parseFloat(raw.replace(",", "."));
          if (!(q > 0)) throw new Error(`Indique combien de kg de « ${d.name ?? d.denree} » sont déposés ici.`);
          if (q > rem + 0.001) throw new Error(`Il ne reste que ${rem} kg de « ${d.name ?? d.denree} » à déposer.`);
          return { denree: d.denree, name: d.name, kg: Math.round(q * 100) / 100, source_collecte_id: d.sourceId };
        });
        if (stockIn) {
          // dépose au stock : l'ancienne entrée (si on corrige après coup) est retirée, puis une ligne de stock est créée par produit déposé
          if (movementId) {
            const undo = await supabase.rpc("undo_stock_movement", { p_id: movementId });
            if (undo.error) throw new Error("Stock non corrigé : " + undo.error.message);
            setMovementId(null);
          }
          const add = await supabase.rpc("add_stock", {
            p_city: cityId,
            p_items: chosen.map((d, k) => ({ name: dropName[d.key]?.trim() || d.name || d.denree || "Produit déposé", category: d.denree && STOCK_CATEGORIES.includes(d.denree) ? d.denree : null, kg: items[k].kg, provenance: d.from })), // la quantité réellement déposée (dépose partielle)
            p_source: `Dépose du ${date}`,
            p_day: date,
          });
          if (add.error) throw new Error("Stock non mis à jour : " + add.error.message);
          newMovementId = (add.data as { movement_id: string }).movement_id;
        }
      } else {
        const filled = rows.filter((r) => r.denree || r.qty);
        if (filled.length < 1 || filled.some((r) => !r.denree || rowKg(r) == null)) {
          const bad = filled.find((r) => r.sub && subFor(r)?.unit === "unite" && !subFor(r)?.unit_weight_kg);
          throw new Error(bad ? "Le poids d'une unité manque pour cette sous-catégorie (onglet Valorisation RSE de la fiche)." : "Pour chaque ligne, choisis la denrée ET indique la quantité.");
        }
        items = filled.map((r) => {
          const s = subFor(r);
          const quantity = parseFloat(r.qty.replace(",", "."));
          const barem = isBaremSub(s?.id);
          return {
            denree: r.denree, name: r.denree === "Autres" && r.note?.trim() ? r.note.trim() : null, kg: rowKg(r)!, subcategory_id: barem ? null : (s?.id ?? null), quantity, unit: s?.unit ?? "kg",
            ...(barem ? { value_snapshot: Math.round(itemValue({ kg: rowKg(r)!, subcategory_id: s!.id, quantity }, subMap(subs)).value * 100) / 100 } : {}),
          };
        });
        // valeur saisie à la main : répartie sur les lignes au prorata de leur valeur calculée (ou de leur poids)
        if (!blMode && valueOverride.trim() !== "") {
          const manual = parseFloat(valueOverride.replace(",", "."));
          if (!Number.isFinite(manual) || manual < 0) throw new Error("La valeur du don saisie n'est pas un montant valide.");
          const weights = filled.map((r) => itemValue({ kg: rowKg(r)!, subcategory_id: r.sub || null, quantity: parseFloat(r.qty.replace(",", ".")) }, subMap(subs)).value);
          const base = weights.reduce((s, w) => s + w, 0) > 0 ? weights : items.map((it) => it.kg);
          const sum = base.reduce((s, w) => s + w, 0) || 1;
          let left = Math.round(manual * 100);
          items = items.map((it, k) => {
            const cents = k === items.length - 1 ? left : Math.round((manual * 100 * base[k]) / sum);
            left -= cents;
            return { ...it, value_snapshot: cents / 100 };
          });
        }
      }
      const photoPaths: string[] = [...existingPhotos];
      for (const f of files) photoPaths.push(await uploadPrivatePhoto(supabase, `${cityId}/${stop.id}`, f));
      const blValue = blMode && isPickup ? (valueOverride.trim() !== "" && Number.isFinite(parseFloat(valueOverride.replace(",", "."))) ? Math.round(parseFloat(valueOverride.replace(",", ".")) * 100) / 100 : null) : undefined;
      if (blValue != null && blValue < 0) throw new Error("La valeur du don saisie n'est pas un montant valide.");
      const { error } = await supabase.from("collectes").update({ status: "collecte", motif: null, ...(blValue !== undefined ? { don_value: blValue } : {}), photos_count: photoPaths.length, photo_paths: photoPaths, done_at: new Date().toISOString(), ...(newMovementId ? { stock_movement_id: newMovementId } : {}) }).eq("id", stop.id);
      if (error) {
        if (newMovementId) await supabase.rpc("undo_stock_movement", { p_id: newMovementId }); // pas de ligne de stock sans arrêt validé
        throw new Error(error.message);
      }
      if (alreadyDone) await supabase.from("collecte_items").delete().eq("collecte_id", stop.id); // replaced by the corrected lines
      const ins = await supabase.from("collecte_items").insert(items.map((it) => ({ collecte_id: stop.id, ...it })));
      if (ins.error) throw new Error("Poids non enregistrés : " + ins.error.message);
      onSaved({ status: "collecte", photoPaths });
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  const total = rows.reduce((s, r) => s + (rowKg(r) ?? 0), 0);
  const subsById = subMap(subs);
  const donValue = rows.reduce((s, r) => {
    const kg = rowKg(r);
    return kg == null ? s : s + itemValue({ kg, subcategory_id: r.sub || null, quantity: parseFloat(r.qty.replace(",", ".")) }, subsById).value;
  }, 0);
  const fmtEur = (n: number) => n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
  const okLabel = stop.kind === "stock" ? (stockIn ? "Déposé" : "Pris") : stop.kind === "dropoff" ? "Déposé" : stop.kind === "dechetterie" ? "Passage confirmé" : stop.kind === "mission" ? "Fait" : "Collecté";

  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/45 p-4" onClick={onClose}>
      <div className="max-h-[92vh] w-full max-w-[560px] overflow-y-auto rounded-[20px] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h3 className="font-display text-[20px] font-black text-[var(--navy)]">{stop.name}</h3>
            <p className="text-[12px] text-[var(--slate)]">{stop.cat} · {mode === "data" ? "compléter les infos à la place du logisticien — le statut passe à « Réalisée » ensuite" : "changer le statut de l&apos;arrêt"}</p>
          </div>
          <button type="button" onClick={onClose} className="flex h-8 w-8 flex-none items-center justify-center rounded-full border-[1.5px] border-[var(--border)] text-[var(--slate)]" aria-label="Fermer">×</button>
        </div>

        <div className={`mb-3.5 flex gap-2.5 ${mode === "data" ? "hidden" : ""}`}>
          {!(isOut && alreadyDone) && <button type="button" onClick={() => setPick("collecte")} className={`flex-1 rounded-2xl border-2 px-2 py-2.5 font-display text-[14px] font-bold ${pick === "collecte" ? "border-[var(--good)] bg-[var(--good-bg)] text-[var(--good)]" : "border-[var(--border)] text-[var(--navy)]"}`}>{okLabel}</button>}
          <button type="button" onClick={() => setPick("annule")} className={`flex-1 rounded-2xl border-2 px-2 py-2.5 font-display text-[14px] font-bold ${pick === "annule" ? "border-[var(--critical)] bg-[var(--critical-bg)] text-[var(--critical)]" : "border-[var(--border)] text-[var(--navy)]"}`}>Annulé</button>
          {current !== "todo" && <button type="button" onClick={() => setPick("todo")} className={`flex-1 rounded-2xl border-2 px-2 py-2.5 font-display text-[14px] font-bold ${pick === "todo" ? "border-[var(--navy-deep)] bg-[var(--track)] text-[var(--navy)]" : "border-[var(--border)] text-[var(--navy)]"}`}>À faire</button>}
        </div>

        {pick === "todo" ? (
          <p className="rounded-xl bg-[var(--input-bg)] px-3.5 py-3 text-[13px] leading-[1.5] text-[var(--slate)]">
            L&apos;arrêt redevient « à faire » : le logisticien pourra le refaire dans Ma Journée. Les poids saisis sont effacés.
            {isOut && alreadyDone ? " Le stock déjà retiré n'est pas remis automatiquement : corrige-le dans Stock si besoin." : ""}
            {stockIn && alreadyDone ? " Les lignes ajoutées au stock par cette dépose sont retirées (refusé si une partie est déjà ressortie)." : ""}
          </p>
        ) : pick === "annule" ? (
          <div>
            {isOut && alreadyDone && <p className="mb-2 text-[12px] text-[var(--slate)]">Le stock déjà retiré n'est pas remis automatiquement : corrige-le dans Stock si besoin.</p>}
            {stockIn && alreadyDone && <p className="mb-2 text-[12px] text-[var(--slate)]">Les lignes ajoutées au stock par cette dépose sont retirées (refusé si une partie est déjà ressortie).</p>}
            <label className={labelCls}>Motif de l&apos;annulation</label>
            <textarea value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Ex : commerce fermé, personne sur place…" className={`${fieldCls} min-h-[84px] resize-y`} />
          </div>
        ) : isOut ? (
          <div className="flex flex-col gap-2">
            <label className={labelCls}>Produits du stock — nombre de colis pris</label>
            {stock.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Le stock est vide.</p>}
            {stock.map((it) => (
              <div key={it.id} className="flex items-center gap-2.5 rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2">
                <span className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--navy)]">{it.name}</div>
                  <div className="text-[11px] text-[var(--slate)]">{it.colis} colis dispo · {it.upc} u/colis</div>
                </span>
                <input type="number" min={0} max={it.colis} value={stockCounts[it.id] ?? 0} onChange={(e) => setStockCounts((p) => ({ ...p, [it.id]: Math.min(it.colis, Math.max(0, parseInt(e.target.value, 10) || 0)) }))} className="w-16 rounded-lg border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2 py-1.5 text-center text-[13px] font-bold text-[var(--navy)]" />
              </div>
            ))}
          </div>
        ) : stop.kind === "dropoff" || stockIn ? (
          <div className="flex flex-col gap-2">
            <label className={labelCls}>{stockIn ? "Produits déposés au stock (collectés ce jour)" : "Produits laissés ici (collectés ce jour)"}</label>
            {drops.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucune collecte réalisée ce jour pour l&apos;instant.</p>}
            {drops.map((d) => {
              const rem = Math.max(0, Math.round((d.kg - (usedElsewhere[d.key] ?? 0)) * 100) / 100);
              const on = dropChecked.has(d.key);
              return (
                <div key={d.key} className={`rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--navy)] ${rem <= 0 && !on ? "opacity-50" : ""}`}>
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <input type="checkbox" disabled={rem <= 0 && !on} checked={on} onChange={() => setDropChecked((p) => { const n = new Set(p); if (n.has(d.key)) n.delete(d.key); else n.add(d.key); return n; })} className="h-4 w-4 accent-[var(--dropoff)]" />
                    <span className="flex-1">{d.name ?? d.denree} <span className="font-normal text-[var(--slate)]">({d.from})</span></span>
                    <span className="tabular-nums text-[var(--slate)]">{rem > 0 ? `${rem} kg` : "déjà déposé"}</span>
                  </label>
                  {on && (
                    <div className="mt-2 flex items-center gap-2 pl-6">
                      <span className="text-[12px] font-semibold text-[var(--slate)]">Quantité déposée ici</span>
                      <select value={dropQty[d.key] ?? String(rem)} onChange={(e) => setDropQty((p) => ({ ...p, [d.key]: e.target.value }))} className={`${fieldCls} !w-[110px]`}>
                        {Array.from(new Set([...trancheOptions(rem), ...(Number.isFinite(parseFloat(dropQty[d.key] ?? "")) ? [parseFloat(dropQty[d.key])] : [])])).sort((x, y) => x - y).map((q) => (
                          <option key={q} value={String(q)}>{String(q).replace(".", ",")} kg</option>
                        ))}
                      </select>
                      <span className="text-[12px] font-semibold text-[var(--slate)]">par tranches de 5 kg (reste {rem} kg)</span>
                    </div>
                  )}
                  {on && stockIn && (
                    <div className="mt-2 flex items-center gap-2 pl-6">
                      <span className="flex-none text-[12px] font-semibold text-[var(--slate)]">Nom du produit en stock</span>
                      <input value={dropName[d.key] ?? ""} onChange={(e) => setDropName((p) => ({ ...p, [d.key]: e.target.value }))} placeholder={`${d.name ?? d.denree ?? "Produit"} (précisez : « Tomates cerises », « Riz basmati 5 kg »…)`} maxLength={80} className={fieldCls} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : stop.kind === "mission" ? (
          <p className="rounded-xl bg-[var(--input-bg)] px-3.5 py-3 text-[13px] leading-[1.5] text-[var(--slate)]">Rien à saisir — marque simplement la mission comme faite.</p>
        ) : stop.kind === "dechetterie" ? (
          <p className="rounded-xl bg-[var(--input-bg)] px-3.5 py-3 text-[13px] leading-[1.5] text-[var(--slate)]">Rien à saisir — confirme juste que le passage à la déchetterie a bien eu lieu (photo facultative ci-dessous).</p>
        ) : (
          <div>
            <div className="flex flex-col gap-2.5">
              {rows.map((r, i) => {
                const s = subFor(r);
                const catSubs = subs.filter((x) => x.category === r.denree);
                const kg = rowKg(r);
                return (
                  <div key={i} className="rounded-2xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] p-3">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label className={labelCls}>Denrée</label>
                        <select className={fieldCls} value={r.denree} onChange={(e) => patchRow(i, { denree: e.target.value, sub: "" })}>
                          <option value="">Choisir…</option>
                          {CAT_KEYS.map((k) => <option key={k}>{CAT_LABELS[k]}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>Sous-catégorie</label>
                        <select className={fieldCls} value={r.sub} disabled={catSubs.length === 0} onChange={(e) => patchRow(i, { sub: e.target.value })}>
                          <option value="">{catSubs.length ? "Aucune" : "— (aucune définie)"}</option>
                          {catSubs.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        </select>
                      </div>
                    </div>
                    {r.denree === "Autres" && (
                      <div className="mt-2">
                        <label className={labelCls}>Précisez (champ libre)</label>
                        <input type="text" maxLength={80} value={r.note ?? ""} placeholder="Ex : produits d'hygiène, vaisselle…" onChange={(e) => patchRow(i, { note: e.target.value })} className={fieldCls} />
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-2">
                      <input type="number" min={0} step="0.1" placeholder="0" value={r.qty} onChange={(e) => patchRow(i, { qty: e.target.value })} className={fieldCls} />
                      <span className="flex-none rounded-[10px] bg-[var(--track)] px-3 py-2 text-[13px] font-bold text-[var(--navy)]">{s ? UNIT_LABEL[s.unit] : "kg"}</span>
                      {s && s.unit !== "kg" && kg != null && kg > 0 && <span className="flex-none font-display text-[15px] font-black text-[var(--navy)]">= {Math.round(kg * 100) / 100} kg</span>}
                      {rows.length > 1 && <button type="button" onClick={() => setRows(rows.filter((_, k) => k !== i))} className="flex-none text-[12px] font-bold text-[var(--critical)]">Retirer</button>}
                    </div>
                    {s && s.unit !== "kg" && (
                      <p className={`mt-1.5 text-[11.5px] font-semibold ${s.unit === "unite" && !s.unit_weight_kg ? "text-[var(--critical)]" : "text-[var(--slate)]"}`}>
                        {s.unit === "unite" ? (s.unit_weight_kg ? `1 unité = ${s.unit_weight_kg} kg` : "Poids d'une unité non renseigné") : "1 litre = 1 kg"}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <button type="button" onClick={() => setRows([...rows, { denree: "", sub: "", qty: "" }])} className="mt-2.5 w-full rounded-2xl border-[1.5px] border-dashed border-[var(--turquoise)] px-3 py-2 text-[13px] font-bold text-[var(--navy)]">+ Ajouter une autre denrée</button>
            <div className="mt-2.5 flex items-center justify-between rounded-xl border-[1.5px] border-[#eb6834] bg-[#fdebd9] px-4 py-2">
              <span className="text-[12px] font-bold text-[#b3541a]">Poids total</span>
              <span className="font-display text-[18px] font-black text-[var(--navy)]">{Math.round(total * 10) / 10} kg</span>
            </div>
            <div className="mt-2 flex items-center justify-between gap-3 rounded-xl border-[1.5px] border-[var(--good)] bg-[var(--good-bg)] px-4 py-2.5">
              <div className="min-w-0">
                <div className="text-[12px] font-semibold text-[var(--navy)]">{blMode ? "Valeur du don (BL / Cerfa)" : "Valeur totale du don"}</div>
                <div className="text-[11px] text-[var(--slate)]">
                  {blMode ? (
                    "Valeur du BL ou déclarée par le partenaire — laisse vide si tu ne la connais pas encore (collecte « sans valeur »)"
                  ) : valueOverride.trim() !== "" ? (
                    <>
                      Saisie à la main · calcul auto : {fmtEur(donValue)} ·{" "}
                      <button type="button" onClick={() => setValueOverride("")} className="font-bold text-[var(--turquoise)] underline">revenir au calcul</button>
                    </>
                  ) : (
                    "Calcul automatique — modifiable"
                  )}
                </div>
              </div>
              <div className="relative w-[130px] flex-none">
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  aria-label="Valeur totale du don en euros"
                  value={blMode || valueOverride.trim() !== "" ? valueOverride : (Math.round(donValue * 100) / 100).toString()}
                  placeholder={blMode ? "—" : undefined}
                  onChange={(e) => setValueOverride(e.target.value)}
                  className="w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--card)] py-1.5 pr-7 pl-2.5 text-right font-display text-[18px] font-black text-[var(--navy)] tabular-nums outline-none focus:border-[var(--turquoise)]"
                />
                <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[13px] font-bold text-[var(--slate)]">€</span>
              </div>
            </div>
          </div>
        )}

        {pick === "collecte" && (
          <div className="mt-3.5">
            <label className={labelCls}>Photo (facultatif)</label>
            <input type="file" accept="image/*" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))} className="text-[12.5px]" />
            {files.length > 0 && <span className="ml-2 text-[12px] text-[var(--slate)]">{files.length} photo(s)</span>}
          </div>
        )}

        {err && <div className="mt-3 rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--critical)]">{err}</div>}
        <div className="mt-4 flex gap-2.5">
          <button type="button" disabled={busy} onClick={save} className={`rounded-[40px] px-5 py-2.5 font-display text-[14px] font-bold text-white disabled:opacity-60 ${pick === "annule" ? "bg-[var(--critical)]" : pick === "todo" ? "bg-[var(--navy-deep)]" : "bg-[var(--good)]"}`}>
            {busy ? "Enregistrement…" : pick === "annule" ? "Valider l'annulation" : pick === "todo" ? "Remettre à faire" : "Valider"}
          </button>
          <button type="button" onClick={onClose} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2.5 font-display text-[14px] font-bold text-[var(--slate)]">Fermer</button>
        </div>
      </div>
    </div>
  );
}
