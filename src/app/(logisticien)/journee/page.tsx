"use client";

import { stepTranche } from "@/lib/tranches";
import { STOCK_CATEGORIES } from "@/lib/stats";
import { windowOf } from "@/lib/timewin";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { compressImage, openPrivateFile, signedUrls, uploadPrivatePhoto, type TeamFile } from "@/lib/photos";
import { clearAllOffline, kvDel, kvGet, kvSet, outboxAdd, outboxList } from "@/lib/offline/idb";
import { flushOutbox, isNetworkError } from "@/lib/offline/sync";
import { loadCityTours, onlyMine, tourName as nameOfTour, toursOfDriver } from "@/lib/tournees";
import { tourColor } from "@/lib/tourStyle";
import { geocode } from "@/lib/geocode";
import { BAREME_SELECT, SUBCAT_SELECT, UNIT_LABEL, isBaremSub, itemValue, kgFromQuantity, mergeBareme, subMap, type Bareme, type SubCat } from "@/lib/stats";
import NotificationBell from "@/components/NotificationBell";
import RemonteesLink from "@/components/RemonteesLink";
import PhotoCircle from "@/components/PhotoCircle";
import { useMyPhoto } from "@/lib/profilePhoto";
import { PASSAGE_ITEMS, PassageBadges, PassageIcon, type Passage } from "@/components/PassageIcons";
import { IMPORTANCE_COLOR, ImportanceDots, deadlineInfo, type MissionStatus } from "@/components/MissionBits";
import dynamic from "next/dynamic";
import StockView from "@/components/logisticien/StockView";
import type { MapPoint } from "@/components/RouteMap";

const RouteMap = dynamic(() => import("@/components/RouteMap"), {
  ssr: false,
  loading: () => <div className="flex h-[300px] items-center justify-center text-[12.5px] text-[var(--slate)]">Chargement de la carte…</div>,
});

type Kind = "partner" | "dropoff" | "stock" | "exceptionnel" | "pause" | "dechetterie" | "mission";
type ResultItem = { denree?: string; name?: string; stockName?: string; kg: number; from?: string; sourceId?: string; stockId?: string; colis?: number; subcategoryId?: string; quantity?: number; unit?: string; valueSnapshot?: number };
type StopResult = { items?: ResultItem[]; totalKg?: number; photos?: number; photoPaths?: string[]; motif?: string; donValue?: number | null };
type ChecklistItem = { id: string; label: string };
// copie de la journée gardée sur le téléphone (mode hors ligne) : on peut rouvrir « Ma journée » sans réseau
type Snapshot = {
  savedAt: number;
  userId: string;
  cityId: string | null;
  firstName: string;
  depotAddr: string;
  stops: Stop[];
  checklist: ChecklistItem[];
  weekRows: WeekRow[];
  vehicle: { id: string; name: string; plate: string | null; rented: boolean } | null;
  myTour?: string | null;
  myTourNo?: number | null;
  dayState: "idle" | "running" | "closed";
  startedAt: string | null;
  endedAt: string | null;
};
type Rel = { name: string; category: string | null; address: string | null; fiche: Record<string, unknown> | null; photo_url?: string | null };
type DbItem = { denree: string | null; name: string | null; kg: number; source_collecte_id: string | null };
type DbStop = {
  id: string;
  partner_id: string | null;
  kind: string;
  label: string | null;
  comment: string | null;
  status: string;
  motif: string | null;
  photos_count: number;
  photo_paths: string[] | null;
  planned_items: { id: string; name: string; category: string; colis: number }[] | null;
  stock_direction: string | null;
  scheduled_time: string | null;
  duration_min?: number | null;
  sort_order?: number | null;
  partners: Rel | Rel[] | null;
  beneficiaries: Rel | Rel[] | null;
  collecte_items: DbItem[] | null;
};
type WeekRow = { scheduled_date: string; scheduled_time: string | null; status: string; label: string | null; comment?: string | null; team_note?: string | null; partners: { name: string; category: string | null } | { name: string; category: string | null }[] | null; beneficiaries: { name: string; category: string | null } | { name: string; category: string | null }[] | null };
type Stop = {
  id: string;
  time: string;
  name: string;
  cat: string;
  access: string[];
  status: "todo" | "collecte" | "annule";
  kind: Kind;
  address: string;
  partnerId?: string;
  accessDetails?: string;
  sitePhoto?: string;
  comment?: string;
  allowedTypes?: string[];
  presetItems?: { id: string; name: string; category: string; colis: number; upc: number; grammage: number }[];
  planned?: { id: string; name: string; colis: number }[]; // stock outflow planned by the admin (pick-up stop)
  stockIn?: boolean; // arrêt « Dépôt stock » = dépose au stock (les denrées déposées créent des lignes de stock)
  teamNote?: string | null; // commentaire d'équipe « à la volée » écrit depuis le Planning (migration 073)
  teamNoteAt?: string | null;
  teamFiles?: TeamFile[]; // fichiers joints par l'équipe depuis le Planning (migration 074)
  declared?: { items: { denree: string; kg: number; sub?: string; quantity?: number; name?: string }[]; note?: string | null; files: TeamFile[]; value?: number | null }; // don déclaré par le partenaire depuis son lien (migration 085) : pré-remplit la saisie
  passage?: Passage; // partner's "Checklist de passage" (key, isothermal boxes, containers rotation)
  phones: StopPhone[]; // numéros à appeler pour cet arrêt (contacts de la fiche) : un bouton « appeler » chacun
  duration?: number; // durée prévue sur place (min)
  sort?: number; // rang dans la tournée (collectes.sort_order)
  result?: StopResult;
};
type StopPhone = { label: string; tel: string };

const DENREE_OPTIONS = ["Secs", "Fruits et légumes", "Produits frais", "Plats préparés", "Boulangerie", "Bacs gastronomiques alimentaires", "Autres"];
const DEFAULT_DEPOT_ADDRESS = "110 Rue du Companet, 69140 Rillieux-la-Pape"; // used when the city has no depot address yet
const DECHETTERIE_NAME = "Déchetterie";
const DECHETTERIE_ADDRESS = "11 Av. du Dr Schweitzer, 69330 Meyzieu";

function one<T>(v: T | T[] | null | undefined): T | null {
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
}
const isoDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dbWeekday = (d: Date) => (d.getDay() === 0 ? 7 : d.getDay());
/** Numéros de la fiche d'un partenaire / d'une association : contacts (nom ou fonction + téléphone) et numéro principal, sans doublon. */
function stopPhones(fiche: { contacts?: { type?: string; nom?: string; tel?: string }[]; tel?: string }, mainLabel: string): StopPhone[] {
  const out: StopPhone[] = [];
  const seen = new Set<string>();
  const add = (label: string, raw: string | undefined) => {
    const tel = (raw ?? "").trim();
    const digits = tel.replace(/\D/g, "");
    if (digits.length < 6 || seen.has(digits)) return;
    seen.add(digits);
    out.push({ label: label.trim() || "Contact", tel });
  };
  for (const c of Array.isArray(fiche.contacts) ? fiche.contacts : []) add(c.nom || c.type || "Contact", c.tel);
  add(mainLabel, fiche.tel);
  return out.slice(0, 3);
}
/** Lien « tel: » : on garde les chiffres (et le + de tête) pour que le téléphone compose le bon numéro. */
const telHref = (tel: string) => "tel:" + tel.replace(/[^\d+]/g, "");
const ACCESS_KEY_MAP: Record<string, string> = { digicode: "digicode", quai: "quai", camion: "camion", etage: "ascenseur", horaire: "horaire" };



function rowToStop(r: DbStop, all: DbStop[], depotAddress: string): Stop {
  const rel = one(r.partners) ?? one(r.beneficiaries);
  const fiche = (rel?.fiche ?? {}) as { access?: Record<string, boolean>; accessNote?: string; denrees?: Record<string, boolean>; contacts?: { type?: string; nom?: string; tel?: string }[]; tel?: string };
  const kind: Kind = r.kind === "dropoff" ? "dropoff" : r.kind === "stock" ? "stock" : r.kind === "partner" ? "partner" : r.kind === "pause" ? "pause" : r.kind === "dechetterie" ? "dechetterie" : r.kind === "mission" ? "mission" : "exceptionnel";
  const items: ResultItem[] = (r.collecte_items ?? []).map((it) => {
    const src = it.source_collecte_id ? all.find((x) => x.id === it.source_collecte_id) : null;
    const srcRel = src ? (one(src.partners) ?? one(src.beneficiaries)) : null;
    return { denree: it.denree ?? undefined, name: it.name ?? undefined, kg: Number(it.kg), sourceId: it.source_collecte_id ?? undefined, from: srcRel?.name ?? src?.label ?? undefined };
  });
  const status = r.status === "collecte" ? "collecte" : r.status === "annule" ? "annule" : "todo";
  return {
    id: r.id,
    time: r.scheduled_time ? r.scheduled_time.slice(0, 5) : "",
    name: rel?.name ?? r.label ?? (r.kind === "dechetterie" ? DECHETTERIE_NAME : "Point de tournée"),
    cat: rel?.category ?? (r.kind === "stock" ? "Dépôt stock" : r.kind === "dechetterie" ? "Déchetterie" : ""),
    access: Object.entries(fiche.access ?? {}).filter(([, on]) => on).map(([k]) => ACCESS_KEY_MAP[k] ?? k),
    status,
    kind,
    address: rel?.address ?? (r.kind === "stock" ? depotAddress : r.kind === "dechetterie" ? DECHETTERIE_ADDRESS : ""),
    partnerId: r.partner_id ?? undefined,
    accessDetails: fiche.accessNote || undefined,
    planned: r.planned_items?.map((p) => ({ id: p.id, name: p.name, colis: p.colis })),
    stockIn: r.kind === "stock" && r.stock_direction === "entree",
    duration: r.duration_min ?? 10,
    sort: r.sort_order ?? 0,
    passage: ((one(r.partners)?.fiche ?? {}) as { passage?: Passage }).passage,
    phones: rel ? stopPhones(fiche, one(r.partners) ? "Partenaire" : "Association") : [],
    sitePhoto: one(r.partners)?.photo_url || undefined,
    comment: r.comment || undefined,
    allowedTypes: kind === "dropoff" && !r.partner_id ? Object.entries(fiche.denrees ?? {}).filter(([, on]) => on).map(([k]) => k) : undefined,
    result:
      status === "collecte"
        ? { items, totalKg: Math.round(items.reduce((s, it) => s + it.kg, 0) * 10) / 10, photos: r.photo_paths?.length || r.photos_count, photoPaths: r.photo_paths ?? [] }
        : status === "annule"
          ? { motif: r.motif ?? "" }
          : undefined,
  };
}

const TRUCK_SLOTS = [
  { key: "front", label: "Face avant" }, { key: "back", label: "Face arrière" }, { key: "left", label: "Côté gauche" },
  { key: "right", label: "Côté droit" }, { key: "cabin", label: "Intérieur cabine" }, { key: "hold", label: "Intérieur benne" },
];
// keys match the checks / revisions of the fleet sheet (Flotte)
const TRUCK_CHECKS = [
  { key: "huile", label: "Niveau d'huile moteur" },
  { key: "liquide", label: "Niveau de liquide de refroidissement" },
  { key: "pneus", label: "Pression des pneus" },
  { key: "laveglace", label: "Niveau de lave-glace" },
  { key: "eclairage", label: "Éclairage / clignotants" },
];
const TRUCK_REVISIONS = [
  { key: "rev1m", label: "Révision 1 mois (garage)" },
  { key: "rev3m", label: "Révision 3 mois (garage)" },
  { key: "karcher", label: "Grand nettoyage (Kärcher + aspirateur)" },
];
type Receipt = { id: string; amount: string; preview: string };

const ACCESS_LABELS: Record<string, string> = { digicode: "Digicode", quai: "Quai de livraison", camion: "Accès camion", ascenseur: "Ascenseur / étage", horaire: "Horaire strict" };
const ACCESS_PATHS: Record<string, ReactNode> = {
  camion: <><rect x="2" y="9" width="12" height="8" rx="1" /><path d="M14 12 H18 L21 15 V17 H14 Z" /><circle cx="6.5" cy="18.5" r="1.4" /><circle cx="18" cy="18.5" r="1.4" /></>,
  digicode: <><rect x="5" y="3" width="14" height="18" rx="2" /><circle cx="9" cy="8" r="1" /><circle cx="15" cy="8" r="1" /><circle cx="9" cy="13" r="1" /><circle cx="15" cy="13" r="1" /></>,
  quai: <><rect x="2" y="9" width="12" height="8" rx="1" /><path d="M14 12 H18 L21 15 V17 H14 Z" /><circle cx="6.5" cy="18.5" r="1.4" /><circle cx="18" cy="18.5" r="1.4" /></>,
  ascenseur: <><rect x="6" y="3" width="12" height="18" rx="1.5" /><path d="M10 8 L12 6 L14 8 M10 14 L12 16 L14 14" /></>,
  horaire: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5 V12 L15 14" /></>,
};
const CAT_PATHS: Record<string, ReactNode> = {
  Boulangerie: <><path d="M4 18 C 8 10, 14 7, 20 5" /><path d="M8 14.5 L6.5 13 M12 11.3 L10.5 9.8 M16 8.2 L14.5 6.7" /></>,
  Supermarché: <><path d="M3 4 H5 L7.5 15 H18 L20 7 H6.5" /><circle cx="9" cy="19" r="1.4" /><circle cx="17" cy="19" r="1.4" /></>,
  Traiteur: <><path d="M7 20 H17 V15 H7 Z" /><path d="M7 15 C5 15, 4 12.5, 6 11 C 6.3 8.8, 8.3 7.5, 10 8.3 C 10.8 6.6, 13.2 6.6, 14 8.3 C 15.7 7.5, 17.7 8.8, 18 11 C 20 12.5, 19 15, 17 15" /></>,
  Hôtel: <><path d="M3 19 V11 A2 2 0 0 1 5 9 H19 A2 2 0 0 1 21 11 V19" /><path d="M3 15 H21" /><rect x="5" y="10.5" width="5" height="2.8" rx="1" /></>,
  Grossiste: <><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><rect x="4" y="13" width="7" height="7" rx="1" /><rect x="13" y="13" width="7" height="7" rx="1" /></>,
  "Restauration rapide": <><path d="M6 8 H18 L16.5 20 H7.5 Z" /><path d="M9 8 V5 H15 V8" /></>,
  "Dépôt stock": <><rect x="4" y="3.5" width="16" height="17" rx="1.5" /><path d="M4 9.5 H20 M4 14.5 H20" /></>,
  "Association partenaire": <path d="M12 20 C 6 15.5, 3 12.3, 3 8.8 C 3 6.1, 5.1 4 7.7 4 C 9.4 4, 11 5, 12 6.5 C 13 5, 14.6 4, 16.3 4 C 18.9 4, 21 6.1, 21 8.8 C 21 12.3, 18 15.5, 12 20 Z" />,
  default: <><path d="M4 8 L8 4 H16 L20 8" /><rect x="4" y="8" width="16" height="11" rx="1.5" /><path d="M4 8 H20" /></>,
};

function Icon({ children, className = "h-3 w-3", sw = 1.8 }: { children: ReactNode; className?: string; sw?: number }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" className={className}>
      {children}
    </svg>
  );
}
const CameraIcon = ({ className = "h-[18px] w-[18px]" }: { className?: string }) => (
  <Icon className={className}>
    <path d="M4 8 L7 4 H17 L20 8" />
    <rect x="3" y="8" width="18" height="12" rx="2" />
    <circle cx="12" cy="14" r="3.2" />
  </Icon>
);
const CheckIcon = ({ className = "h-4 w-4" }: { className?: string }) => (
  <Icon className={className} sw={2}>
    <path d="M20 6 L9 17 L4 12" />
  </Icon>
);
const CloseIcon = ({ className = "h-4 w-4" }: { className?: string }) => (
  <Icon className={className} sw={2}>
    <path d="M6 6 L18 18 M18 6 L6 18" />
  </Icon>
);

const fieldCls = "w-full rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-[13px] py-[11px] text-sm font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
const thumbCls = "flex h-14 w-14 flex-none items-center justify-center rounded-xl bg-gradient-to-br from-[var(--turquoise)] to-[var(--navy-deep)] text-white";

function summary(s: Stop) {
  const r = s.result!;
  const photos = r.photos ?? 0;
  if (s.kind === "mission") return <><strong className="text-[var(--navy)]">Mission faite</strong>{photos > 0 ? ` · ${photos} photo(s)` : ""}</>;
  if (s.kind === "stock" && !s.stockIn) return <><strong className="text-[var(--navy)]">{r.totalKg} kg pris</strong> · {r.items!.length} item(s) : {r.items!.map((i) => i.name).join(", ")} · {photos} photo(s)</>;
  if (s.kind === "dropoff" || s.kind === "stock") return <><strong className="text-[var(--navy)]">{r.totalKg} kg déposés</strong> · {r.items!.map((i) => `${i.name ?? i.denree} (${i.from})`).join(", ")} · {photos} photo(s)</>;
  return <><strong className="text-[var(--navy)]">{r.totalKg} kg</strong> · {r.items!.length} item(s) ({r.items!.map((i) => i.denree).join(", ")}) · {photos} photo(s)</>;
}

/** A clearly delimited step of a form: numbered badge, title, short help text. */
function StepBlock({ n, title, sub, children }: { n: number; title: string; sub?: string; children: ReactNode }) {
  return (
    <section className="rounded-[18px] border-2 border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
      <div className="mb-3 flex items-start gap-2.5">
        <span className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-[var(--navy-deep)] font-display text-[14px] font-black text-[var(--panel-fg)]">{n}</span>
        <div className="min-w-0">
          <h4 className="font-display text-[16px] leading-tight font-extrabold text-[var(--navy)]">{title}</h4>
          {sub && <p className="mt-0.5 text-[11.5px] leading-[1.4] text-[var(--slate)]">{sub}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

/** Camera / gallery picker: thumbnails of the chosen photos + two big buttons (take a photo, or pick from the gallery). */
function PhotoField({ previews, busy, onPick }: { previews: (string | null)[]; busy: boolean; onPick: (file: File) => void }) {
  const tile = `flex min-h-[56px] flex-1 cursor-pointer items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed border-[var(--turquoise)] bg-[var(--input-bg)] px-3 py-3 text-center text-[14px] font-bold text-[var(--navy)] ${busy ? "opacity-50" : ""}`;
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    files.forEach((f) => onPick(f));
  };
  return (
    <div>
      {previews.length > 0 && (
        <div className="mb-2.5 flex flex-wrap gap-2">
          {previews.map((src, k) =>
            src ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={k} src={src} alt="" className="h-16 w-16 flex-none rounded-xl object-cover" />
            ) : (
              <span key={k} className="flex h-16 w-16 flex-none items-center justify-center rounded-xl bg-[var(--good-bg)] text-[var(--good)]" title="Photo déjà envoyée">
                <CheckIcon className="h-6 w-6" />
              </span>
            ),
          )}
        </div>
      )}
      {busy ? (
        <div className={tile}><span>Envoi de la photo…</span></div>
      ) : (
        <div className="flex gap-2.5">
          <label className={tile}>
            <CameraIcon className="h-6 w-6 flex-none text-[var(--turquoise)]" />
            <span>Appareil photo</span>
            <input type="file" accept="image/*" capture="environment" hidden onChange={pick} />
          </label>
          <label className={tile}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-6 w-6 flex-none text-[var(--turquoise)]" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="9" cy="9" r="1.6" /><path d="m21 15-5-5L5 21" />
            </svg>
            <span>Galerie</span>
            <input type="file" accept="image/*" multiple hidden onChange={pick} />
          </label>
        </div>
      )}
    </div>
  );
}

function StopPanel({ stops, index, subs, onDone, onUpload }: { stops: Stop[]; index: number; subs: SubCat[]; onDone: (r: StopResult, status: "collecte" | "annule") => void; onUpload: (stopId: string, file: File) => Promise<string | null> }) {
  const s = stops[index];
  const [pick, setPick] = useState<"collecte" | "annule" | null>(null);
  // partenaire en mode « BL / Valeur » : le logisticien peut saisir la valeur du don (s'il la connaît) ; sans réseau ou avant la migration 113, on ignore
  const [blMode, setBlMode] = useState(false);
  const [donValue, setDonValue] = useState("");
  useEffect(() => {
    if (!s.partnerId || s.kind !== "partner") return;
    let off = false;
    createClient().from("partners").select("valuation_mode").eq("id", s.partnerId).maybeSingle().then(({ data }) => {
      if (!off && (data as { valuation_mode?: string } | null)?.valuation_mode === "bl") {
        setBlMode(true);
        if (s.declared?.value && Number(s.declared.value) > 0) setDonValue(String(Math.round(Number(s.declared.value) * 100) / 100));
      }
    }, () => undefined);
    return () => { off = true; };
  }, [s.partnerId, s.kind, s.declared?.value]);
  // kg holds the typed quantity: kg, or the sub-category's unit (unité / litre) when one is chosen
  // si le partenaire a déclaré son don depuis son lien, ses quantités sont pré-remplies (à revalider ou corriger)
  const [rows, setRows] = useState<{ denree: string; kg: string; sub: string; note?: string }[]>(() =>
    // boulangerie : le produit choisi dans sa liste et sa quantité (dans l'unité du produit) sont pré-remplis
    s.declared?.items.length ? s.declared.items.map((i) => (i.sub && i.quantity && subs.some((x) => x.id === i.sub) ? { denree: DENREE_OPTIONS.includes(i.denree) ? i.denree : "Autres", kg: String(i.quantity), sub: i.sub } : { denree: DENREE_OPTIONS.includes(i.denree) ? i.denree : "Autres", kg: String(i.kg), sub: "" })) : [{ denree: "", kg: "", sub: "" }],
  );
  const subOf = (r: { sub: string }) => subs.find((x) => x.id === r.sub);
  const rowKg = (r: { kg: string; sub: string }): number => {
    const q = parseFloat(r.kg) || 0;
    const sc = subOf(r);
    return sc ? (kgFromQuantity(q, sc.unit, sc.unit_weight_kg) ?? 0) : q;
  };
  // les photos déjà envoyées pour cet arrêt sont gardées sur le téléphone : si la page se recharge pendant la prise de photo
  // (l'appareil photo peut vider la mémoire du navigateur), on les retrouve au lieu de redemander une photo
  const stashKey = `linkee.photos.${s.id}`;
  const [photoPaths, setPhotoPaths] = useState<string[]>(() => {
    try {
      const v = JSON.parse(window.localStorage.getItem(stashKey) || "[]");
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [previews, setPreviews] = useState<(string | null)[]>(() => photoPaths.map(() => null)); // null = photo retrouvée, sans miniature
  const [photoBusy, setPhotoBusy] = useState(false);
  const photos = photoPaths.length;
  useEffect(() => {
    try {
      if (photoPaths.length) window.localStorage.setItem(stashKey, JSON.stringify(photoPaths));
      else window.localStorage.removeItem(stashKey);
    } catch {
      /* stockage indisponible : on continue sans */
    }
  }, [photoPaths, stashKey]);
  function finish(r: StopResult, status: "collecte" | "annule") {
    try {
      window.localStorage.removeItem(stashKey);
    } catch {
      /* ignore */
    }
    onDone(r, status);
  }
  async function addPhoto(file: File) {
    setPhotoBusy(true);
    setErrCollecte("");
    const path = await onUpload(s.id, file);
    setPhotoBusy(false);
    if (path) {
      setPhotoPaths((p) => [...p, path]);
      setPreviews((p) => [...p, URL.createObjectURL(file)]);
    } else {
      setErrCollecte("La photo n'a pas pu être envoyée : réessayez, ou choisissez-la dans la Galerie.");
    }
  }
  // quantities planned by the admin are pre-filled (the logisticien can still adjust them)
  const [stockCounts, setStockCounts] = useState<Record<string, number>>(() => Object.fromEntries((s.planned ?? []).map((p) => [p.id, p.colis])));
  const [dropChecked, setDropChecked] = useState<Set<string>>(new Set());
  const [dropQty, setDropQty] = useState<Record<string, string>>({}); // kg réellement déposés par ligne cochée (vide = tout ce qui reste)
  const [dropName, setDropName] = useState<Record<string, string>>({}); // dépose au stock : nom précis du produit (texte libre, vide = nom de la denrée)
  const [motif, setMotif] = useState("");
  const [errCollecte, setErrCollecte] = useState("");
  const [errAnnule, setErrAnnule] = useState("");

  const okLabel = s.kind === "stock" ? (s.stockIn ? "Déposé" : "Pris") : s.kind === "dropoff" ? "Déposé" : s.kind === "dechetterie" ? "Confirmé" : s.kind === "mission" ? "Fait" : "Collecté";
  const earlier = stops.map((st, idx) => ({ st, idx })).filter(({ st, idx }) => idx < index && (st.kind === "partner" || (st.kind === "stock" && !st.stockIn)) && st.status === "collecte" && st.result?.items?.length);
  // an association with no accepted types filled in on its fiche: everything can be dropped
  const allowed = s.allowedTypes?.length ? s.allowedTypes : null;
  // ce qui reste dans le camion pour une ligne collectée = son poids moins ce qui a déjà été laissé ailleurs (déposes partielles)
  const usedKg = (srcId: string, it: ResultItem) =>
    stops
      .filter((x) => x.id !== s.id && x.status === "collecte")
      .flatMap((x) => x.result?.items ?? [])
      .filter((d) => d.sourceId === srcId && d.denree === it.denree && (d.name ?? null) === (it.name ?? null))
      .reduce((t, d) => t + d.kg, 0);
  const remaining = (srcId: string, it: ResultItem) => Math.max(0, Math.round((it.kg - usedKg(srcId, it)) * 100) / 100);

  function validateCollecte() {
    if (photoBusy) return setErrCollecte("Une photo est en cours d'envoi : patientez quelques secondes, puis validez.");
    if (s.kind === "mission") {
      finish({ items: [], totalKg: 0, photos, photoPaths }, "collecte"); // rien à saisir, la photo est facultative
    } else if (s.kind === "dechetterie") {
      if (photos < 1) return setErrCollecte("Ajoutez une photo pour confirmer le passage.");
      finish({ items: [], totalKg: 0, photos, photoPaths }, "collecte");
    } else if (s.kind === "stock" && !s.stockIn) {
      const taken = (s.presetItems ?? []).filter((it) => (stockCounts[it.id] ?? 0) > 0);
      if (taken.length < 1 || photos < 1) return setErrCollecte("Indiquez au moins un produit pris en stock (nombre de colis) et ajoutez une photo.");
      const items: ResultItem[] = taken.map((it) => ({ name: it.name, denree: it.category || undefined, kg: Math.round(((stockCounts[it.id] ?? 0) * it.upc * it.grammage) / 10) / 100, stockId: it.id, colis: stockCounts[it.id] }));
      finish({ items, totalKg: Math.round(items.reduce((sum, it) => sum + it.kg, 0) * 100) / 100, photos, photoPaths }, "collecte");
    } else if (s.kind === "dropoff" || s.kind === "stock") {
      const dropped: ResultItem[] = [];
      let bad = "";
      dropChecked.forEach((key) => {
        const [p, it] = key.split(":").map(Number);
        const src = stops[p].result!.items![it];
        const rem = remaining(stops[p].id, src);
        const q = dropQty[key] === undefined || dropQty[key] === "" ? rem : parseFloat(dropQty[key].replace(",", "."));
        if (!(q > 0)) bad = `Indiquez combien de kg de « ${src.name ?? src.denree} » vous laissez ici.`;
        else if (q > rem + 0.001) bad = `Il ne reste que ${rem} kg de « ${src.name ?? src.denree} » dans le camion.`;
        dropped.push({ denree: src.denree, name: src.name, kg: Math.round(Math.min(q, rem) * 100) / 100, from: stops[p].name, sourceId: stops[p].id, ...(s.stockIn && dropName[key]?.trim() ? { stockName: dropName[key].trim() } : {}) });
      });
      if (dropped.length < 1) return setErrCollecte("Touchez au moins un produit à laisser ici.");
      if (bad) return setErrCollecte(bad);
      finish({ items: dropped, totalKg: Math.round(dropped.reduce((sum, it) => sum + it.kg, 0) * 10) / 10, photos, photoPaths }, "collecte");
    } else {
      const missingUnitWeight = rows.find((r) => r.denree && r.kg && subOf(r)?.unit === "unite" && !subOf(r)?.unit_weight_kg);
      if (missingUnitWeight) return setErrCollecte("Le poids d'une unité n'est pas défini pour cette sous-catégorie : demandez à l'admin de le renseigner, ou choisissez « Sans sous-catégorie ».");
      const items: ResultItem[] = rows.filter((r) => r.denree && r.kg).map((r) => {
        const sc = subOf(r);
        const free = r.denree === "Autres" && r.note?.trim() ? { name: r.note.trim() } : {}; // « Autres » : le texte libre est gardé avec la ligne
        if (!sc) return { denree: r.denree, kg: rowKg(r), ...free };
        const quantity = parseFloat(r.kg) || 0;
        // une sous-catégorie du barème n'a pas d'id enregistrable : on fige sa valeur à la place
        if (isBaremSub(sc.id)) return { denree: r.denree, kg: rowKg(r), quantity, unit: sc.unit, valueSnapshot: Math.round(itemValue({ kg: rowKg(r), subcategory_id: sc.id, quantity }, subMap(subs)).value * 100) / 100 };
        return { denree: r.denree, kg: rowKg(r), subcategoryId: sc.id, quantity, unit: sc.unit };
      });
      if (rows.some((r) => (r.denree && !r.kg) || (!r.denree && r.kg))) return setErrCollecte("Pour chaque denrée, choisissez le type ET indiquez le poids.");
      if (items.length < 1) return setErrCollecte("Choisissez au moins un type de denrée et son poids (étape 1).");
      if (photos < 1) return setErrCollecte("Ajoutez une photo (étape 2).");
      const dv = blMode && donValue.trim() !== "" ? Math.round(parseFloat(donValue.replace(",", ".")) * 100) / 100 : null;
      if (dv != null && !(dv >= 0)) return setErrCollecte("La valeur du don n'est pas un montant valide.");
      finish({ items, totalKg: Math.round(items.reduce((sum, it) => sum + it.kg, 0) * 10) / 10, photos, photoPaths, ...(dv != null ? { donValue: dv } : {}) }, "collecte");
    }
  }

  return (
    <div className="mt-3.5 border-t border-[var(--border)] pt-3.5">
      <div className="mb-2 text-[12px] font-bold text-[var(--slate)]">Où en est cet arrêt ?</div>
      <div className="flex gap-2.5">
        <button type="button" onClick={() => setPick("collecte")} className={`flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-2xl border-2 p-3 text-[15px] font-bold ${pick === "collecte" ? "border-[var(--good)] bg-[var(--good-bg)] text-[var(--good)]" : "border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"}`}>
          <CheckIcon className="h-5 w-5" />
          {okLabel}
        </button>
        <button type="button" onClick={() => setPick("annule")} className={`flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-2xl border-2 p-3 text-[15px] font-bold ${pick === "annule" ? "border-[var(--critical)] bg-[var(--critical-bg)] text-[var(--critical)]" : "border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"}`}>
          <CloseIcon className="h-5 w-5" />
          Annulé
        </button>
      </div>

      {pick === "collecte" && (
        <div className="mt-3.5 flex flex-col gap-3.5">
          <StepBlock
            n={1}
            title={s.kind === "mission" ? "La mission est faite ?" : s.kind === "stock" ? (s.stockIn ? "Que déposez-vous au stock ?" : "Que prenez-vous au stock ?") : s.kind === "dropoff" ? "Que laissez-vous ici ?" : s.kind === "dechetterie" ? "Passage déchetterie" : "Qu'avez-vous collecté ?"}
            sub={s.kind === "mission" ? "Rien à saisir, il suffit de confirmer." : s.kind === "stock" ? (s.stockIn ? "Touchez les produits que vous laissez au stock (ou « Tout déposer »). Ils sont ajoutés au stock avec leur poids." : "Indiquez le nombre de colis pour chaque produit.") : s.kind === "dropoff" ? "Touchez les produits déposés (ou « Tout déposer »). Seuls les types acceptés par l'association sont sélectionnables." : s.kind === "dechetterie" ? "Rien à saisir, juste à confirmer avec une photo à l'étape suivante." : "Une carte par type de denrée : choisissez le type, puis le poids."}
          >
          {s.kind === "mission" ? (
            <p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] leading-[1.5] text-[var(--slate)]">Confirmez simplement que la mission a été faite — vous pouvez ajouter une photo à l&apos;étape 2 si c&apos;est utile.</p>
          ) : s.kind === "dechetterie" ? (
            <p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] leading-[1.5] text-[var(--slate)]">Confirmez simplement que le passage a eu lieu — ajoutez une photo à l&apos;étape 2.</p>
          ) : s.kind === "partner" || s.kind === "exceptionnel" ? (
            <div>
              <div className="flex flex-col gap-3">
                {rows.map((row, idx) => (
                  <div key={idx} className="rounded-2xl border-2 border-[var(--border)] bg-[var(--input-bg)] p-3.5">
                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="font-display text-[12.5px] font-extrabold tracking-[0.04em] text-[var(--slate)] uppercase">Denrée n°{idx + 1}</span>
                      {rows.length > 1 && (
                        <button type="button" onClick={() => setRows(rows.filter((_, i) => i !== idx))} className="flex items-center gap-1 rounded-full border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-[11.5px] font-bold text-[var(--slate)] hover:border-[var(--critical)] hover:text-[var(--critical)]">
                          <CloseIcon className="h-3 w-3" />
                          Retirer
                        </button>
                      )}
                    </div>
                    <div className="mb-1.5 text-[12px] font-bold text-[var(--navy)]">Type de denrée</div>
                    <div className="mb-3.5 grid grid-cols-2 gap-2">
                      {DENREE_OPTIONS.map((d, k) => {
                        const on = row.denree === d;
                        return (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setRows(rows.map((r, i) => (i === idx ? { ...r, denree: d, sub: r.denree === d ? r.sub : "" } : r)))}
                            className={`flex min-h-[48px] items-center gap-2 rounded-xl border-2 px-3 py-2.5 text-left text-[13px] leading-tight font-bold ${k === DENREE_OPTIONS.length - 1 ? "col-span-2" : ""} ${on ? "border-[var(--navy-deep)] bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"}`}
                          >
                            <span className="h-3 w-3 flex-none rounded-full" style={{ background: `var(--cat-${k + 1})` }} />
                            <span className="flex-1">{d}</span>
                            {on && <CheckIcon className="h-4 w-4 flex-none" />}
                          </button>
                        );
                      })}
                    </div>
                    {row.denree === "Autres" && (
                      <div className="mb-3.5">
                        <div className="mb-1.5 text-[12px] font-bold text-[var(--navy)]">Précisez <span className="font-medium text-[var(--slate)]">(champ libre)</span></div>
                        <input
                          type="text"
                          maxLength={80}
                          value={row.note ?? ""}
                          placeholder="Ex : produits d'hygiène, vaisselle…"
                          onChange={(e) => setRows(rows.map((r, i) => (i === idx ? { ...r, note: e.target.value } : r)))}
                          className={fieldCls}
                        />
                      </div>
                    )}
                    {row.denree && subs.some((x) => x.category === row.denree) && (
                      <div className="mb-3.5">
                        <div className="mb-1.5 text-[12px] font-bold text-[var(--navy)]">Sous-catégorie <span className="font-medium text-[var(--slate)]">(facultatif)</span></div>
                        <div className="flex flex-wrap gap-2">
                          {[{ id: "", name: "Sans sous-catégorie" }, ...subs.filter((x) => x.category === row.denree)].map((x) => {
                            const on = row.sub === x.id;
                            return (
                              <button key={x.id || "none"} type="button" onClick={() => setRows(rows.map((r, i) => (i === idx ? { ...r, sub: x.id } : r)))} className={`min-h-[40px] rounded-xl border-2 px-3 py-2 text-[12.5px] font-bold ${on ? "border-[var(--turquoise)] bg-[var(--turquoise)] text-[#04262e]" : "border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"}`}>
                                {x.name}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    <div className="mb-1.5 text-[12px] font-bold text-[var(--navy)]">{subOf(row) && subOf(row)!.unit !== "kg" ? `Quantité (en ${UNIT_LABEL[subOf(row)!.unit]}s)` : "Poids"}</div>
                    <div className="flex items-center gap-2">
                      <button type="button" aria-label="Moins 1 kg" onClick={() => setRows(rows.map((r, i) => (i === idx ? { ...r, kg: String(Math.max(0, (parseFloat(r.kg) || 0) - 1)) } : r)))} className="flex h-12 w-12 flex-none items-center justify-center rounded-xl border-2 border-[var(--border)] bg-[var(--card)] text-2xl font-bold text-[var(--navy)]">
                        –
                      </button>
                      <div className="relative min-w-0 flex-1">
                        <input
                          type="number"
                          inputMode="decimal"
                          min={0}
                          step={0.5}
                          placeholder="0"
                          value={row.kg}
                          onChange={(e) => setRows(rows.map((r, i) => (i === idx ? { ...r, kg: e.target.value } : r)))}
                          className="w-full rounded-xl border-2 border-[var(--border)] bg-[var(--card)] py-2.5 pr-11 pl-3 text-center font-display text-[26px] font-black text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
                        />
                        <span className="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-sm font-bold text-[var(--slate)]">{subOf(row) ? UNIT_LABEL[subOf(row)!.unit] : "kg"}</span>
                      </div>
                      <button type="button" aria-label="Plus 1 kg" onClick={() => setRows(rows.map((r, i) => (i === idx ? { ...r, kg: String((parseFloat(r.kg) || 0) + 1) } : r)))} className="flex h-12 w-12 flex-none items-center justify-center rounded-xl border-2 border-[var(--border)] bg-[var(--card)] text-2xl font-bold text-[var(--navy)]">
                        +
                      </button>
                    </div>
                    {subOf(row) && subOf(row)!.unit !== "kg" && (
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <p className={`text-[12px] font-semibold ${subOf(row)!.unit === "unite" && !subOf(row)!.unit_weight_kg ? "text-[var(--critical)]" : "text-[var(--slate)]"}`}>
                          {subOf(row)!.unit === "unite" ? (subOf(row)!.unit_weight_kg ? `1 unité = ${subOf(row)!.unit_weight_kg} kg` : "Poids d'une unité non défini pour cette sous-catégorie") : "1 litre = 1 kg"}
                        </p>
                        {row.kg && rowKg(row) > 0 && <span className="flex-none font-display text-[18px] font-black text-[var(--navy)]">= {Math.round(rowKg(row) * 100) / 100} kg</span>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <button type="button" onClick={() => setRows([...rows, { denree: "", kg: "", sub: "" }])} className="mt-3 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--turquoise)] bg-[var(--input-bg)] p-2.5 text-[14px] font-bold text-[var(--navy)]">
                <span className="text-lg leading-none text-[var(--turquoise)]">+</span> Ajouter une autre denrée
              </button>
              <div className="mt-3 flex items-center justify-between rounded-xl border-[1.5px] border-[#eb6834] bg-[#fdebd9] px-4 py-2.5">
                <span className="text-[12.5px] font-bold text-[#b3541a]">Poids total collecté</span>
                <span className="font-display text-[20px] font-black text-[var(--navy)]">{Math.round(rows.reduce((sum, r) => sum + rowKg(r), 0) * 10) / 10} kg</span>
              </div>
              {!blMode && (() => {
                // partenaire en grille : valeur totale du don calculée avec les prix de ses produits
                const sm = subMap(subs);
                const v = rows.reduce((sum, r) => sum + itemValue({ kg: rowKg(r), subcategory_id: r.sub || null, quantity: parseFloat(r.kg) || 0 }, sm).value, 0);
                return v > 0 ? (
                  <div className="mt-2 flex items-center justify-between rounded-xl border-[1.5px] border-[var(--good)] bg-[var(--good-bg)] px-4 py-2.5">
                    <span className="text-[12.5px] font-bold text-[var(--navy)]">Valeur totale du don</span>
                    <span className="font-display text-[20px] font-black text-[var(--good)]">{(Math.round(v * 100) / 100).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} €</span>
                  </div>
                ) : null;
              })()}
            </div>
          ) : s.kind === "stock" && !s.stockIn ? (
            <div>
              <label className="mb-1.5 block text-xs font-bold text-[var(--navy)]">Produits du stock — indiquez le nombre de colis pris</label>
              {(s.planned ?? []).length > 0 && (
                <p className="mb-2.5 rounded-xl bg-[var(--stock-accent-bg)] px-3 py-2.5 text-[12.5px] leading-[1.4] font-semibold text-[var(--navy)]">
                  Prévu par l&apos;équipe : {s.planned!.map((p) => `${p.name} (${p.colis} colis)`).join(", ")}. Les quantités sont déjà remplies — ajuste-les si besoin.
                </p>
              )}
              {(s.presetItems ?? []).length === 0 &&<p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] text-[var(--slate)]">Le stock est vide : rien à prendre ici.</p>}
              <div className="flex flex-col gap-2">
                {(s.presetItems ?? []).map((it) => (
                  <div key={it.id} className="flex items-center gap-2.5 rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-[13px] py-[9px]">
                    <span className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-semibold text-[var(--navy)]">{it.name}</div>
                      <div className="text-[11px] text-[var(--slate)]">{it.colis} colis dispo · {it.upc} u/colis</div>
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={it.colis}
                      value={stockCounts[it.id] ?? 0}
                      onChange={(e) => setStockCounts((prev) => ({ ...prev, [it.id]: Math.min(it.colis, Math.max(0, parseInt(e.target.value, 10) || 0)) }))}
                      className="w-16 rounded-lg border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2 py-1.5 text-center text-[13px] font-bold text-[var(--navy)]"
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : earlier.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] leading-[1.5] text-[var(--slate)]">
              Aucun produit collecté avant ce point pour l&apos;instant. Traitez d&apos;abord une collecte le matin, puis revenez ici.
            </p>
          ) : (
            <div>
              <label className="mb-1.5 block text-xs font-bold text-[var(--navy)]">Collecté ce matin — touchez ce que vous laissez ici <span className="text-[var(--critical)]">*</span></label>
              <div className="flex flex-col gap-2">
                {earlier.map(({ st, idx }, n) => {
                  const pointItems = st.result!.items!;
                  const fromStock = st.kind === "stock"; // goods the admin chose to send here: always accepted
                  const accepted = (it: ResultItem) => fromStock || !allowed || allowed.includes(it.denree!);
                  const allowedIdx = pointItems.map((it, j) => (accepted(it) && remaining(st.id, it) > 0 ? j : -1)).filter((j) => j >= 0);
                  const allOn = allowedIdx.length > 0 && allowedIdx.every((j) => dropChecked.has(`${idx}:${j}`));
                  const toggle = (keys: string[], on: boolean) =>
                    setDropChecked((prev) => {
                      const next = new Set(prev);
                      keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
                      return next;
                    });
                  const chip = (on: boolean, ok: boolean) =>
                    `flex min-h-[48px] items-center gap-2 rounded-full border-2 px-4 py-2 text-[14px] font-bold ${!ok ? "cursor-not-allowed border-dashed border-[var(--border)] bg-transparent text-[var(--muted)]" : on ? "border-[var(--dropoff)] bg-[var(--dropoff)] text-white" : "border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"}`;
                  return (
                    <div key={idx} className="rounded-2xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] p-3.5">
                      <div className="mb-2.5 flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[15px] font-bold text-[var(--navy)]">{st.name}</span>
                        <span className="flex-none text-[12px] font-semibold text-[var(--slate)]">{windowOf(st.time)}</span>
                        {n === 0 && <span className="flex-none rounded-[40px] bg-[var(--dropoff-bg)] px-2 py-1 text-[10px] font-bold tracking-[0.03em] text-[var(--dropoff)] uppercase">Suggéré</span>}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {pointItems.length > 1 && allowedIdx.length > 1 && (
                          <button type="button" onClick={() => toggle(allowedIdx.map((j) => `${idx}:${j}`), !allOn)} className={chip(allOn, true)}>
                            {allOn ? "Tout enlever" : "Tout déposer"}
                          </button>
                        )}
                        {pointItems.map((it, j) => {
                          const rem = remaining(st.id, it);
                          const ok = accepted(it) && rem > 0;
                          const on = dropChecked.has(`${idx}:${j}`);
                          return (
                            <button key={j} type="button" disabled={!ok} onClick={() => toggle([`${idx}:${j}`], !on)} className={chip(on, ok)}>
                              {on && <Icon className="h-4 w-4" sw={3}><path d="M5 12.5 L10 17.5 L19 7" /></Icon>}
                              <span>{it.name ?? it.denree}</span>
                              <span className="font-semibold opacity-80 tabular-nums">{rem} kg</span>
                              {!ok && <span className="text-[11px] font-normal italic">{accepted(it) ? "déjà déposé" : "non accepté"}</span>}
                            </button>
                          );
                        })}
                      </div>
                      {pointItems.map((it, j) => {
                        const key = `${idx}:${j}`;
                        if (!dropChecked.has(key)) return null;
                        const rem = remaining(st.id, it);
                        const val = dropQty[key] ?? String(rem);
                        const cur = parseFloat(val.replace(",", ".")) || rem;
                        const setQ = (dir: 1 | -1) => setDropQty({ ...dropQty, [key]: String(stepTranche(rem, cur, dir)) });
                        return (
                          <div key={key} className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2">
                            <span className="min-w-0 flex-1 text-[13px] font-bold text-[var(--navy)]">{it.name ?? it.denree} — quantité laissée ici</span>
                            <button type="button" aria-label="5 kg de moins" onClick={() => setQ(-1)} className="flex h-11 w-11 flex-none items-center justify-center rounded-full border-2 border-[var(--border)] text-[20px] font-bold text-[var(--navy)]">–</button>
                            <span className="min-w-[64px] rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2.5 text-center font-display text-[18px] font-black text-[var(--navy)] tabular-nums">{val.replace(".", ",")}</span>
                            <span className="text-[13px] font-semibold text-[var(--slate)]">kg</span>
                            <button type="button" aria-label="5 kg de plus" onClick={() => setQ(1)} className="flex h-11 w-11 flex-none items-center justify-center rounded-full border-2 border-[var(--border)] text-[20px] font-bold text-[var(--navy)]">+</button>
                            <span className="w-full text-[11.5px] text-[var(--slate)]">Reste {rem} kg dans le camion — par tranches de 5 kg, pour ne laisser qu&apos;une partie.</span>
                            {s.stockIn && (
                              <input value={dropName[key] ?? ""} onChange={(e) => setDropName({ ...dropName, [key]: e.target.value })} placeholder={`Nom du produit en stock (ex. « Tomates cerises ») — sinon : ${it.name ?? it.denree}`} maxLength={80} className={`${fieldCls} w-full`} />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
              <p className="mt-2 text-[11.5px] leading-[1.5] text-[var(--slate)]">{allowed ? `Types acceptés par l'association : ${allowed.join(", ")}. Le reste continue la tournée dans le camion.` : "Aucune restriction renseignée sur la fiche de l'association : tout peut être déposé. Ce qui n'est pas touché continue la tournée dans le camion."}</p>
            </div>
          )}
          </StepBlock>
          <StepBlock n={2} title={s.kind === "dropoff" || s.stockIn || s.kind === "mission" ? "Photo (facultative)" : "Ajoutez une photo"} sub={s.kind === "mission" ? "Si vous le souhaitez, une photo de ce qui a été fait." : s.kind === "stock" && !s.stockIn ? "Une photo de ce que vous chargez suffit." : s.kind === "dropoff" || s.stockIn ? "Si vous le souhaitez, une photo de la dépose." : "Une seule photo suffit pour valider, quel que soit le nombre de denrées."}>
            <PhotoField previews={previews} busy={photoBusy} onPick={addPhoto} />
          </StepBlock>
          {blMode && (
            <div className="flex items-center justify-between gap-3 rounded-xl border-[1.5px] border-[var(--good)] bg-[var(--good-bg)] px-4 py-2.5">
              <div className="min-w-0">
                <div className="text-[12px] font-semibold text-[var(--navy)]">Valeur du don (BL / Cerfa)</div>
                <div className="text-[11px] text-[var(--slate)]">Si vous la connaissez. Sinon laissez vide : l&apos;antenne la renseignera.</div>
              </div>
              <div className="relative w-[120px] flex-none">
                <input type="number" min={0} step="0.01" inputMode="decimal" aria-label="Valeur du don en euros" value={donValue} onChange={(e) => setDonValue(e.target.value)} placeholder="—" className="w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--card)] py-1.5 pr-7 pl-2.5 text-right font-display text-[18px] font-black text-[var(--navy)] tabular-nums outline-none focus:border-[var(--turquoise)]" />
                <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[13px] font-bold text-[var(--slate)]">€</span>
              </div>
            </div>
          )}
          {errCollecte && <div className="rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--critical)]">{errCollecte}</div>}
          <button type="button" onClick={validateCollecte} className="min-h-[56px] rounded-[40px] bg-[var(--good)] px-4 py-3.5 font-display text-[16px] font-bold text-white">
            {s.kind === "stock" ? (s.stockIn ? "Valider la dépose au stock" : "Valider la sortie de stock") : s.kind === "dropoff" ? "Valider la dépose" : s.kind === "dechetterie" ? "Confirmer le passage" : s.kind === "mission" ? "Mission faite" : "Valider la collecte"}
          </button>
        </div>
      )}

      {pick === "annule" && (
        <div className="mt-3.5 flex flex-col gap-3.5">
          <StepBlock n={1} title="Pourquoi cet arrêt est annulé ?" sub="Le motif est transmis à l'équipe.">
            <textarea value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Ex : commerce fermé, personne sur place…" className={`${fieldCls} min-h-[90px] resize-y text-[15px]`} />
          </StepBlock>
          {errAnnule && <div className="rounded-xl bg-[var(--critical-bg)] px-3.5 py-2.5 text-[12.5px] font-semibold text-[var(--critical)]">{errAnnule}</div>}
          <button
            type="button"
            onClick={() => (motif.trim() ? finish({ motif: motif.trim() }, "annule") : setErrAnnule("Le motif d'annulation est obligatoire."))}
            className="min-h-[56px] rounded-[40px] bg-[var(--critical)] px-4 py-3.5 font-display text-[16px] font-bold text-white"
          >
            Valider l&apos;annulation
          </button>
        </div>
      )}
    </div>
  );
}

function CheckRow({ label, sub, checked, onChange, icon }: { label: string; sub?: string; checked: boolean; onChange: () => void; icon?: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-[11px] rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-[13px] py-[11px]">
      <input type="checkbox" checked={checked} onChange={onChange} className="h-[19px] w-[19px] flex-none accent-[var(--good)]" />
      {icon}
      <span className={`flex-1 text-[13px] font-semibold ${checked ? "text-[var(--slate)] line-through decoration-[var(--border)]" : "text-[var(--navy)]"}`}>
        {label}
        {sub && <small className="mt-px block text-[11px] font-medium text-[var(--slate)]">{sub}</small>}
      </span>
    </label>
  );
}

function toggle(set: Set<number>, k: number) {
  const n = new Set(set);
  if (n.has(k)) n.delete(k);
  else n.add(k);
  return n;
}

export default function JourneePage() {
  const router = useRouter();
  const [view, setView] = useState<"jour" | "semaine" | "camion" | "stock">("jour");
  const [dayState, setDayState] = useState<"idle" | "running" | "closed">("idle");
  const supabase = useMemo(() => createClient(), []);
  const [stops, setStops] = useState<Stop[]>([]);
  const [sitePhotoUrls, setSitePhotoUrls] = useState<Record<string, string>>({});
  const [subList, setSubList] = useState<SubCat[]>([]); // partners' sub-categories (valuation), optional when weighing
  const [baremes, setBaremes] = useState<Bareme[]>([]); // default sub-categories per partner category (e.g. Boulangerie)
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState<string | null>(null);
  // mode hors ligne : saisies gardées sur le téléphone puis envoyées au retour du réseau
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [syncing, setSyncing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  // la tournée change pendant que l'écran est ouvert : on le voit aux notifications, et on recharge sans couper une saisie
  const [stale, setStale] = useState(false);
  const lastNotif = useRef<string | null | undefined>(undefined);
  const loadedIso = useRef<string | null>(null);
  const openRef = useRef<number | null>(null);
  const [cityId, setCityId] = useState<string | null>(null);
  const [firstName, setFirstName] = useState("");
  const myPhoto = useMyPhoto();
  const [checklist, setChecklist] = useState<ChecklistItem[]>([]);
  const [weekRows, setWeekRows] = useState<WeekRow[]>([]);
  const [depotAddr, setDepotAddr] = useState(DEFAULT_DEPOT_ADDRESS);

  // missions assigned to this person (RLS already limits the list to them)
  type MissionRow = { id: string; title: string; comment: string | null; importance: number; deadline: string | null; status: MissionStatus; planned_day?: string | null };
  const [missions, setMissions] = useState<MissionRow[]>([]);
  const [missionsOpen, setMissionsOpen] = useState(false); // collapsed: the day's planning comes first
  const todayIsoM = isoDate(new Date());
  const openAll = missions.filter((m) => m.status !== "fait");
  // missions prévues POUR AUJOURD'HUI : elles passent en tête de la journée (cadre « À faire aujourd'hui »)
  const todayMissions = openAll.filter((m) => m.planned_day === todayIsoM).sort((a, b) => b.importance - a.importance);
  const openMissions = openAll
    .filter((m) => m.planned_day !== todayIsoM)
    .sort((a, b) => (a.planned_day ?? "9999").localeCompare(b.planned_day ?? "9999") || b.importance - a.importance || (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999"));
  const doneMissions = missions.filter((m) => m.status === "fait");
  useEffect(() => {
    if (!userId) return;
    (async () => {
      let r: { data: unknown; error: unknown } = await supabase.from("missions").select("id,title,comment,importance,deadline,status,planned_day").eq("assigned_to", userId).order("created_at", { ascending: false });
      if (r.error) r = await supabase.from("missions").select("id,title,comment,importance,deadline,status").eq("assigned_to", userId).order("created_at", { ascending: false }); // avant la migration 077
      setMissions((r.data ?? []) as unknown as MissionRow[]);
    })();
  }, [supabase, userId]);
  async function setMissionStatus(id: string, status: MissionStatus) {
    const { error } = await supabase.from("missions").update({ status, done_at: status === "fait" ? new Date().toISOString() : null }).eq("id", id);
    if (error) return showToast("Modification impossible : " + error.message);
    setMissions((prev) => prev.map((m) => (m.id === id ? { ...m, status } : m)));
    if (status === "fait") showToast("Mission terminée, bravo !");
  }
  const renderMission = (m: MissionRow) => {
    const dl = deadlineInfo(m.deadline, false);
    return (
        <div key={m.id} className={`rounded-2xl border bg-[var(--input-bg)] p-3.5 ${m.planned_day === todayIsoM ? "border-[var(--turquoise)]" : "border-[var(--border)]"}`} style={{ borderLeft: `5px solid ${IMPORTANCE_COLOR[m.importance]}` }}>
          <div className="text-[15px] leading-tight font-bold text-[var(--navy)]">{m.title}</div>
          {m.comment && <p className="mt-1 text-[12.5px] leading-[1.45] whitespace-pre-line text-[var(--slate)]">{m.comment}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ImportanceDots level={m.importance} />
          {m.planned_day && m.planned_day !== todayIsoM && (
            <span className="rounded-[40px] bg-[var(--client-req-bg)] px-2.5 py-1 text-[11px] font-bold text-[var(--client-req)]">
              📅 Prévue le {new Date(m.planned_day + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" })}
            </span>
          )}
            <span className="rounded-[40px] px-2.5 py-1 text-[11px] font-bold" style={{ background: dl.bg, color: dl.color }}>
              {m.deadline ? "Pour le " : ""}
              {dl.text}
            </span>
          </div>
          <div className="mt-3 flex gap-2">
            {m.status === "a_faire" && (
              <button type="button" onClick={() => setMissionStatus(m.id, "en_cours")} className="flex-1 rounded-[40px] border-2 border-[var(--navy-deep)] px-3 py-2.5 font-display text-[14px] font-bold text-[var(--navy)]">
                Commencer
              </button>
            )}
            {m.status === "en_cours" && <span className="flex flex-none items-center rounded-[40px] bg-[var(--warn-bg)] px-3 text-[11.5px] font-bold text-[var(--warn)]">En cours</span>}
            <button type="button" onClick={() => setMissionStatus(m.id, "fait")} className="flex-1 rounded-[40px] bg-[var(--good)] px-3 py-2.5 font-display text-[14px] font-bold text-white">
              Marquer terminée
            </button>
          </div>
        </div>
    );
  };
  const [vehicle, setVehicle] = useState<{ id: string; name: string; plate: string | null; rented: boolean } | null>(null);
  // ville à plusieurs véhicules : nom du ou des véhicules attribués ce jour-là ("" = aucun) ; null = une seule tournée
  const [myTour, setMyTour] = useState<string | null>(null);
  const [myTourNo, setMyTourNo] = useState<number | null>(null); // pour la couleur de sa tournée
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const [depChecked, setDepChecked] = useState<Set<string>>(new Set());
  const [mapOpen, setMapOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState<Set<number>>(new Set());
  const [startedAt, setStartedAt] = useState<string | null>(null); // "HH:MM" the day was started
  const [endedAt, setEndedAt] = useState<string | null>(null); // "HH:MM" the day was closed
  const [toast, setToast] = useState<string | null>(null);
  const [weekOpen, setWeekOpen] = useState<number | null>(null);
  const [weekOffset, setWeekOffset] = useState(0); // 0 = cette semaine, 1 = la semaine prochaine (consultation)
  const [truckPaths, setTruckPaths] = useState<(string | null)[]>(TRUCK_SLOTS.map(() => null));
  const [truckPreviews, setTruckPreviews] = useState<(string | null)[]>(TRUCK_SLOTS.map(() => null));
  const [truckBusy, setTruckBusy] = useState<number | null>(null);
  const [truckDone, setTruckDone] = useState<string | null>(null);
  const [doneChecks, setDoneChecks] = useState<Record<string, string>>({}); // key -> vehicle_events.id (this week)
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const truckPhotoCount = truckPaths.filter(Boolean).length;

  // extra checklist points coming from the partners' "Checklist de passage" (key, isothermal boxes, containers rotation)
  const passageChecks = stops
    .filter((s) => s.status !== "annule" && s.passage)
    .flatMap((s) =>
      PASSAGE_ITEMS.filter((it) => s.passage![it.k]).map((it) => ({
        id: `${s.id}:${it.k}`,
        k: it.k,
        label: it.checklist,
        sub: it.k === "rotation" && s.passage!.rotationNote ? `${s.name} — ${s.passage!.rotationNote}` : s.name,
      })),
    );
  const allChecks = [...checklist.map((c) => ({ id: c.id })), ...passageChecks.map((c) => ({ id: c.id }))];
  const depDone = allChecks.every((c) => depChecked.has(c.id));
  // ticked points are remembered for the day on this phone
  const depKey = `linkee.dep.${isoDate(new Date())}`;
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(depKey) ?? "[]") as string[];
      setDepChecked(new Set(saved));
    } catch {
      /* no storage */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function toggleDep(id: string) {
    setDepChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(depKey, JSON.stringify(Array.from(next)));
      } catch {
        /* ignore */
      }
      return next;
    });
  }
  const realStops = stops.filter((s) => s.kind !== "pause");
  const doneCount = realStops.filter((s) => s.status !== "todo").length;
  const remaining = realStops.length - doneCount;
  const pad = (n: number) => (n < 10 ? "0" + n : "" + n);
  const [now] = useState(() => new Date());
  const todayIso = isoDate(now);
  const MAX_BACK_DAYS = 15; // le logisticien peut remonter jusqu'à 15 jours pour compléter les infos d'une journée passée
  const minIso = (() => {
    const d = new Date(now);
    d.setDate(d.getDate() - MAX_BACK_DAYS);
    return isoDate(d);
  })();
  const MAX_AHEAD_DAYS = 10; // le logisticien peut aussi regarder jusqu'à 10 jours en avant (consultation seule)
  const maxIso = (() => {
    const d = new Date(now);
    d.setDate(d.getDate() + MAX_AHEAD_DAYS);
    return isoDate(d);
  })();
  const [dayIso, setDayIso] = useState(todayIso);
  const iso = dayIso;
  const [myRef, setMyRef] = useState<{ key: string; ref: string } | null>(null); // numéro de registre de sa tournée
  const refKey = `${cityId}|${iso}|${myTourNo}`;
  useEffect(() => {
    if (!cityId || !myTourNo) return;
    let live = true;
    void supabase.from("tour_records").select("ref").eq("city_id", cityId).eq("day", iso).eq("tour_no", myTourNo).maybeSingle().then(({ data }) => {
      if (live && data) setMyRef({ key: `${cityId}|${iso}|${myTourNo}`, ref: (data as { ref: string }).ref });
    });
    return () => {
      live = false;
    };
  }, [supabase, cityId, iso, myTourNo]);
  const isPast = iso < todayIso; // jour passé : on peut saisir les arrêts sans « démarrer la journée »
  const isFuture = iso > todayIso; // jour à venir : on voit la tournée prévue, sans rien pouvoir saisir
  const today = new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  function shiftDay(delta: number) {
    const d = new Date(iso + "T12:00:00");
    d.setDate(d.getDate() + delta);
    const next = isoDate(d);
    if (next < minIso || next > maxIso) return;
    setDayIso(next);
  }

  const thisMonday = (() => {
    const m = new Date(now);
    m.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    return m;
  })();
  const week = (() => {
    const monday = new Date(thisMonday);
    monday.setDate(thisMonday.getDate() + 7 * weekOffset);
    const names = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
    return names
      .map((dow, k) => {
        const d = new Date(monday);
        d.setDate(monday.getDate() + k);
        const key = isoDate(d);
        const rows = weekRows.filter((r) => r.scheduled_date === key);
        return {
          dow,
          dom: String(d.getDate()),
          key,
          title: key === todayIso ? "Aujourd'hui" : rows.length ? "Tournée planifiée" : "Pas de tournée",
          status: key === todayIso ? ("today" as const) : key < todayIso ? ("past" as const) : ("upcoming" as const),
          stops: rows.map((r) => ({
            t: r.scheduled_time ? windowOf(r.scheduled_time) : "—",
            n: one(r.partners)?.name ?? one(r.beneficiaries)?.name ?? r.label ?? "Point",
            c: one(r.partners)?.category ?? one(r.beneficiaries)?.category ?? (r.label ? "Dépôt stock" : ""),
            note: [r.comment, r.team_note].map((x) => (x ?? "").trim()).filter(Boolean),
          })),
        };
      })
      .filter((w) => w.dow !== "Dim" || w.stops.length > 0);
  })();

  const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const [plannedStart, setPlannedStart] = useState<string | null>(null); // start time planned by the admin
  useEffect(() => {
    if (!cityId) return;
    supabase
      .from("day_settings")
      .select("start_min")
      .eq("day", iso)
      .maybeSingle()
      .then(({ data }) => {
        const m = data?.start_min ?? 540;
        setPlannedStart(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso]);

  async function currentUserId(): Promise<string | null> {
    try {
      const { data } = await supabase.auth.getUser();
      if (data.user?.id) return data.user.id;
    } catch {
      /* pas de réseau : on se rabat sur la session gardée sur le téléphone */
    }
    const { data: ses } = await supabase.auth.getSession();
    return ses.session?.user?.id ?? null;
  }
  async function refreshPending() {
    const list = await outboxList();
    setPending(list.length);
    setPendingIds(new Set(list.filter((e) => e.kind === "stop").map((e) => e.payload.stopId as string)));
  }
  /** Remet sur les arrêts les saisies faites hors ligne qui n'ont pas encore été envoyées. */
  async function mergePending(list: Stop[]): Promise<Stop[]> {
    const pend = (await outboxList()).filter((e) => e.kind === "stop" && e.payload.day === iso);
    if (!pend.length) return list;
    return list.map((st) => {
      const e = [...pend].reverse().find((x) => x.payload.stopId === st.id);
      return e ? { ...st, status: e.payload.status, result: e.payload.result } : st;
    });
  }
  async function mergePendingDay() {
    const pend = (await outboxList()).filter((e) => (e.kind === "day_start" || e.kind === "day_close") && e.payload.day === iso);
    for (const e of pend) {
      if (e.kind === "day_start") {
        setDayState("running");
        setStartedAt(hhmm(new Date(e.payload.startedAt)));
      } else {
        setDayState("closed");
        setEndedAt(hhmm(new Date(e.payload.closedAt)));
      }
    }
  }
  async function loadFromSnapshot() {
    const snap = await kvGet<Snapshot>("journee:" + iso);
    if (!snap) {
      showToast("Pas de données hors ligne pour ce jour : ouvre « Ma journée » une fois avec du réseau.");
      setStops([]);
      setLoading(false);
      return;
    }
    const bar = await kvGet<Bareme[]>("journee:baremes");
    const sub = await kvGet<SubCat[]>("journee:subs");
    const ps = await kvGet<string>("journee:plannedStart:" + iso);
    setCityId(snap.cityId);
    setFirstName(snap.firstName);
    setDepotAddr(snap.depotAddr);
    setStops(await mergePending(snap.stops));
    setChecklist(snap.checklist);
    setWeekRows(snap.weekRows);
    setVehicle(snap.vehicle);
    setMyTour(snap.myTour ?? null);
    setMyTourNo(snap.myTourNo ?? null);
    if (bar) setBaremes(bar);
    if (sub) setSubList(sub);
    if (ps) setPlannedStart(ps);
    setDayState(snap.dayState);
    setStartedAt(snap.startedAt);
    setEndedAt(snap.endedAt);
    await mergePendingDay();
    setLoading(false);
  }
  async function queueDay(kind: "day_start" | "day_close", payload: Record<string, unknown>) {
    if (!userId) return;
    await outboxAdd({ kind, createdAt: Date.now(), userId, payload: { day: iso, ...payload } });
    await refreshPending();
  }

  useEffect(() => {
    let cancelled = false; // un changement de jour rapide : la réponse du jour précédent est ignorée
    const silent = loadedIso.current === iso; // même journée rechargée : l'écran reste en place
    (async () => {
      if (!silent) {
        loadedIso.current = null;
        setLoading(true);
        setDayState("idle");
        setStartedAt(null);
        setEndedAt(null);
        setOpenIdx(null);
      }
      const uid = await currentUserId();
      if (!uid) return;
      setUserId(uid);
      if (!navigator.onLine) {
        await loadFromSnapshot();
        return;
      }
      const monday = new Date(now);
      monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 13); // cette semaine + la suivante (onglet Semaine)
      supabase.from("category_baremes").select(BAREME_SELECT).then(({ data }) => setBaremes(((data ?? []) as unknown as Bareme[]).map((b) => ({ ...b, unit_price: Number(b.unit_price), unit_weight_kg: b.unit_weight_kg == null ? null : Number(b.unit_weight_kg) }))));
      supabase.from("partner_subcategories").select(SUBCAT_SELECT).limit(2000).then(({ data }) => setSubList(((data ?? []) as unknown as SubCat[]).map((x) => ({ ...x, unit_price: x.unit_price == null ? null : Number(x.unit_price), unit_weight_kg: x.unit_weight_kg == null ? null : Number(x.unit_weight_kg) }))));
      // d'abord savoir si la ville a plusieurs tournées et laquelle est la mienne : on n'affiche que celle-là
      const prof = await supabase.from("profiles").select("city_id,full_name,email").eq("id", uid).maybeSingle();
      const fromDay = [isoDate(monday), iso].sort()[0];
      const toDay = [isoDate(sunday), iso].sort()[1];
      const mine = prof.data?.city_id ? await loadCityTours(supabase, prof.data.city_id, fromDay, toDay) : null;
      const scopeError = prof.error ?? mine?.error ?? null;
      if (cancelled) return;
      if (scopeError && isNetworkError(scopeError)) {
        await loadFromSnapshot();
        return;
      }
      const tours = mine?.tours ?? null;
      const tourCol = tours?.multi ? ",tour_no" : "";
      const [col, tpl, ovr, stock, veh, ses, wk] = await Promise.all([
        supabase
          .from("collectes")
          .select("id,partner_id,kind,stock_direction,label,comment,status,motif,photos_count,photo_paths,planned_items,scheduled_time,duration_min,sort_order,partners(name,category,address,fiche,photo_url),beneficiaries(name,category,address,fiche),collecte_items!collecte_id(denree,name,kg,source_collecte_id)" + tourCol)
          .eq("scheduled_date", iso)
          .eq("source", "planning")
          .order("sort_order"),
        supabase.from("checklist_templates").select("items").eq("weekday", dbWeekday(new Date(iso + "T12:00:00"))).maybeSingle(),
        supabase.from("checklist_overrides").select("items").eq("day", iso).maybeSingle(),
        supabase.from("stock_items").select("id,city_id,name,category,colis,upc,grammage").gt("colis", 0).order("name").limit(5000),
        supabase.from("vehicles").select("id,name,plate,fiche").limit(1).maybeSingle(),
        supabase.from("day_sessions").select("started_at,closed_at").eq("logisticien_id", uid).eq("day", iso).maybeSingle(),
        (async () => {
          const weekQuery = (cols: string) =>
            supabase.from("collectes").select(cols).eq("source", "planning").gte("scheduled_date", isoDate(monday)).lte("scheduled_date", isoDate(sunday)).order("scheduled_date").order("sort_order");
          const base = "scheduled_date,scheduled_time,status,label,comment,partners(name,category),beneficiaries(name,category)" + tourCol;
          const r = await weekQuery(base + ",team_note");
          return r.error ? weekQuery(base) : r; // sans la migration 073, pas de commentaire d'équipe
        })(),
      ]);
      if (cancelled) return;
      // un arrêt a été ouvert pendant le rechargement : on ne remplace rien sous les doigts, on réessaiera à sa fermeture
      if (silent && openRef.current !== null) return setStale(true);
      if (silent && (col.error || scopeError)) return;
      if (col.error && isNetworkError(col.error)) {
        await loadFromSnapshot();
        return;
      }
      setCityId(prof.data?.city_id ?? null);
      setFirstName(((prof.data?.full_name || prof.data?.email?.split("@")[0] || "") as string).split(" ")[0]);
      if (col.error ?? scopeError) showToast("Chargement impossible : " + (col.error ?? scopeError)!.message);
      // si on ne sait pas quelle tournée est la mienne (erreur), on n'affiche rien plutôt que les arrêts de toute la ville
      const allRows = tours ? ((col.data ?? []) as unknown as (DbStop & { tour_no?: number | null })[]) : [];
      const rows = tours ? onlyMine(tours, uid, allRows, () => iso, todayIso) : [];
      const weekMine = tours ? onlyMine(tours, uid, (wk.data ?? []) as unknown as (WeekRow & { tour_no?: number | null })[], (r) => r.scheduled_date, todayIso) : [];
      const myTours = tours?.multi ? toursOfDriver(tours, iso, uid) : [];
      const vehicleOf = (id: string | null) => tours?.fleet.find((v) => v.id === id);
      const tourName = tours?.multi ? myTours.map((t) => nameOfTour(t.number, vehicleOf(t.vehicleId))).join(" + ") : null;
      const tourNumber = myTours[0]?.number ?? null;
      const myVehicles = myTours.flatMap((t) => vehicleOf(t.vehicleId) ?? []);
      setMyTour(tourName);
      setMyTourNo(tourNumber);
      const presets = ((stock.data ?? []) as { id: string; city_id: string | null; name: string; category: string | null; colis: number; upc: number; grammage: number | string }[]).filter((s) => !prof.data?.city_id || s.city_id === prof.data.city_id).map((s) => ({ id: s.id, name: s.name, category: s.category ?? "", colis: s.colis, upc: s.upc, grammage: Number(s.grammage) }));
      // the depot (start of the tour, stock pick-up) is set per city
      let cityRow = prof.data?.city_id ? await supabase.from("cities").select("depot_address,stock_address").eq("id", prof.data.city_id).maybeSingle() : null;
      if (prof.data?.city_id && cityRow?.error) cityRow = await supabase.from("cities").select("depot_address").eq("id", prof.data.city_id).maybeSingle(); // avant la migration 072
      const cityAddr = cityRow?.data as { depot_address?: string | null; stock_address?: string | null } | null;
      const depotAddr = cityAddr?.depot_address || DEFAULT_DEPOT_ADDRESS;
      const stockAddr = cityAddr?.stock_address || depotAddr; // prise / dépose au stock
      setDepotAddr(depotAddr);
      // dons déclarés par les partenaires depuis leur lien : la saisie est pré-remplie, le logisticien n'a qu'à revalider
      const declMap = new Map<string, NonNullable<Stop["declared"]>>();
      const pickIds = rows.filter((r) => r.status !== "collecte" && ["partner", "exceptionnel", "demande_client"].includes(r.kind)).map((r) => r.id);
      if (pickIds.length) {
        let d = await supabase.from("partner_declarations").select("collecte_id,items,note,files,value,created_at").in("collecte_id", pickIds).order("created_at", { ascending: false });
        if (d.error) d = (await supabase.from("partner_declarations").select("collecte_id,items,note,files,created_at").in("collecte_id", pickIds).order("created_at", { ascending: false })) as typeof d; // avant la migration 089
        for (const x of (d.data ?? []) as unknown as { collecte_id: string | null; items: { denree: string; kg: number; sub?: string; quantity?: number; name?: string }[] | null; note: string | null; files: TeamFile[] | null; value?: number | string | null }[]) {
          if (x.collecte_id && !declMap.has(x.collecte_id)) declMap.set(x.collecte_id, { items: x.items ?? [], note: x.note, files: x.files ?? [], value: x.value == null ? null : Number(x.value) });
        }
      }
      const builtStops = rows
        .map((r) => rowToStop(r, allRows, stockAddr))
        .map((s) => (s.kind === "stock" && !s.stockIn ? { ...s, presetItems: presets } : s))
        .map((s) => (declMap.has(s.id) ? { ...s, declared: declMap.get(s.id) } : s));
      setStops(await mergePending(builtStops)); // saisies faites hors ligne et pas encore envoyées : elles restent affichées
      // sitePhoto stocke un chemin privé (coffre collecte-photos) — on le résout en URL signée pour l'affichage
      const sitePhotoPaths = Array.from(new Set(builtStops.map((s) => s.sitePhoto).filter((p): p is string => !!p)));
      if (sitePhotoPaths.length) {
        signedUrls(supabase, sitePhotoPaths).then((urls) => setSitePhotoUrls(Object.fromEntries(sitePhotoPaths.map((p, i) => [p, urls[i]]).filter(([, u]) => u))));
      }
      setChecklist((ovr.data?.items ?? tpl.data?.items ?? []) as ChecklistItem[]);
      // onglet Camion : en ville à plusieurs véhicules, c'est celui qui m'est attribué ce jour-là (et aucun autre)
      const vd = veh.data as { id: string; name: string; plate: string | null; fiche: { rented?: boolean } | null } | null;
      const myVehicle = tours?.multi
        ? myVehicles[0]
          ? { id: myVehicles[0].id, name: myVehicles[0].name, plate: myVehicles[0].plate, rented: myVehicles[0].rented }
          : null
        : tours && vd
          ? { id: vd.id, name: vd.name, plate: vd.plate, rented: !!vd.fiche?.rented }
          : null;
      setVehicle(myVehicle);
      setWeekRows(weekMine);
      const s = ses.data as { started_at: string | null; closed_at: string | null } | null;
      if (s?.closed_at) {
        setDayState("closed");
        if (s.started_at) setStartedAt(hhmm(new Date(s.started_at)));
        setEndedAt(hhmm(new Date(s.closed_at)));
      } else if (s?.started_at) {
        setDayState("running");
        setStartedAt(hhmm(new Date(s.started_at)));
      } else {
        setDayState("idle");
        setStartedAt(null);
        setEndedAt(null);
      }
      await mergePendingDay();
      loadedIso.current = iso;
      // copie de la journée sur le téléphone : permet de la rouvrir sans réseau
      const snapDay: Snapshot["dayState"] = s?.closed_at ? "closed" : s?.started_at ? "running" : "idle";
      if (tours) void kvSet("journee:" + iso, {
        savedAt: Date.now(),
        userId: uid,
        cityId: prof.data?.city_id ?? null,
        firstName: ((prof.data?.full_name || prof.data?.email?.split("@")[0] || "") as string).split(" ")[0],
        depotAddr,
        stops: builtStops,
        checklist: (ovr.data?.items ?? tpl.data?.items ?? []) as ChecklistItem[],
        weekRows: weekMine,
        vehicle: myVehicle,
        myTour: tourName,
        myTourNo: tourNumber,
        dayState: snapDay,
        startedAt: s?.started_at ? hhmm(new Date(s.started_at)) : null,
        endedAt: s?.closed_at ? hhmm(new Date(s.closed_at)) : null,
      } satisfies Snapshot);
      void refreshPending();
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, iso, reloadTick]);

  useEffect(() => {
    openRef.current = openIdx;
  }, [openIdx]);
  useEffect(() => {
    if (!userId) return;
    let live = true;
    async function check() {
      if (!navigator.onLine || document.visibilityState !== "visible") return;
      const { data, error } = await supabase.from("notifications").select("created_at").eq("user_id", userId!).in("type", ["planning", "cancel", "request"]).order("created_at", { ascending: false }).limit(1);
      if (!live || error) return;
      const latest = (data?.[0]?.created_at as string | undefined) ?? null;
      if (lastNotif.current !== undefined && latest !== lastNotif.current && latest !== null) setStale(true);
      lastNotif.current = latest;
    }
    void check();
    const t = window.setInterval(() => void check(), 20000);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [supabase, userId]);
  useEffect(() => {
    if (!stale || openIdx !== null || !online) return;
    setStale(false);
    setReloadTick((t) => t + 1);
  }, [stale, openIdx, online]);

  // barèmes, sous-catégories et heure de départ prévue : gardés aussi pour le mode hors ligne
  useEffect(() => {
    if (baremes.length) void kvSet("journee:baremes", baremes);
  }, [baremes]);
  useEffect(() => {
    if (subList.length) void kvSet("journee:subs", subList);
  }, [subList]);
  useEffect(() => {
    if (plannedStart) void kvSet("journee:plannedStart:" + iso, plannedStart);
  }, [plannedStart, iso]);

  // envoi des saisies en attente dès que le réseau revient (et régulièrement tant qu'il en reste)
  async function syncNow() {
    if (syncing || !navigator.onLine) return;
    const list = await outboxList();
    setPending(list.length);
    if (!list.length) return;
    setSyncing(true);
    const names = Object.fromEntries(stops.map((st) => [st.id, st.name]));
    const r = await flushOutbox(supabase, names);
    setSyncing(false);
    await refreshPending();
    if (r.error) showToast("Envoi en attente : " + r.error);
    else if (r.conflicts.length) showToast(`Envoyé, sauf : ${r.conflicts.join(" ; ")}.`);
    else if (r.sent) showToast(`${r.sent} saisie(s) envoyée(s) — tout est à jour.`);
    if (r.sent || r.conflicts.length) setReloadTick((t) => t + 1);
  }
  useEffect(() => {
    setOnline(navigator.onLine);
    void refreshPending();
    const goOnline = () => {
      setOnline(true);
      void syncNow();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    const t = window.setInterval(() => void syncNow(), 20000);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
      window.clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stops, pending]);

  function showToast(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2200);
  }
  async function startDay() {
    if (!userId || !cityId) return showToast("Compte sans ville : contacte l'administrateur.");
    const startedIso = new Date().toISOString();
    const { error } = navigator.onLine
      ? await supabase.from("day_sessions").upsert({ city_id: cityId, logisticien_id: userId, day: iso, checklist_done: allChecks.map((c) => c.id), started_at: startedIso, closed_at: null }, { onConflict: "logisticien_id,day" })
      : { error: { message: "failed to fetch" } };
    if (error && isNetworkError(error)) {
      await queueDay("day_start", { cityId, startedAt: startedIso, checklistDone: allChecks.map((c) => c.id) });
      setDayState("running");
      setStartedAt(hhmm(new Date(startedIso)));
      return showToast("Journée démarrée hors connexion : elle sera enregistrée au retour du réseau.");
    }
    if (error) return showToast("Démarrage impossible : " + error.message);
    setDayState("running");
    const n = new Date();
    setStartedAt(hhmm(n));
    showToast(`Journée démarrée à ${hhmm(n)}.`);
  }
  async function closeDay() {
    if (!userId) return;
    const closedIso = new Date().toISOString();
    const { error } = navigator.onLine
      ? await supabase.from("day_sessions").update({ closed_at: closedIso }).eq("logisticien_id", userId).eq("day", iso)
      : { error: { message: "failed to fetch" } };
    if (error && isNetworkError(error)) {
      await queueDay("day_close", { closedAt: closedIso });
      setEndedAt(hhmm(new Date(closedIso)));
      setDayState("closed");
      setOpenIdx(null);
      return;
    }
    if (error) return showToast("Clôture impossible : " + error.message);
    setEndedAt(hhmm(new Date()));
    setDayState("closed");
    setOpenIdx(null);
  }
  /** Rouvrir une journée clôturée (clôture par erreur, arrêt à corriger…) : on retire simplement l'heure de fin. Il faut du réseau. */
  async function reopenDay() {
    if (!userId) return;
    if (!navigator.onLine) return showToast("Il faut du réseau pour rouvrir la journée.");
    const { error } = await supabase.from("day_sessions").update({ closed_at: null }).eq("logisticien_id", userId).eq("day", iso);
    if (error) return showToast("Réouverture impossible : " + error.message);
    setEndedAt(null);
    setDayState(startedAt ? "running" : "idle");
    showToast("Journée rouverte : tu peux de nouveau modifier tes arrêts.");
  }
  async function uploadStopPhoto(stopId: string, file: File): Promise<string | null> {
    if (!cityId) {
      showToast("Compte sans ville : contacte l'administrateur.");
      return null;
    }
    // sans réseau : la photo est gardée sur le téléphone et partira avec l'arrêt au retour du réseau
    const stash = async () => {
      const blob = await compressImage(file);
      const path = `${cityId}/${stopId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      await kvSet("photo:" + path, blob);
      showToast("Photo gardée sur le téléphone : elle partira au retour du réseau.");
      return path;
    };
    if (!navigator.onLine) return await stash();
    try {
      return await uploadPrivatePhoto(supabase, `${cityId}/${stopId}`, file);
    } catch (e) {
      if (isNetworkError(e as Error)) return await stash();
      showToast("Photo non envoyée : " + (e as Error).message);
      return null;
    }
  }
  /* ---------- ordre de la tournée : le logisticien fait monter ou descendre les arrêts qui restent à faire ---------- */
  const [moving, setMoving] = useState(false);
  /** Arrêt à faire le plus proche au-dessus (-1) ou en dessous (+1) : ceux déjà saisis gardent leur place. */
  function neighbour(i: number, dir: -1 | 1) {
    for (let k = i + dir; k >= 0 && k < stops.length; k += dir) if (stops[k].status === "todo") return k;
    return -1;
  }
  async function moveStop(i: number, dir: -1 | 1) {
    const j = neighbour(i, dir);
    if (j < 0 || moving) return;
    if (!navigator.onLine) return showToast("Il faut du réseau pour changer l'ordre.");
    const next = [...stops];
    [next[i], next[j]] = [next[j], next[i]];
    // les rangs existants, rendus strictement croissants (deux arrêts peuvent avoir le même), puis redistribués dans le nouvel ordre
    let last = -1;
    const ranks = stops.map((s) => s.sort ?? 0).sort((a, b) => a - b).map((v) => (last = Math.max(v, last + 1)));
    const changes = next.map((s, k) => ({ id: s.id, from: s.sort, to: ranks[k] })).filter((c) => c.from !== c.to);
    setMoving(true);
    setAccessOpen(new Set());
    setStops(next.map((s, k) => ({ ...s, sort: ranks[k] })));
    const res = await Promise.all(changes.map((c) => supabase.from("collectes").update({ sort_order: c.to }).eq("id", c.id)));
    setMoving(false);
    const bad = res.find((r) => r.error);
    if (bad?.error) showToast("Ordre non enregistré : " + bad.error.message);
    setReloadTick((t) => t + 1); // relit la base (et met à jour la copie hors ligne)
  }

  /* ---------- camion: this week's declarations (tour photos, checks, receipts) ---------- */
  useEffect(() => {
    // le véhicule peut changer d'un jour à l'autre (plusieurs tournées) : on repart de zéro à chaque changement
    setTruckDone(null);
    setDoneChecks({});
    setReceipts([]);
    setTruckPaths(TRUCK_SLOTS.map(() => null));
    setTruckPreviews(TRUCK_SLOTS.map(() => null));
    if (!vehicle) return;
    let live = true; // changement de véhicule en cours de chargement : la réponse de l'ancien est ignorée
    (async () => {
      const monday = new Date(now);
      monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
      monday.setHours(0, 0, 0, 0);
      const { data } = await supabase.from("vehicle_events").select("id,kind,key,amount,photos,created_at").eq("vehicle_id", vehicle.id).gte("created_at", monday.toISOString()).order("created_at");
      if (!live) return;
      const rows = (data ?? []) as { id: string; kind: string; key: string | null; amount: number | null; photos: string[]; created_at: string }[];
      const map: Record<string, string> = {};
      rows.filter((r) => r.kind === "check" && r.key).forEach((r) => (map[r.key!] = r.id));
      setDoneChecks(map);
      const tour = rows.find((r) => r.kind === "tour");
      if (tour) setTruckDone(`État des lieux validé le ${new Date(tour.created_at).toLocaleDateString("fr-FR", { weekday: "long", hour: "2-digit", minute: "2-digit" })} — ${tour.photos.length} photos enregistrées.`);
      const rc = rows.filter((r) => r.kind === "receipt");
      const urls = await signedUrls(supabase, rc.map((r) => r.photos[0] ?? ""));
      if (!live) return;
      setReceipts(rc.map((r, i) => ({ id: r.id, amount: r.amount != null ? String(r.amount) : "", preview: urls[i] ?? "" })));
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vehicle?.id]);

  function needVehicle() {
    if (!vehicle || !cityId) {
      showToast(myTour !== null ? "Aucun véhicule ne t'est attribué ce jour-là : vois avec ton responsable." : "Aucun véhicule enregistré : l'admin doit d'abord en ajouter un dans Flotte.");
      return false;
    }
    return true;
  }
  async function pickTruckPhoto(idx: number, file: File) {
    if (!needVehicle()) return;
    setTruckBusy(idx);
    try {
      const path = await uploadPrivatePhoto(supabase, `${cityId}/vehicle`, file);
      setTruckPaths((p) => p.map((x, i) => (i === idx ? path : x)));
      setTruckPreviews((p) => p.map((x, i) => (i === idx ? URL.createObjectURL(file) : x)));
    } catch (e) {
      showToast("Photo non envoyée : " + (e as Error).message);
    }
    setTruckBusy(null);
  }
  async function validateTruck() {
    if (!needVehicle()) return;
    const { error } = await supabase.from("vehicle_events").insert({ city_id: cityId, vehicle_id: vehicle!.id, kind: "tour", photos: truckPaths.filter(Boolean), created_by: userId });
    if (error) return showToast("Enregistrement impossible : " + error.message);
    const n = new Date();
    setTruckDone(`État des lieux validé à ${pad(n.getHours())}:${pad(n.getMinutes())} — ${truckPhotoCount} photos enregistrées.`);
    showToast("État des lieux du camion enregistré.");
  }
  async function toggleCheck(key: string) {
    if (!needVehicle()) return;
    const existing = doneChecks[key];
    if (existing) {
      const { error } = await supabase.from("vehicle_events").delete().eq("id", existing);
      if (error) return showToast("Modification impossible : " + error.message);
      setDoneChecks((m) => {
        const c = { ...m };
        delete c[key];
        return c;
      });
    } else {
      const { data, error } = await supabase.from("vehicle_events").insert({ city_id: cityId, vehicle_id: vehicle!.id, kind: "check", key, created_by: userId }).select("id").single();
      if (error || !data) return showToast("Enregistrement impossible : " + (error?.message ?? "erreur"));
      setDoneChecks((m) => ({ ...m, [key]: data.id as string }));
    }
  }
  async function addReceipt(file: File) {
    if (!needVehicle()) return;
    try {
      const path = await uploadPrivatePhoto(supabase, `${cityId}/vehicle`, file);
      const { data, error } = await supabase.from("vehicle_events").insert({ city_id: cityId, vehicle_id: vehicle!.id, kind: "receipt", photos: [path], created_by: userId }).select("id").single();
      if (error || !data) return showToast("Ticket non enregistré : " + (error?.message ?? "erreur"));
      setReceipts((r) => [...r, { id: data.id as string, amount: "", preview: URL.createObjectURL(file) }]);
      showToast("Ticket ajouté — il apparaît dans la fiche véhicule (Flotte) côté admin.");
    } catch (e) {
      showToast("Photo non envoyée : " + (e as Error).message);
    }
  }
  async function saveReceiptAmount(id: string, amount: string) {
    const { error } = await supabase.from("vehicle_events").update({ amount: amount ? parseFloat(amount) : null }).eq("id", id);
    if (error) showToast("Montant non enregistré : " + error.message);
  }

  const stopIdsKey = stops.map((s) => s.id).join(",");
  useEffect(() => {
    if (!stopIdsKey) return;
    const ids = stopIdsKey.split(",");
    const refresh = async () => {
      const { data, error } = await supabase.from("collectes").select("id,team_note,team_note_at").in("id", ids);
      if (!error && data) { // sans la migration 073, pas de commentaires
        const m = new Map((data as { id: string; team_note: string | null; team_note_at: string | null }[]).map((r) => [r.id, r]));
        setStops((prev) => (prev.some((s) => (m.get(s.id)?.team_note ?? null) !== (s.teamNote ?? null)) ? prev.map((s) => { const r = m.get(s.id); return r ? { ...s, teamNote: r.team_note, teamNoteAt: r.team_note_at } : s; }) : prev));
      }
      const fr = await supabase.from("collectes").select("id,team_files").in("id", ids);
      if (!fr.error && fr.data) { // sans la migration 074, pas de fichiers
        const fm = new Map((fr.data as { id: string; team_files: TeamFile[] | null }[]).map((r) => [r.id, r.team_files ?? []]));
        setStops((prev) => (prev.some((s) => (fm.get(s.id) ?? []).length !== (s.teamFiles ?? []).length) ? prev.map((s) => ({ ...s, teamFiles: fm.get(s.id) ?? s.teamFiles ?? [] })) : prev));
      }
      const ar = await supabase.from("collectes").select("id,address").in("id", ids);
      if (!ar.error && ar.data) { // sans la migration 077, pas d'adresse de mission
        const am = new Map((ar.data as { id: string; address: string | null }[]).map((r) => [r.id, r.address ?? ""]));
        setStops((prev) => (prev.some((s) => s.kind === "mission" && (am.get(s.id) ?? "") !== (s.address ?? "")) ? prev.map((s) => (s.kind === "mission" ? { ...s, address: am.get(s.id) ?? "" } : s)) : prev));
      }
    };
    void refresh();
    const t = window.setInterval(refresh, 30000);
    const onVisible = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [stopIdsKey, supabase]);

  async function finishStop(i: number, result: StopResult, status: "collecte" | "annule") {
    const s = stops[i];
    let movementId: string | null = null;
    if (!navigator.onLine) {
      // hors ligne : la saisie est gardée sur le téléphone ; seuls les arrêts de stock ont besoin du réseau (le stock se met à jour en direct)
      if (s.kind === "stock") return showToast("Les arrêts de stock ont besoin du réseau : le stock est mis à jour en direct.");
      return await finishOffline(i, result, status);
    }
    if (s.kind === "stock" && s.stockIn && status === "collecte" && result.items?.length) {
      // dépose au stock : une ligne de stock par produit déposé + une entrée dans l'historique (migration 071)
      const add = await supabase.rpc("add_stock", {
        p_city: cityId,
        p_items: result.items.map((it) => ({ name: it.stockName ?? it.name ?? it.denree ?? "Produit déposé", category: it.denree && STOCK_CATEGORIES.includes(it.denree) ? it.denree : null, kg: it.kg, provenance: it.from ?? "" })),
        p_source: `Dépose du ${iso}`,
        p_day: iso,
      });
      if (add.error) return showToast("Stock non mis à jour : " + add.error.message);
      movementId = (add.data as { movement_id: string }).movement_id;
    }
    if (s.kind === "stock" && !s.stockIn && status === "collecte" && result.items?.length) {
      // atomic stock decrement + movement history (migration 006)
      const take = await supabase.rpc("take_stock", {
        p_items: result.items.map((it) => ({ id: it.stockId, colis: it.colis })),
        p_destination: `Tournée du ${iso}`,
        p_day: iso,
        p_time: null,
      });
      if (take.error) return showToast("Stock non mis à jour : " + take.error.message);
    }
    const { error } = await supabase
      .from("collectes")
      .update({ status, motif: result.motif ?? null, photos_count: result.photos ?? 0, photo_paths: result.photoPaths ?? [], done_at: new Date().toISOString(), logisticien_id: userId, ...(result.donValue != null ? { don_value: result.donValue } : {}), ...(movementId ? { stock_movement_id: movementId } : {}) })
      .eq("id", s.id);
    if (error) {
      if (isNetworkError(error) && s.kind !== "stock" && !movementId) return await finishOffline(i, result, status); // le réseau a lâché en cours de route
      if (movementId) await supabase.rpc("undo_stock_movement", { p_id: movementId }); // pas de ligne de stock sans arrêt validé
      return showToast("Enregistrement impossible : " + error.message);
    }
    if (status === "collecte" && result.items?.length) {
      const rows = itemRows(s.id, result);
      const { error: e2 } = await supabase.from("collecte_items").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
      if (e2 && isNetworkError(e2)) return await finishOffline(i, result, status, true); // l'arrêt est enregistré : il ne reste que les poids à envoyer
      if (e2) return showToast("Poids non enregistrés : " + e2.message);
    }
    await afterStopDone(i, s, status, result);
  }
  /** Lignes de poids d'un arrêt, avec un identifiant fixe (un envoi interrompu peut être repris sans doublon). */
  function itemRows(stopId: string, result: StopResult) {
    return (result.items ?? []).map((it) => ({
      id: crypto.randomUUID(),
      collecte_id: stopId,
      denree: it.denree ?? null,
      name: it.name ?? null,
      kg: it.kg,
      source_collecte_id: it.sourceId ?? null,
      subcategory_id: it.subcategoryId ?? null,
      quantity: it.quantity ?? null,
      unit: it.unit ?? null,
      value_snapshot: it.valueSnapshot ?? null,
    }));
  }
  /** Sans réseau : l'arrêt est enregistré sur le téléphone (avec ses photos) et envoyé au retour du réseau. */
  async function finishOffline(i: number, result: StopResult, status: "collecte" | "annule", resume = false) {
    const s = stops[i];
    if (!userId) return showToast("Session introuvable : reconnecte-toi avec du réseau.");
    const blobs: { path: string; blob: Blob }[] = [];
    for (const path of result.photoPaths ?? []) {
      const blob = await kvGet<Blob>("photo:" + path);
      if (blob) blobs.push({ path, blob });
    }
    await outboxAdd({
      kind: "stop",
      createdAt: Date.now(),
      userId,
      payload: {
        stopId: s.id,
        day: iso,
        status,
        motif: result.motif ?? null,
        photosCount: result.photos ?? 0,
        photoPaths: result.photoPaths ?? [],
        donValue: result.donValue ?? null,
        doneAt: new Date().toISOString(),
        items: status === "collecte" ? itemRows(s.id, result) : [],
        result,
        resume,
      },
      blobs,
    });
    await refreshPending();
    showToast("Hors connexion : saisie gardée sur le téléphone, elle partira au retour du réseau.");
    await afterStopDone(i, s, status, result);
  }
  async function afterStopDone(i: number, s: Stop, status: "collecte" | "annule", result: StopResult) {
    const nextStops = stops.map((x, idx) => (idx === i ? { ...x, status, result } : x));
    setStops(nextStops);
    setOpenIdx(null);
    if (isPast) return; // journée passée (rattrapage) : pas de démarrage / clôture automatiques
    // 1) 1re saisie de la journée : la journée démarre toute seule. Heure de départ estimée = maintenant − (trajet depuis le dépôt + temps sur place)
    let running = dayState === "running";
    if (dayState === "idle") running = await autoStartDay(s);
    // 2) dernier arrêt renseigné (réalisé ou annulé) : la journée se clôture toute seule
    if (running && nextStops.filter((x) => x.kind !== "pause").every((x) => x.status !== "todo")) {
      await closeDay();
      showToast("Tous les arrêts sont renseignés : journée clôturée automatiquement.");
    }
  }
  async function autoStartDay(first: Stop): Promise<boolean> {
    if (!userId || !cityId) return false;
    const toMin = (hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return h * 60 + (m || 0);
    };
    const startMin = plannedStart ? toMin(plannedStart) : 540; // départ prévu de l'entrepôt (9h00 par défaut)
    const trip = first.time ? Math.max(0, toMin(first.time) - startMin) : 0; // trajet depuis le départ (+ attente éventuelle) jusqu'à cet arrêt
    const total = trip + (first.duration ?? 10); // + temps passé sur place
    let startDate = new Date(Date.now() - total * 60000);
    const dayStart = new Date(iso + "T00:00:00");
    if (startDate < dayStart) startDate = dayStart;
    const { error } = navigator.onLine
      ? await supabase.from("day_sessions").upsert({ city_id: cityId, logisticien_id: userId, day: iso, checklist_done: Array.from(depChecked), started_at: startDate.toISOString(), closed_at: null }, { onConflict: "logisticien_id,day" })
      : { error: { message: "failed to fetch" } };
    if (error && isNetworkError(error)) {
      await queueDay("day_start", { cityId, startedAt: startDate.toISOString(), checklistDone: Array.from(depChecked) });
      setDayState("running");
      setStartedAt(hhmm(startDate));
      showToast(`Journée démarrée (hors connexion) — départ estimé à ${hhmm(startDate)}.`);
      return true;
    }
    if (error) {
      showToast("Démarrage automatique impossible : " + error.message);
      return false;
    }
    setDayState("running");
    setStartedAt(hhmm(startDate));
    showToast(`Journée démarrée automatiquement — départ estimé à ${hhmm(startDate)} (trajet + temps sur place).`);
    return true;
  }
  async function logout() {
    if (pending > 0 && !window.confirm(`${pending} saisie(s) ne sont pas encore envoyées (pas de réseau). Si tu te déconnectes maintenant, elles seront perdues. Continuer ?`)) return;
    await clearAllOffline();
    await createClient().auth.signOut();
    router.push("/login");
    router.refresh();
  }

  const [mapPts, setMapPts] = useState<MapPoint[]>([]);
  const [mapLine, setMapLine] = useState<[number, number][]>([]);
  const addrKey = stops.map((s) => s.address + s.status).join("|");
  useEffect(() => {
    if (!mapOpen || stops.length === 0) return;
    let cancelled = false;
    (async () => {
      const hex: Record<Kind, string> = { partner: "#0a1a3f", stock: "#b97600", dropoff: "#1a8f68", exceptionnel: "#1f93a8", pause: "#7a7f8c", dechetterie: "#6b7f3a", mission: "#c2410c" };
      const depot = await geocode(depotAddr);
      const found: { s: Stop; i: number; g: { lat: number; lng: number } }[] = [];
      for (let i = 0; i < stops.length; i++) {
        if (stops[i].status === "annule" || stops[i].kind === "pause") continue;
        const g = await geocode(stops[i].address);
        if (g) found.push({ s: stops[i], i, g });
      }
      if (cancelled) return;
      const points: MapPoint[] = [
        ...(depot ? [{ lat: depot.lat, lng: depot.lng, label: "Entrepôt Linkee — départ", color: "#4FC1D6", num: "home" as const }] : []),
        ...found.map(({ s, i, g }) => ({ lat: g.lat, lng: g.lng, label: s.name, color: hex[s.kind], num: i + 1, time: windowOf(s.time) || undefined })),
      ];
      setMapPts(points);
      if (depot && found.length) {
        try {
          const res = await fetch("/api/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: [depot, ...found.map((f) => f.g), depot] }) });
          const json = await res.json();
          if (!cancelled && res.ok) setMapLine(json.geometry);
        } catch {
          /* straight lines are drawn instead */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapOpen, addrKey]);
  const todayWeekStops = stops.map((s) => ({ t: windowOf(s.time), n: s.name, c: s.cat, note: [s.comment, s.teamNote].map((x) => (x ?? "").trim()).filter(Boolean) }));

  return (
    <div className="relative">
      <div className="flex items-center justify-between pt-2.5 pb-3.5">
        <div>
          <div className="font-display text-2xl leading-none font-black">Bonjour{firstName ? ` ${firstName}` : ""}</div>
          <div className="mt-[3px] flex items-center gap-1.5 text-[12.5px] text-[var(--slate)]">
            <button type="button" aria-label="Jour précédent" disabled={iso <= minIso} onClick={() => shiftDay(-1)} className="flex h-8 w-8 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] text-[16px] font-bold text-[var(--navy)] disabled:opacity-30">‹</button>
            <span className="min-w-[132px] text-center capitalize">{today}</span>
            <button type="button" aria-label="Jour suivant" disabled={iso >= maxIso} onClick={() => shiftDay(1)} className="flex h-8 w-8 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] text-[16px] font-bold text-[var(--navy)] disabled:opacity-30">›</button>
            {iso !== todayIso && (
              <button type="button" onClick={() => setDayIso(todayIso)} className="ml-1 rounded-[40px] bg-[var(--navy-deep)] px-3 py-1.5 text-[11.5px] font-bold text-[var(--panel-fg)]">
                Aujourd&apos;hui
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2.5">
          <RemonteesLink />
          <NotificationBell align="right" />
          <button type="button" onClick={logout} className="text-xs font-semibold text-[var(--slate)] underline">Déconnexion</button>
          <PhotoCircle
            url={myPhoto.url}
            size={38}
            busy={myPhoto.busy}
            onPick={myPhoto.upload}
            fallback={<span className="flex h-full w-full items-center justify-center rounded-full bg-[var(--turquoise)] font-display text-[15px] font-bold text-[#04262e]">{(firstName || "?").charAt(0).toUpperCase()}</span>}
          />
        </div>
      </div>

      {(!online || pending > 0) && (
        <div className={`mb-3 flex flex-wrap items-center gap-2 rounded-2xl px-3.5 py-2.5 text-[12.5px] font-semibold ${online ? "bg-[var(--warn-bg)] text-[var(--warn)]" : "bg-[var(--navy-deep)] text-[var(--panel-fg)]"}`} role="status">
          <span className="flex-1">
            {!online ? "Hors connexion — tu peux continuer à saisir : tout est gardé sur le téléphone et partira au retour du réseau." : syncing ? "Envoi en cours…" : "Des saisies attendent d'être envoyées."}
            {pending > 0 && ` (${pending} en attente)`}
          </span>
          {online && pending > 0 && !syncing && (
            <button type="button" onClick={() => void syncNow()} className="rounded-[40px] bg-[var(--navy-deep)] px-3.5 py-1.5 text-[12px] font-bold text-[var(--panel-fg)]">
              Envoyer maintenant
            </button>
          )}
        </div>
      )}

      <div className="mb-4 flex rounded-[40px] border border-[var(--border)] bg-[var(--input-bg)] p-[3px]">
        {(["jour", "semaine", "camion", "stock"] as const).map((v) => (
          <button key={v} type="button" onClick={() => setView(v)} className={`flex-1 rounded-[40px] p-[9px] font-display text-[13.5px] font-bold ${view === v ? "bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "text-[var(--slate)]"}`}>
            {v === "jour" ? "Jour" : v === "semaine" ? "Semaine" : v === "camion" ? "Camion" : "Stock"}
          </button>
        ))}
      </div>

      {view === "jour" && (
        <div>
          {todayMissions.length > 0 && (
            <div className="mb-4 rounded-[18px] border-2 border-[var(--turquoise)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
              <div className="mb-3 flex items-center gap-2">
                <span className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-[var(--turquoise)] text-[#04262e]">
                  <Icon className="h-4 w-4" sw={2.2}><path d="M9 11 L12 14 L20 6" /><path d="M20 12 V18 A2 2 0 0 1 18 20 H6 A2 2 0 0 1 4 18 V6 A2 2 0 0 1 6 4 H14" /></Icon>
                </span>
                <h3 className="font-display text-[17px] font-extrabold">À faire aujourd&apos;hui</h3>
                <span className="rounded-[40px] bg-[var(--critical)] px-2 py-0.5 text-[11px] font-bold text-white">{todayMissions.length}</span>
              </div>
              <div className="flex flex-col gap-2.5">{todayMissions.map(renderMission)}</div>
            </div>
          )}

          {/* Mes missions: only the missions assigned to this person */}
          <div className="mb-4 rounded-[18px] border border-[var(--border)] bg-[var(--card)] shadow-[var(--shadow)]">
            <button type="button" onClick={() => setMissionsOpen((v) => !v)} aria-expanded={missionsOpen} className="flex w-full items-center gap-2 px-[18px] py-3 text-left">
              <span className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-[var(--navy-deep)] text-[var(--panel-fg)]">
                <Icon className="h-4 w-4" sw={2}><path d="M9 11 L12 14 L20 6" /><path d="M20 12 V18 A2 2 0 0 1 18 20 H6 A2 2 0 0 1 4 18 V6 A2 2 0 0 1 6 4 H14" /></Icon>
              </span>
              <h3 className="font-display text-[17px] font-extrabold">Mes missions</h3>
              {openMissions.length > 0 && <span className="rounded-[40px] bg-[var(--critical)] px-2 py-0.5 text-[11px] font-bold text-white">{openMissions.length}</span>}
              <Icon className={`ml-auto h-4 w-4 flex-none text-[var(--slate)] transition-transform ${missionsOpen ? "rotate-180" : ""}`} sw={2}><path d="M6 9 L12 15 L18 9" /></Icon>
            </button>
            {missionsOpen && (
            <div className="border-t border-[var(--border)] p-[18px] pt-3.5">
            {openMissions.length === 0 && <p className="text-[12.5px] text-[var(--slate)]">Aucune mission en cours. Quand l&apos;équipe t&apos;en confie une, elle apparaît ici.</p>}
            <div className="flex flex-col gap-2.5">
              {openMissions.map(renderMission)}
            </div>
            {doneMissions.length > 0 && <p className="mt-2.5 text-center text-[11.5px] text-[var(--slate)]">{doneMissions.length} mission{doneMissions.length > 1 ? "s" : ""} terminée{doneMissions.length > 1 ? "s" : ""}.</p>}
            </div>
            )}
          </div>

          {isPast && (
            <div className="mb-4 rounded-2xl border-[1.5px] border-[var(--warn)] bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">
              Journée passée — tu complètes les arrêts de ce jour-là (jusqu&apos;à {MAX_BACK_DAYS} jours en arrière). Il n&apos;est pas nécessaire de démarrer la journée.
            </div>
          )}

          {isFuture && (
            <div className="mb-4 rounded-2xl border-[1.5px] border-[var(--turquoise)] bg-[var(--input-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--navy)]">
              Journée à venir — tu vois la tournée prévue, en consultation seule. Les saisies se font le jour même (tu peux regarder jusqu&apos;à {MAX_AHEAD_DAYS} jours en avant).
            </div>
          )}

          {dayState === "closed" && !isPast && (
            <div className="mb-4 flex items-start gap-2.5 rounded-2xl bg-[var(--good-bg)] px-4 py-3.5 text-[13px] font-semibold text-[var(--good)]">
              <CheckIcon className="mt-px h-[18px] w-[18px] flex-none" />
              <span>
                Journée terminée. <span className="font-bold">Démarrée à {startedAt ?? "—"}</span> · <span className="font-bold">terminée à {endedAt ?? "—"}</span>. Bonne soirée !
                <button type="button" onClick={reopenDay} className="mt-2.5 block rounded-[40px] border-2 border-[var(--good)] px-4 py-2 text-[13px] font-bold text-[var(--good)]">Rouvrir ma journée</button>
              </span>
            </div>
          )}

          {loading && <div className="py-6 text-center text-[13px] text-[var(--slate)]">Chargement de ta journée…</div>}

          {!loading && myTour !== null && (
            myTour ? (
              <div className="mb-[14px] rounded-2xl px-4 py-3 text-[15px] font-bold text-white" style={{ background: tourColor(myTourNo ?? 1) }}>
                Ta tournée : {myTour}
                {myRef?.key === refKey && <span className="mt-0.5 block text-[11.5px] font-semibold opacity-90">N° {myRef.ref}</span>}
              </div>
            ) : (
              <div className="mb-[14px] rounded-2xl border-[1.5px] border-[var(--warn)] bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">
                {isPast && stops.length > 0 ? "Journée d'avant la répartition en tournées : tous les arrêts de la ville sont affichés." : "Aucune tournée ne t'est attribuée pour cette journée. Vois avec ton responsable."}
              </div>
            )
          )}

          {!loading && dayState === "idle" && !isPast && !isFuture && allChecks.length > 0 && (
            <div className="mb-[14px] rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
              <span className="mb-2 inline-block rounded-[40px] bg-[var(--good-bg)] px-2.5 py-1 text-[10.5px] font-bold tracking-[0.03em] text-[var(--good)] uppercase">À faire avant de commencer</span>
              <h3 className="mb-2 font-display text-[17px] font-extrabold">Checklist de départ</h3>
              {checklist.length > 0 && (
                <div className="flex flex-col gap-2">
                  {checklist.map((item) => (
                    <CheckRow key={item.id} label={item.label} checked={depChecked.has(item.id)} onChange={() => toggleDep(item.id)} />
                  ))}
                </div>
              )}
              {passageChecks.length > 0 && (
                <>
                  <div className="mt-3.5 mb-2 text-[12px] font-bold text-[var(--slate)]">Pour les partenaires d&apos;aujourd&apos;hui</div>
                  <div className="flex flex-col gap-2">
                    {passageChecks.map((item) => {
                      const meta = PASSAGE_ITEMS.find((p) => p.k === item.k)!;
                      return (
                        <CheckRow
                          key={item.id}
                          label={item.label}
                          sub={item.sub}
                          checked={depChecked.has(item.id)}
                          onChange={() => toggleDep(item.id)}
                          icon={
                            <span className="flex h-7 w-7 flex-none items-center justify-center rounded-full" style={{ background: meta.bg, color: meta.fg }}>
                              <PassageIcon k={item.k} size={16} />
                            </span>
                          }
                        />
                      );
                    })}
                  </div>
                </>
              )}
              <div className="mt-2 text-center text-[11.5px] text-[var(--slate)]">{depDone ? "Checklist complète — prête à démarrer." : `${allChecks.filter((c) => depChecked.has(c.id)).length} / ${allChecks.length} points validés.`}</div>
            </div>
          )}

          {dayState !== "closed" && !isPast && !isFuture && (
            <div className="mb-[18px] rounded-[20px] bg-[var(--navy-deep)] px-5 py-[18px] text-[var(--panel-fg)] shadow-[var(--shadow)]">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-display text-base font-extrabold">{dayState === "running" ? "Journée en cours" : "Journée pas encore démarrée"}</div>
                  <div className="mt-[3px] text-xs text-[var(--panel-fg-dim)]">{stops.length === 0 && !loading ? "Aucun arrêt planifié aujourd'hui" : `${stops.length} arrêts prévus aujourd'hui`}{plannedStart ? ` · départ prévu à ${plannedStart}` : ""}</div>
                </div>
                {dayState === "running" && startedAt && (
                  <div className="text-right">
                    <div className="text-[10.5px] font-bold tracking-[0.04em] text-[var(--panel-fg-dim)] uppercase">Démarrée à</div>
                    <div className="font-display text-[26px] leading-none font-extrabold tabular-nums">{startedAt}</div>
                  </div>
                )}
              </div>
              {dayState === "idle" ? (
                <>
                  <div className="relative">
                    {!depDone && <span title="Checklist de départ requise" className="absolute top-0 right-2.5 z-[2] flex h-[22px] w-[22px] -translate-y-[40%] items-center justify-center rounded-full border-2 border-[var(--navy-deep)] bg-[var(--critical)] text-xs font-extrabold text-white shadow">!</span>}
                    <button type="button" disabled={!depDone || loading} onClick={startDay} className="mt-3.5 flex w-full items-center justify-center gap-2 rounded-[40px] bg-[var(--turquoise)] p-4 font-display text-[17px] font-bold text-[#04262e] disabled:cursor-not-allowed disabled:bg-white/[0.18] disabled:text-white/50">
                      <Icon className="h-[18px] w-[18px]" sw={2}><path d="M6 4 L20 12 L6 20 Z" /></Icon>
                      Démarrer ma journée
                    </button>
                  </div>
                  {!depDone && <div className="mt-2 text-center text-[11.5px] text-[var(--panel-fg-dim)]">Coche tous les points de la checklist de départ pour débloquer ta journée.</div>}
                </>
              ) : (
                <>
                  <button type="button" disabled={remaining > 0} onClick={closeDay} className="mt-3.5 flex w-full items-center justify-center gap-2 rounded-[40px] bg-[var(--panel-fg)] p-4 font-display text-[17px] font-bold text-[var(--navy-deep)] disabled:cursor-not-allowed disabled:bg-white/[0.18] disabled:text-white/50">
                    <Icon className="h-[18px] w-[18px]" sw={2}><rect x="4" y="4" width="16" height="16" rx="3" /></Icon>
                    Clôturer ma journée
                  </button>
                  {remaining > 0 && <div className="mt-2 text-center text-[11.5px] text-[var(--panel-fg-dim)]">{remaining} arrêt{remaining > 1 ? "s" : ""} restent à renseigner</div>}
                </>
              )}
            </div>
          )}

          <div className="mb-3 flex items-center justify-between px-0.5">
            <span className="text-[12.5px] font-bold">{doneCount} / {realStops.length} traitées</span>
            <span className="mx-2.5 h-[7px] flex-1 overflow-hidden rounded-[5px] bg-[var(--todo-bg)]">
              <span className="block h-full rounded-[5px] bg-[var(--good)] transition-[width]" style={{ width: `${realStops.length ? Math.round((doneCount / realStops.length) * 100) : 0}%` }} />
            </span>
          </div>

          <button type="button" onClick={() => setMapOpen((v) => !v)} className="mb-3 flex w-full items-center gap-[9px] rounded-[14px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-3.5 py-3 text-[13px] font-bold text-[var(--navy)] shadow-[var(--shadow)]">
            <Icon className="h-4 w-4 flex-none text-[var(--turquoise)]"><path d="M12 21 C 8 16.5, 5 13, 5 9.5 A7 7 0 0 1 19 9.5 C 19 13, 16 16.5, 12 21 Z" /><circle cx="12" cy="9.5" r="2.3" /></Icon>
            Voir l&apos;itinéraire du jour
            <Icon className={`ml-auto h-3.5 w-3.5 transition-transform ${mapOpen ? "rotate-180" : ""}`} sw={2}><path d="M6 9 L12 15 L18 9" /></Icon>
          </button>
          {mapOpen && (
            <div className="mb-3 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-3.5 shadow-[var(--shadow)]">
              {mapPts.length > 1 ? (
                <RouteMap points={mapPts} line={mapLine} height={300} />
              ) : (
                <div className="flex h-[160px] items-center justify-center text-[12.5px] text-[var(--slate)]">{stops.length === 0 ? "Aucun arrêt à afficher." : "Chargement de la carte…"}</div>
              )}
              <p className="mt-2 text-[11px] leading-[1.4] text-[var(--slate)] italic">Ordre de la tournée sur fond OpenStreetMap. Le bouton « Y aller » de chaque arrêt lance la navigation.</p>
            </div>
          )}

          <div className="flex flex-col gap-3">
            {stops.map((s, i) => {
              const done = s.status !== "todo";
              const isPause = s.kind === "pause";
              const isMission = s.kind === "mission";
              const badge = isPause ? "Pause" : s.status === "collecte" ? (s.kind === "stock" ? (s.stockIn ? "Déposé" : "Pris") : s.kind === "dropoff" ? "Déposé" : s.kind === "dechetterie" ? "Confirmé" : isMission ? "Fait" : "Collecté") : s.status === "annule" ? "Annulé" : isMission ? "Mission" : "À faire";
              const borderCls = isPause ? "border-l-[3px] border-dashed border-l-[var(--muted)]" : s.kind === "stock" ? "border-l-[3px] border-l-[var(--stock-accent)]" : s.kind === "dropoff" ? "border-l-[3px] border-l-[var(--dropoff)]" : s.kind === "exceptionnel" ? "border-l-[3px] border-l-[var(--exc-accent)]" : s.kind === "dechetterie" ? "border-l-[3px] border-l-[#6b7f3a]" : isMission ? "border-l-[3px] border-l-[#c2410c]" : "";
              const iconCls = isPause ? "bg-[var(--todo-bg)] text-[var(--slate)]" : s.kind === "stock" ? "bg-[var(--stock-accent-bg)] text-[var(--stock-accent)]" : s.kind === "dropoff" ? "bg-[var(--dropoff-bg)] text-[var(--dropoff)]" : s.kind === "exceptionnel" ? "bg-[var(--exc-accent-bg)] text-[var(--exc-accent)]" : s.kind === "dechetterie" ? "bg-[#6b7f3a1a] text-[#6b7f3a]" : isMission ? "bg-[#c2410c1a] text-[#c2410c]" : "bg-[var(--todo-bg)] text-[var(--slate)]";
              const badgeCls = isPause ? "bg-[var(--todo-bg)] text-[var(--slate)]" : s.status === "collecte" ? (s.kind === "dropoff" ? "bg-[var(--dropoff-bg)] text-[var(--dropoff)]" : "bg-[var(--good-bg)] text-[var(--good)]") : s.status === "annule" ? "bg-[var(--critical-bg)] text-[var(--critical)]" : "bg-[var(--todo-bg)] text-[var(--slate)]";
              const canReorder = !done && !isPast && !isFuture && dayState !== "closed"; // flèches monter / descendre
              const orderCls = s.status === "collecte" ? "bg-[var(--good-bg)] text-[var(--good)]" : s.status === "annule" ? "bg-[var(--critical-bg)] text-[var(--critical)]" : "bg-[var(--todo-bg)] text-[var(--navy)]";
              return (
                <div key={s.id}>
                  <div className={`rounded-[18px] border border-[var(--border)] bg-[var(--card)] px-4 py-3.5 shadow-[var(--shadow)] ${borderCls}`}>
                    <div
                      className={`flex items-center gap-3 ${isPause ? "" : "cursor-pointer"}`}
                      onClick={() => {
                        if (isPause) return;
                        if (isFuture) return; // jour à venir : consultation seule
                        if (dayState !== "running" && !isPast) {
                          if (dayState === "idle") showToast("Démarrez votre journée pour saisir une collecte.");
                          return;
                        }
                        if (!done) setOpenIdx(openIdx === i ? null : i);
                      }}
                    >
                      <span className="flex flex-none flex-col items-center gap-[5px]">
                        <span className={`flex h-[26px] w-[26px] items-center justify-center rounded-full font-display text-[12.5px] font-extrabold ${orderCls}`}>{i + 1}</span>
                        <span className={`flex h-5 w-5 items-center justify-center rounded-full ${iconCls}`}>
                          <Icon>{isPause ? <path d="M6 3 V7 M18 3 V7 M4 7 H20 L19 20 H5 Z" /> : CAT_PATHS[s.cat] || CAT_PATHS.default}</Icon>
                        </span>
                      </span>
                      <span className="min-w-0 flex-1">
                        <div className="mb-0.5 text-[9.5px] font-bold tracking-[0.05em] text-[var(--slate)] uppercase">{isPause ? "Pause à" : s.kind === "dropoff" ? "Dépose prévue à" : s.kind === "stock" ? (s.stockIn ? "Dépose au stock prévue à" : "Prise prévue à") : s.kind === "dechetterie" ? "Déchetterie prévue à" : isMission ? "Mission prévue à" : "Collecte prévue à"}</div>
                        <div className="font-display text-[19px] leading-none font-black text-[var(--navy)]">{windowOf(s.time) || "—"}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[15.5px] leading-tight font-bold text-[var(--navy)]">
                          <span>{s.name}</span>
                          <PassageBadges passage={s.passage} size={22} />
                        </div>
                        {!isPause && s.teamNote && (
                          <div className="mt-1 inline-block max-w-full rounded-lg border border-[#e2b93b] bg-[#fff4c9] px-2.5 py-1.5 text-[13.5px] leading-[1.3] font-semibold text-[#5b4300]">💬 {s.teamNote}</div>
                        )}
                        {!isPause && (s.teamFiles ?? []).length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {(s.teamFiles ?? []).map((f) => (
                              <button
                                key={f.path}
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openPrivateFile(supabase, f.path).then((err) => err && showToast("Ouverture impossible : " + err));
                                }}
                                className="flex max-w-full min-h-[40px] items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-1.5 text-left text-[13px] font-semibold text-[var(--navy)]"
                              >
                                <span>📎</span>
                                <span className="truncate">{f.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        {!isPause && s.declared && s.status !== "collecte" && (
                          <div className="mt-1 rounded-lg border border-[var(--border)] bg-[#e3f5f9] px-2.5 py-1.5 text-[13px] leading-[1.35] text-[#04262e]">
                            <b>📦 Don déclaré par le partenaire</b>
                            {s.declared.items.length > 0 && <span> : {s.declared.items.map((i) => (i.name && i.quantity ? `${i.name} × ${i.quantity}` : `${i.denree} ${i.kg} kg`)).join(" · ")}{s.declared.value ? ` · valeur ${s.declared.value} €` : ""} — à revalider à la collecte.</span>}
                            {s.declared.items.length === 0 && s.declared.value ? <span> : valeur {s.declared.value} €.</span> : null}
                            {s.declared.note && <div className="mt-0.5 italic">« {s.declared.note} »</div>}
                            {s.declared.files.length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1.5">
                                {s.declared.files.map((f) => (
                                  <button
                                    key={f.path}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void openPrivateFile(supabase, f.path).then((err) => err && showToast("Ouverture impossible : " + err));
                                    }}
                                    className="flex max-w-full min-h-[40px] items-center gap-1.5 rounded-lg border border-[var(--border)] bg-white px-2.5 py-1.5 text-left text-[13px] font-semibold text-[var(--navy)]"
                                  >
                                    <span>📎</span>
                                    <span className="truncate">{f.name}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                        {pendingIds.has(s.id) && <div className="mt-1 inline-block rounded-lg bg-[var(--warn-bg)] px-2 py-1 text-[11.5px] font-bold text-[var(--warn)]">⏳ En attente d&apos;envoi</div>}
                        <div className="text-[12px] text-[var(--slate)]">{s.cat}</div>
                        {!isPause && !done && (dayState === "running" || isPast) && openIdx !== i && <div className="mt-1 text-[11.5px] font-bold text-[var(--turquoise)]">Touchez pour saisir cet arrêt</div>}
                      </span>
                      {/* avec les flèches, l'étiquette « À faire » et le chevron laissent la place au nom sur téléphone */}
                      {!canReorder && <span className={`rounded-[40px] px-[9px] py-[5px] text-[10.5px] font-bold tracking-[0.02em] whitespace-nowrap uppercase ${badgeCls}`}>{badge}</span>}
                      {!canReorder && !isPause && !done && !isFuture && (isPast || dayState !== "closed") && (
                        <Icon className={`h-4 w-4 flex-none text-[var(--slate)] transition-transform ${openIdx === i ? "rotate-180" : ""}`} sw={2}><path d="M6 9 L12 15 L18 9" /></Icon>
                      )}
                      {canReorder && (
                        <span className="flex flex-none flex-col gap-1.5">
                          {([-1, 1] as const).map((dir) => (
                            <button
                              key={dir}
                              type="button"
                              aria-label={dir < 0 ? `Faire monter ${s.name}` : `Faire descendre ${s.name}`}
                              disabled={moving || openIdx !== null || neighbour(i, dir) < 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                void moveStop(i, dir);
                              }}
                              className="flex h-10 w-10 items-center justify-center rounded-xl border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] text-[var(--navy)] disabled:opacity-25"
                            >
                              <Icon className="h-5 w-5" sw={2.4}><path d={dir < 0 ? "M12 19 V5 M6 11 L12 5 L18 11" : "M12 5 V19 M6 13 L12 19 L18 13"} /></Icon>
                            </button>
                          ))}
                        </span>
                      )}
                    </div>

                    {!isPause && (!isMission || !!s.address) && (
                    <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--input-bg)] p-2.5">
                      <span className="flex min-w-0 flex-1 items-start gap-2 text-[12.5px] leading-[1.35] font-semibold text-[var(--navy)]">
                        <Icon className="mt-0.5 h-4 w-4 flex-none text-[var(--turquoise)]"><path d="M12 21 C 8 16.5, 5 13, 5 9.5 A7 7 0 0 1 19 9.5 C 19 13, 16 16.5, 12 21 Z" /><circle cx="12" cy="9.5" r="2.3" /></Icon>
                        <span>{s.address || "Adresse non renseignée"}</span>
                      </span>
                      <a href={`https://www.google.com/maps?q=${encodeURIComponent(s.address)}`} target="_blank" rel="noopener noreferrer" className="flex min-h-[40px] flex-none items-center gap-1.5 rounded-[40px] bg-[var(--turquoise)] px-4 py-2 text-[13px] font-bold whitespace-nowrap text-[#04262e]">
                        <Icon className="h-3.5 w-3.5" sw={2.2}><path d="M7 17 L17 7 M9 7 H17 V15" /></Icon>
                        Y aller
                      </a>
                    </div>
                    )}
                    {!isPause && !isMission && s.kind !== "stock" && s.kind !== "dechetterie" && (
                      <div className="mt-2 flex flex-wrap gap-2">
                        {s.phones.length === 0 ? (
                          <span className="text-[12px] text-[var(--muted)]">Aucun numéro renseigné pour cet arrêt</span>
                        ) : (
                          s.phones.map((ph) => (
                            <a key={ph.tel} href={telHref(ph.tel)} className="flex min-h-[44px] items-center gap-2 rounded-[40px] border-[1.5px] border-[var(--good)] bg-[var(--good-bg)] px-4 py-2 text-[13px] font-bold text-[var(--good)]" aria-label={`Appeler ${ph.label} au ${ph.tel}`}>
                              <Icon className="h-4 w-4 flex-none" sw={2}><path d="M5 4 H9 L11 9 L8.5 10.5 A11 11 0 0 0 13.5 15.5 L15 13 L20 15 V19 A2 2 0 0 1 18 21 A16 16 0 0 1 3 6 A2 2 0 0 1 5 4 Z" /></Icon>
                              <span className="flex flex-col leading-tight">
                                <span className="text-[11px] font-semibold opacity-80">{ph.label}</span>
                                <span className="tabular-nums">{ph.tel}</span>
                              </span>
                            </a>
                          ))
                        )}
                      </div>
                    )}
                    {s.comment && (
                      <div className="mt-2 flex items-start gap-2 rounded-xl bg-[var(--exc-accent-bg)] px-3 py-2.5 text-[12.5px] leading-[1.45] font-semibold text-[var(--navy)]">
                        <Icon className="mt-px h-3.5 w-3.5 flex-none text-[var(--exc-accent)]"><path d="M4 5 H20 V16 H9 L5 19 V16 H4 Z" /></Icon>
                        <span>{s.comment}</span>
                      </div>
                    )}
                    {(s.accessDetails || s.sitePhoto) && (
                      <>
                        <button type="button" onClick={() => setAccessOpen(toggle(accessOpen, i))} className="mt-2 flex min-h-[44px] w-full items-center gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-left text-[13px] font-bold text-[var(--navy)]">
                          <Icon className="h-4 w-4 flex-none text-[var(--turquoise)]"><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10 V7 A4 4 0 0 1 16 7 V10" /></Icon>
                          <span>Conditions d&apos;accès</span>
                          {s.access.length > 0 && (
                            <span className="flex gap-1.5 text-[var(--slate)]">
                              {s.access.map((a) => (
                                <span key={a} title={ACCESS_LABELS[a]}><Icon className="h-4 w-4">{ACCESS_PATHS[a]}</Icon></span>
                              ))}
                            </span>
                          )}
                          <Icon className={`ml-auto h-4 w-4 flex-none text-[var(--slate)] ${accessOpen.has(i) ? "rotate-180" : ""}`} sw={2}><path d="M6 9 L12 15 L18 9" /></Icon>
                        </button>
                        {accessOpen.has(i) && <div className="mt-[7px] rounded-[10px] border border-[var(--border)] bg-[var(--input-bg)] px-[11px] py-[9px] text-[11.5px] leading-[1.5] text-[var(--slate)]">
                          {s.accessDetails}
                          {s.sitePhoto && sitePhotoUrls[s.sitePhoto] && (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={sitePhotoUrls[s.sitePhoto]} alt="Lieu de collecte" className="mt-2 max-h-40 w-full rounded-lg object-cover" />
                          )}
                        </div>}
                      </>
                    )}
                    {s.status === "collecte" && <div className="mt-2 border-t border-[var(--border)] pt-2 text-xs text-[var(--slate)]">{summary(s)}</div>}
                    {s.status === "annule" && <div className="mt-2 border-t border-[var(--border)] pt-2 text-xs text-[var(--slate)]">Motif : <strong className="text-[var(--navy)]">{s.result?.motif || "annulé depuis le planning"}</strong></div>}

                    {!done && (dayState === "running" || isPast) && openIdx === i && <StopPanel stops={stops} index={i} subs={mergeBareme(s.cat, baremes, subList.filter((x) => x.partner_id === s.partnerId))} onDone={(r, st) => finishStop(i, r, st)} onUpload={uploadStopPhoto} />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {view === "semaine" && (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 pb-1">
            <button type="button" aria-label="Semaine précédente" disabled={weekOffset <= 0} onClick={() => { setWeekOffset(0); setWeekOpen(null); }} className="flex h-8 w-8 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] text-[16px] font-bold text-[var(--navy)] disabled:opacity-30">‹</button>
            <div className="text-center">
              <div className="text-[13.5px] font-bold text-[var(--navy)]">{weekOffset === 0 ? "Cette semaine" : "Semaine prochaine"}</div>
              <div className="text-[11.5px] text-[var(--slate)]">
                du {week[0].dom} {new Date(week[0].key + "T12:00:00").toLocaleDateString("fr-FR", { month: "long" })} au {new Date(new Date(week[0].key + "T12:00:00").getTime() + 6 * 86400000).toLocaleDateString("fr-FR", { day: "numeric", month: "long" })}
              </div>
            </div>
            <button type="button" aria-label="Semaine suivante" disabled={weekOffset >= 1} onClick={() => { setWeekOffset(1); setWeekOpen(null); }} className="flex h-8 w-8 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] text-[16px] font-bold text-[var(--navy)] disabled:opacity-30">›</button>
          </div>
          {week.map((w, idx) => {
            const list = w.status === "today" ? todayWeekStops : w.stops;
            const expanded = weekOpen === idx;
            return (
              <div key={idx}>
                <div
                  onClick={() => (w.status === "today" ? setView("jour") : setWeekOpen(expanded ? null : idx))}
                  className={`flex cursor-pointer items-center gap-3.5 border border-[var(--border)] bg-[var(--card)] px-4 py-3.5 ${expanded ? "rounded-t-2xl border-b-transparent" : "rounded-2xl shadow-[var(--shadow)]"} ${w.status !== "today" ? "opacity-55" : ""}`}
                >
                  <div className="w-11 flex-none text-center">
                    <div className="text-[10.5px] font-bold text-[var(--slate)] uppercase">{w.dow}</div>
                    <div className="font-display text-xl font-black text-[var(--navy)]">{w.dom}</div>
                  </div>
                  <div className="flex-1">
                    <div className="text-[13.5px] font-bold text-[var(--navy)]">{w.title}</div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--slate)]">{list.length} arrêt(s) prévu(s)</div>
                  </div>
                  <span className={`rounded-[40px] px-2.5 py-[5px] text-[10.5px] font-bold uppercase ${w.status === "today" ? "bg-[var(--turquoise)] text-[#04262e]" : "bg-[var(--todo-bg)] text-[var(--slate)]"}`}>
                    {w.status === "today" ? "Aujourd'hui" : w.status === "past" ? "Terminée" : "À venir"}
                  </span>
                </div>
                {expanded && (
                  <div className="-mt-px flex flex-col rounded-b-2xl border border-t-0 border-[var(--border)] bg-[var(--card)] px-4 pt-1.5 pb-3.5 shadow-[var(--shadow)]">
                    <p className="mt-0.5 mb-2 text-[11px] text-[var(--slate)] italic">{w.status === "upcoming" ? "Tournée à venir — lecture seule." : "Lecture seule — clôturez la journée en cours pour déverrouiller cette tournée."}</p>
                    {w.key >= minIso && w.key <= maxIso && (
                      <button type="button" onClick={() => { setDayIso(w.key); setView("jour"); }} className="mb-1.5 self-start rounded-[40px] bg-[var(--navy-deep)] px-3 py-1.5 text-[11.5px] font-bold text-[var(--panel-fg)]">
                        Ouvrir cette journée
                      </button>
                    )}
                    {list.map((st, k) => (
                      <div key={k} className="border-t border-[var(--border)] py-[9px] text-[13px] text-[var(--slate)] first-of-type:border-t-0">
                        <div className="flex items-center gap-3.5">
                          <span className="w-[42px] flex-none font-bold text-[var(--navy)] tabular-nums">{st.t}</span>
                          <span className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-[var(--todo-bg)] text-[var(--slate)]">
                            <Icon>{CAT_PATHS[st.c] || CAT_PATHS.default}</Icon>
                          </span>
                          <span className="flex-1 truncate font-semibold text-[var(--navy)]">{st.n}</span>
                          <span className="flex-none text-[11.5px]">{st.c}</span>
                        </div>
                        {st.note.map((n, j) => (
                          <p key={j} className="mt-1.5 ml-[56px] rounded-lg bg-[var(--exc-accent-bg)] px-2.5 py-1.5 text-[12px] leading-[1.4] font-semibold whitespace-pre-line text-[var(--navy)]">💬 {n}</p>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {view === "stock" && <StockView cityId={cityId} onPlanned={() => setReloadTick((t) => t + 1)} />}

      {view === "camion" && (
        <div>
          <p className="mb-3 text-[12.5px] leading-[1.5] text-[var(--slate)]">{vehicle?.rented ? "Véhicule loué : l'entretien est assuré par le loueur. Il reste le tour complet en photo, tous les lundis matin, comme un état des lieux de location, et les tickets de frais." : "Suivi de l'entretien du camion. Tour complet en photo tous les lundis, comme un état des lieux de location, plus un contrôle d'usage courant."}</p>
          <div className="mb-4 flex items-center gap-2.5 rounded-[14px] bg-[var(--navy-deep)] px-3.5 py-[11px] text-[12.5px] text-[var(--panel-fg)]">
            <Icon className="h-5 w-5 flex-none" sw={1.7}><path d="M2 16 V8.5 L5 5 H12 V16" /><path d="M12 9 H16 L19.5 12.5 V16" /><path d="M1 16 H21" /><circle cx="6.5" cy="16" r="2.2" /><circle cx="16.5" cy="16" r="2.2" /></Icon>
            <span>{vehicle ? <><strong>{vehicle.name}</strong>{vehicle.plate ? ` — ${vehicle.plate}` : ""} · véhicule de la flotte</> : myTour !== null ? "Aucun véhicule ne t'est attribué pour cette journée." : "Aucun véhicule enregistré pour l'instant (ajoutez-en un dans Flotte)."}</span>
          </div>

          <div className="mb-3.5 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
            <span className="mb-2 inline-block rounded-[40px] bg-[var(--good-bg)] px-2.5 py-1 text-[10.5px] font-bold tracking-[0.03em] text-[var(--good)] uppercase">Cette semaine</span>
            <h3 className="mb-1 font-display text-[17px] font-extrabold">État des lieux du lundi</h3>
            <p className="mb-3.5 text-xs leading-[1.5] text-[var(--slate)]">Semaine du {thisMonday.getDate()} — à faire en début de semaine. Aucune photo n&apos;est requise le reste de la semaine.</p>
            {truckDone ? (
              <div className="flex items-center gap-2.5 rounded-[14px] bg-[var(--good-bg)] px-[15px] py-[13px] text-[13px] font-semibold text-[var(--good)]">
                <CheckIcon className="h-[18px] w-[18px] flex-none" />
                <span>{truckDone}</span>
              </div>
            ) : (
              <>
                <div className="mb-3.5 grid grid-cols-3 gap-2.5">
                  {TRUCK_SLOTS.map((slot, idx) => {
                    const preview = truckPreviews[idx];
                    return (
                      <div key={slot.key} className="flex flex-col items-center gap-1.5">
                        <label className={`relative flex aspect-[4/3] w-full cursor-pointer items-center justify-center overflow-hidden rounded-xl border-[1.5px] ${preview ? "border-solid border-transparent" : "border-dashed border-[var(--border)] bg-[var(--input-bg)] text-[var(--slate)]"}`}>
                          {preview ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={preview} alt={slot.label} className="h-full w-full object-cover" />
                          ) : truckBusy === idx ? (
                            <span className="text-xs font-bold">…</span>
                          ) : (
                            <CameraIcon className="h-5 w-5" />
                          )}
                          <input
                            type="file"
                            accept="image/*"
                            capture="environment"
                            hidden
                            disabled={truckBusy !== null}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              e.target.value = "";
                              if (f) pickTruckPhoto(idx, f);
                            }}
                          />
                        </label>
                        <span className="text-center text-[10.5px] leading-[1.2] font-bold text-[var(--navy)]">{slot.label}</span>
                      </div>
                    );
                  })}
                </div>
                <button type="button" disabled={truckPhotoCount !== TRUCK_SLOTS.length} onClick={validateTruck} className="w-full rounded-[40px] bg-[var(--good)] p-3 font-display text-[14.5px] font-bold text-white disabled:opacity-50">
                  Valider l&apos;état du camion
                </button>
                <div className="mt-2 text-center text-[11.5px] text-[var(--slate)]">
                  {truckPhotoCount === TRUCK_SLOTS.length ? "Photos complètes — vous pouvez valider l'état du camion." : `${truckPhotoCount} / ${TRUCK_SLOTS.length} photos prises.`}
                </div>
              </>
            )}
          </div>

          {vehicle?.rented && <p className="mb-3.5 rounded-[14px] bg-[var(--track)] px-3.5 py-3 text-[12.5px] font-semibold text-[var(--slate)]">Véhicule loué : l&apos;entretien est géré par le loueur. Restent à faire : les photos du lundi matin et les tickets de frais (carburant, lavage…).</p>}
          <div className={vehicle?.rented ? "pointer-events-none opacity-40 grayscale select-none" : ""} aria-disabled={vehicle?.rented || undefined} inert={vehicle?.rented || undefined}>
          <div className="mb-3.5 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
            <span className="mb-2 inline-block rounded-[40px] bg-[var(--todo-bg)] px-2.5 py-1 text-[10.5px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Contrôle d&apos;usage</span>
            <h3 className="mb-1 font-display text-[17px] font-extrabold">Entretien courant</h3>
            <p className="mb-3.5 text-xs leading-[1.5] text-[var(--slate)]">À vérifier chaque lundi en même temps que le tour photo.</p>
            <div className="flex flex-col gap-2">
              {TRUCK_CHECKS.map((c) => <CheckRow key={c.key} label={c.label} checked={!!doneChecks[c.key]} onChange={() => toggleCheck(c.key)} />)}
            </div>
          </div>

          <div className="mb-3.5 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
            <span className="mb-2 inline-block rounded-[40px] bg-[var(--todo-bg)] px-2.5 py-1 text-[10.5px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Suivi garage</span>
            <h3 className="mb-1 font-display text-[17px] font-extrabold">Révisions programmées</h3>
            <p className="mb-3.5 text-xs leading-[1.5] text-[var(--slate)]">Coché par l&apos;admin ou le logisticien une fois la révision effectuée en garage.</p>
            <div className="flex flex-col gap-2">
              {TRUCK_REVISIONS.map((r) => <CheckRow key={r.key} label={r.label} checked={!!doneChecks[r.key]} onChange={() => toggleCheck(r.key)} />)}
            </div>
          </div>
          </div>

          <div className="mb-3.5 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
            <span className="mb-2 inline-block rounded-[40px] bg-[var(--todo-bg)] px-2.5 py-1 text-[10.5px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Frais camion</span>
            <h3 className="mb-1 font-display text-[17px] font-extrabold">Tickets &amp; factures</h3>
            <p className="mb-3.5 text-xs leading-[1.5] text-[var(--slate)]">Carburant, lavage, petites réparations… prenez le ticket en photo, il remonte dans la fiche véhicule de l&apos;admin.</p>
            <div className="mb-2.5 flex flex-wrap gap-2">
              {receipts.map((rc) => (
                <div key={rc.id} className="flex w-14 flex-col items-center gap-1">
                  {rc.preview ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={rc.preview} alt="Ticket" className="h-14 w-14 flex-none rounded-xl object-cover" />
                  ) : (
                    <div className={thumbCls}><CameraIcon /></div>
                  )}
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="€"
                    value={rc.amount}
                    onChange={(e) => setReceipts((list) => list.map((x) => (x.id === rc.id ? { ...x, amount: e.target.value } : x)))}
                    onBlur={() => saveReceiptAmount(rc.id, rc.amount)}
                    className="w-14 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-0.5 py-[3px] text-center text-[10.5px] text-[var(--navy)]"
                  />
                </div>
              ))}
            </div>
            <label className="flex h-14 w-14 cursor-pointer items-center justify-center rounded-xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--input-bg)] text-[var(--slate)]">
              <CameraIcon />
              <input
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) addReceipt(f);
                }}
              />
            </label>
          </div>
        </div>
      )}

      {toast && <div className="fixed right-[18px] bottom-[18px] left-[18px] z-50 mx-auto max-w-[424px] rounded-[14px] bg-[var(--navy-deep)] px-4 py-3 text-center text-[12.5px] font-semibold text-[var(--panel-fg)] shadow-[var(--shadow)]">{toast}</div>}
    </div>
  );
}
