"use client";

import HalfHourSelect from "@/components/HalfHourSelect";
import { ceil30, hm, step10, toHHMM, windowOfMin } from "@/lib/timewin";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { geocode, toKm, type LatLng } from "@/lib/geocode";
import { openPrivateFile, uploadPrivateFile, uploadPrivatePhoto, type TeamFile, signedUrls } from "@/lib/photos";
import { useCity } from "@/components/admin/CityContext";
import { PassageBadges, type Passage } from "@/components/PassageIcons";
import AdminStopModal from "@/components/planning/AdminStopModal";
import dynamic from "next/dynamic";
import Link from "next/link";
import type { MapPath, MapPoint } from "@/components/RouteMap";
import { useTourMap } from "@/components/planning/useTourMap";
import PonctuelsDuJour from "@/components/planning/PonctuelsDuJour";
import { NO_TOUR_COLOR, tourColor } from "@/lib/tourStyle";
import { formatCreneaux, slotsForDate, type Creneaux } from "@/lib/creneaux";
import { canPlan } from "@/lib/roles";
import DayLinks from "@/components/planning/DayLinks";
import TourBoard, { type BoardPlace } from "@/components/planning/TourBoard";
import { useDayTours } from "@/components/planning/useDayTours";
import { fleetQuery, toFleet, tourName, type TourVehicle } from "@/lib/tournees";

const RouteMap = dynamic(() => import("@/components/RouteMap"), {
  ssr: false,
  loading: () => <div className="flex h-[340px] items-center justify-center rounded-xl bg-[var(--input-bg)] text-[12.5px] text-[var(--slate)]">Chargement de la carte…</div>,
});
const TRAFFIC_FACTOR = 1.15; // city traffic margin applied to the raw road durations

type Kind = "partner" | "dropoff" | "stock" | "exceptionnel" | "demande_client" | "pause" | "dechetterie" | "mission";
type Status = "planifie" | "annule";
type Coords = { x: number; y: number };
type Stop = {
  id: string;
  name: string;
  cat: string;
  kind: Kind;
  duration: number;
  status: Status;
  dbStatus: string;
  comment?: string;
  address: string;
  partnerId: string | null;
  beneficiaryId: string | null;
  label: string | null;
  photoPaths: string[];
  passage?: Passage;
  creneaux?: Creneaux;
  stockIn?: boolean; // arrêt « Dépôt stock » = dépose au stock (et non prise)
  teamNote?: string | null; // commentaire d'équipe « à la volée », visible tout de suite par le logisticien (migration 073)
  teamNoteAt?: string | null;
  declared?: { text: string; files: number; value?: number | null }; // don déclaré par le partenaire depuis son lien (migration 085)
  teamFiles?: TeamFile[]; // fichiers joints à l'arrêt par l'équipe (migration 074)
  fixedTime?: string | null; // heure d'arrivée fixée à la main (« HH:MM »), vide = calculée (migration 077)
};
type StopC = Stop & { coords: Coords };
type EnrichedStop = StopC & { scheduledTime: string | null; travelFromPrev: number; travelKmFromPrev: number; arrivalMin?: number; waitMin?: number; lateBy?: number };
type ChecklistItem = { id: string; label: string };
type Place = { key: string; kind: "partner" | "dropoff" | "stock" | "dechetterie"; name: string; cat: string; address: string; partnerId: string | null; beneficiaryId: string | null; passage?: Passage; creneaux?: Creneaux; regulier?: boolean; citizen?: boolean; duration?: number; direction?: "entree" };
// Partenaire régulier passant par un Link bénévole sur chacun de ses créneaux (case « Link bénévole systématique » de la fiche)
type LinkReminder = { partnerId: string; name: string; creneaux: Creneaux; linked: boolean };
type DbRel = { name: string; category: string | null; address: string | null; passage?: Passage | null; creneaux?: Creneaux | null };
type DbCollecte = {
  id: string;
  kind: Kind;
  stock_direction?: string | null;
  partner_id: string | null;
  beneficiary_id: string | null;
  label: string | null;
  comment: string | null;
  status: string;
  duration_min: number;
  photo_paths: string[] | null;
  scheduled_time: string | null;
  partners: DbRel | DbRel[] | null;
  beneficiaries: DbRel | DbRel[] | null;
};
type WeekLine = { date: string; time: string | null; name: string; status: string; tourNo: number | null };
type PartnerReq = {
  id: string;
  partner_id: string;
  wished_date: string;
  wished_time: string | null;
  denree: string | null;
  volume_kg: number | null;
  comment: string | null;
  partners: { name: string } | { name: string }[] | null;
};

const DEFAULT_DAY_START = 9 * 60; // 09:00, adjustable per day (day_settings)
const LUNCH_RESUME_FLOOR = 14 * 60; // la reprise après la pause ne se fait jamais avant 14h
const LUNCH_DEFAULT_DURATION = 30; // durée mini par défaut à l'ajout, modifiable comme la durée de n'importe quel arrêt
const HARD_LIMIT = 18 * 60;
const DEPOT_NAME = "Entrepôt Linkee"; // the depot address depends on the city (cities.depot_address)
const depotInPlace = (address: string): Place => ({ key: "depot_in", kind: "stock", direction: "entree", name: `${DEPOT_NAME} — dépose`, cat: "Dépôt stock", address, partnerId: null, beneficiaryId: null });
const depotPlace = (address: string): Place => ({ key: "depot", kind: "stock", name: DEPOT_NAME, cat: "Dépôt stock", address, partnerId: null, beneficiaryId: null });

// Passage déchetterie : un seul lieu fixe, créneau hebdomadaire par défaut (mardi + mercredi) — pas de fiche
// dédiée, contrairement aux partenaires/bénéficiaires, donc adresse et créneaux sont ici des constantes.
const DECHETTERIE_NAME = "Déchetterie";
const DECHETTERIE_ADDRESS = "11 Av. du Dr Schweitzer, 69330 Meyzieu";
const DECHETTERIE_CRENEAUX: Creneaux = { mar: [{ open: "09:00", close: "10:00" }], mer: [{ open: "10:00", close: "11:00" }] };
const DECHETTERIE_PLACE: Place = { key: "dechetterie", kind: "dechetterie", name: DECHETTERIE_NAME, cat: "Déchetterie", address: DECHETTERIE_ADDRESS, partnerId: null, beneficiaryId: null, creneaux: DECHETTERIE_CRENEAUX };

const DENREE_OPTIONS = ["Secs", "Fruits et légumes", "Produits frais", "Plats préparés", "Boulangerie"];
const DOW_NAMES = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"];
const MONTH_NAMES = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

/** Horaire par défaut d'un Link lancé depuis le Planning : le jour même, la prochaine demi-heure dans au moins 20 min (une heure de début passée rend le Link invisible des Linkers). */
function defaultLinkWindow(dayIso: string, slot?: { open?: string; close?: string }): { from: string; to: string } {
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const toMin = (t?: string) => (t ? parseInt(t.slice(0, 2)) * 60 + parseInt(t.slice(3, 5)) : NaN);
  let from = Number.isFinite(toMin(slot?.open)) ? toMin(slot?.open) : 10 * 60;
  if (dayIso === isoDate(new Date())) {
    const n = new Date();
    from = Math.max(from, Math.ceil((n.getHours() * 60 + n.getMinutes() + 20) / 30) * 30);
  }
  from = Math.min(from, 22 * 60);
  let to = toMin(slot?.close);
  if (!(to > from + 15)) to = Math.min(from + 60, 23 * 60 + 30);
  return { from: hm(from), to: hm(to) };
}

function isoDate(d: Date) {
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? "0" : ""}${m}-${day < 10 ? "0" : ""}${day}`;
}
function fmtDayLabel(d: Date) {
  return `${DOW_NAMES[d.getDay()]} ${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
}
// Crow-flight distance in km × 1.35 for the road, ≈ 23 km/h in town (parking included).
function dist(a: Coords, b: Coords) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}
function travelKm(a: Coords, b: Coords) {
  return dist(a, b) * 1.35;
}
function travelMinutes(a: Coords, b: Coords) {
  return Math.round(travelKm(a, b) * 2.6);
}
function fmtTime(mins: number) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h < 10 ? "0" : ""}${h}:${m < 10 ? "0" : ""}${m}`;
}
function fmtDuration(mins: number) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h${m < 10 ? "0" : ""}${m}` : `${m}min`;
}
function toMin(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}
/** L'heure d'arrivée calculée par le trajet tombe-t-elle hors des créneaux habituels du partenaire ce jour-là ? */
function outsideUsualSlots(arrivalMin: number, slots: { open: string; close: string }[]) {
  if (!slots.length) return false;
  return !slots.some((s) => arrivalMin >= toMin(s.open) && arrivalMin <= toMin(s.close));
}
/** Si l'arrivée calculée tombe avant l'ouverture d'un créneau, on attend (non bloquant, intégré aux horaires) ;
 * si elle tombe après la fermeture de tous les créneaux du jour, on ne peut rien y faire — l'arrivée est
 * laissée telle quelle et sera signalée par outsideUsualSlots. */
function resolveArrival(natural: number, slots: { open: string; close: string }[]) {
  if (!slots.length) return { arrival: natural, waitMin: 0 };
  const ranges = slots.map((s) => ({ open: toMin(s.open), close: toMin(s.close) })).sort((a, b) => a.open - b.open);
  if (ranges.some((r) => natural >= r.open && natural <= r.close)) return { arrival: natural, waitMin: 0 };
  const next = ranges.find((r) => r.open > natural);
  if (next) return { arrival: next.open, waitMin: next.open - natural };
  return { arrival: natural, waitMin: 0 };
}
function one<T>(v: T | T[] | null | undefined): T | null {
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
}
// DB weekdays: 1 = Monday … 7 = Sunday
const dbWeekday = (d: Date) => (d.getDay() === 0 ? 7 : d.getDay());

function rowToStop(r: DbCollecte, depotAddress: string): Stop {
  const p = one(r.partners);
  const b = one(r.beneficiaries);
  const rel = p ?? b;
  return {
    id: r.id,
    name: rel?.name ?? r.label ?? (r.kind === "dechetterie" ? DECHETTERIE_NAME : "Point de tournée"),
    cat: rel?.category ?? (r.kind === "stock" ? "Dépôt stock" : r.kind === "dechetterie" ? "Déchetterie" : ""),
    kind: r.kind,
    duration: r.duration_min ?? 10,
    status: r.status === "annule" ? "annule" : "planifie",
    dbStatus: r.status,
    comment: r.comment ?? undefined,
    address: rel?.address ?? (r.kind === "stock" ? depotAddress : r.kind === "dechetterie" ? DECHETTERIE_ADDRESS : ""),
    partnerId: r.partner_id,
    beneficiaryId: r.beneficiary_id,
    label: r.label,
    photoPaths: r.photo_paths ?? [],
    passage: p?.passage ?? undefined,
    creneaux: p?.creneaux ?? b?.creneaux ?? (r.kind === "dechetterie" ? DECHETTERIE_CRENEAUX : undefined),
    stockIn: r.kind === "stock" && r.stock_direction === "entree",
  };
}

function pseudoCoords(seed: string): Coords {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return { x: (h % 2000) / 100 - 10, y: ((h >> 8) % 2000) / 100 - 10 };
}

/** Real road legs (minutes, km), one per active stop in order, plus the return leg to the depot at the end. */
type Leg = { min: number; km: number };

function computeSchedule(stops: StopC[], legs: Leg[] | undefined, dayStart: number = DEFAULT_DAY_START, dateIso: string) {
  let t = dayStart;
  let totalTravel = 0;
  let totalKm = 0;
  let totalDuration = 0;
  let prevCoords: Coords = { x: 0, y: 0 };
  let activeIdx = 0;
  const enriched: EnrichedStop[] = stops.map((s) => {
    if (s.status === "annule") {
      return { ...s, scheduledTime: null, travelFromPrev: 0, travelKmFromPrev: 0 };
    }
    if (s.kind === "pause") {
      // pas de trajet : la pause se prend là où l'équipe se trouve. Reprise au plus tôt à 14h, avec une
      // durée mini garantie (s.duration, modifiable comme n'importe quel arrêt) même en cas de retard.
      const arrivalMin = s.fixedTime ? toMin(s.fixedTime) : t; // heure fixée à la main : prioritaire
      const scheduledTime = fmtTime(arrivalMin);
      const resumeAt = Math.max(LUNCH_RESUME_FLOOR, arrivalMin + s.duration);
      totalDuration += resumeAt - arrivalMin;
      t = resumeAt;
      return { ...s, scheduledTime, travelFromPrev: 0, travelKmFromPrev: 0, arrivalMin };
    }
    if (s.kind === "mission" && !s.address) {
      // mission sans adresse : pas de trajet, elle se fait là où l'équipe se trouve
      const arrivalMin = s.fixedTime ? toMin(s.fixedTime) : t;
      t = arrivalMin + s.duration;
      totalDuration += s.duration;
      return { ...s, scheduledTime: fmtTime(arrivalMin), travelFromPrev: 0, travelKmFromPrev: 0, arrivalMin };
    }
    const leg = legs?.[activeIdx++];
    const travel = leg ? Math.round(leg.min) : travelMinutes(prevCoords, s.coords);
    const km = leg ? leg.km : travelKm(prevCoords, s.coords);
    const natural = t + travel;
    // arrivée avant l'ouverture du créneau habituel du partenaire : on attend (non bloquant, intégré aux
    // horaires) ; arrivée après la fermeture de tous les créneaux du jour : rien à faire, juste signalé.
    // heure fixée à la main : elle l'emporte sur le calcul (on attend si on arrive trop tôt ; trop tard / trop juste : signalé)
    const fixedMin = s.fixedTime ? toMin(s.fixedTime) : null;
    const lateBy = fixedMin != null && fixedMin < natural ? natural - fixedMin : 0;
    const { arrival, waitMin } = fixedMin != null
      ? { arrival: fixedMin, waitMin: Math.max(0, fixedMin - natural) }
      : (s.kind === "partner" || s.kind === "dropoff" || s.kind === "dechetterie") && s.creneaux ? resolveArrival(natural, slotsForDate(s.creneaux, dateIso)) : { arrival: natural, waitMin: 0 };
    totalTravel += travel;
    totalKm += km;
    const arrivalMin = arrival;
    const scheduledTime = fmtTime(arrival);
    t = arrival + s.duration;
    totalDuration += s.duration;
    prevCoords = s.coords;
    return { ...s, scheduledTime, travelFromPrev: travel, travelKmFromPrev: km, arrivalMin, waitMin, lateBy };
  });
  // the truck goes back to the depot at the end of the day
  let returnMin = 0;
  let returnKm = 0;
  if (activeIdx > 0) {
    const ret = legs?.[activeIdx];
    returnMin = ret ? Math.round(ret.min) : travelMinutes(prevCoords, { x: 0, y: 0 });
    returnKm = ret ? ret.km : travelKm(prevCoords, { x: 0, y: 0 });
    t += returnMin;
    totalTravel += returnMin;
    totalKm += returnKm;
  }
  return { stops: enriched, dayEnd: t, totalTravel, totalKm, totalDuration, returnMin, returnKm };
}

const KIND_BADGE: Record<string, string> = { mission: "Mission", stock: "Stock", dropoff: "Dépose", demande_client: "Demande exceptionnelle client", exceptionnel: "Exceptionnel", pause: "Pause", dechetterie: "Déchetterie" };
const KIND_BORDER: Record<Kind, string> = {
  partner: "",
  stock: "border-l-4 border-l-[var(--stock-accent)]",
  dropoff: "border-l-4 border-l-[var(--dropoff)]",
  exceptionnel: "border-l-4 border-l-[var(--exc-accent)]",
  demande_client: "border-l-4 border-l-[var(--client-req)] bg-[var(--client-req-bg)]",
  pause: "border-l-4 border-l-[var(--muted)] border-dashed bg-[var(--input-bg)]",
  dechetterie: "border-l-4 border-l-[#6b7f3a]",
  mission: "border-l-4 border-l-[#c2410c]",
};
const KIND_BADGE_CLS: Record<string, string> = {
  stock: "bg-[var(--stock-accent-bg)] text-[var(--stock-accent)]",
  dropoff: "bg-[var(--dropoff-bg)] text-[var(--dropoff)]",
  exceptionnel: "bg-[var(--exc-accent-bg)] text-[var(--exc-accent)]",
  demande_client: "bg-[var(--client-req)] text-white",
  pause: "bg-[var(--track)] text-[var(--slate)]",
  dechetterie: "bg-[#6b7f3a1a] text-[#6b7f3a]",
  mission: "bg-[#c2410c1a] text-[#c2410c]",
};

const SELECT_DAY =
  "id,kind,stock_direction,partner_id,beneficiary_id,label,comment,status,duration_min,photo_paths,scheduled_time,partners(name,category,address,passage:fiche->passage,creneaux:fiche->creneaux),beneficiaries(name,category,address,creneaux:fiche->creneaux)";

export default function PlanningPage() {
  const supabase = useMemo(() => createClient(), []);
  const { cityId, city, depotAddress, stockAddress, role } = useCity(); // the page remounts when the city changes
  const ro = !canPlan(role); // modifient : admins de la ville (migration 047) et Responsable logistique (migration 122)
  const DEPOT = { name: DEPOT_NAME, address: depotAddress };
  const DEPOT_PLACE = depotPlace(stockAddress); // prise / dépose au stock : adresse du stock (celle de l'entrepôt si la ville n'en a pas d'autre)
  const DEPOT_IN_PLACE = depotInPlace(stockAddress);
  const [places, setPlaces] = useState<Place[]>([depotPlace(stockAddress)]);
  // Plusieurs véhicules (migration 123) : actif seulement si la ville a au moins 2 véhicules « En service » dans Flotte ET que la migration est passée.
  // Les tournées sont numérotées ; la liste détaillée (horaires, statuts) est celle de la tournée choisie, les autres sont dans le tableau.
  const [fleet, setFleet] = useState<TourVehicle[] | null>(null);
  const [mapAll, setMapAll] = useState(true); // carte : toutes les tournées, ou seulement celle choisie
  const [multiOk, setMultiOk] = useState(false);
  const [tourNo, setTourNo] = useState(1);
  const [boardKey, setBoardKey] = useState(0);
  const multi = multiOk && !!fleet && fleet.length >= 2;
  const needsMigration = !multiOk && !!fleet && fleet.length >= 2;
  useEffect(() => {
    if (!cityId) return;
    let live = true;
    (async () => {
      const list = toFleet((await fleetQuery(supabase, cityId)).data);
      const probe = list.length >= 2 ? await supabase.from("collectes").select("tour_no").limit(1) : null; // la colonne existe-t-elle ? (migration 123)
      if (!live) return;
      setMultiOk(list.length >= 2 && !!probe && !probe.error);
      setFleet(list);
    })();
    return () => {
      live = false;
    };
  }, [supabase, cityId]);
  const [view, setView] = useState<"jour" | "semaine">("jour");
  const [currentDate, setCurrentDate] = useState(() => new Date());
  // deep link from the Stock screen: /planning?date=YYYY-MM-DD
  useEffect(() => {
    const d = new URLSearchParams(window.location.search).get("date");
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) setCurrentDate(new Date(d + "T00:00:00"));
  }, []);
  const [stops, setStops] = useState<Stop[]>([]);
  // date à laquelle appartiennent les arrêts chargés : au changement de jour, `stops` contient encore ceux du jour
  // précédent le temps du chargement — l'ajout automatique et l'enregistrement attendent donc que les deux coïncident
  const [stopsIso, setStopsIso] = useState<string | null>(null);
  const [stopsTour, setStopsTour] = useState<number | null>(null); // tournée à laquelle appartiennent les arrêts chargés
  const dayLoad = useRef(0);
  const isoRef = useRef<string | null>(null); // jour réellement affiché, pour ignorer les réponses arrivées trop tard
  const [loadingDay, setLoadingDay] = useState(true);
  const [geo, setGeo] = useState<Record<string, LatLng>>({});
  const [weekLines, setWeekLines] = useState<WeekLine[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const [excOpen, setExcOpen] = useState(false);
  const [excPlaceKey, setExcPlaceKey] = useState("");
  const [excDenree, setExcDenree] = useState(DENREE_OPTIONS[0]);
  const [excVolume, setExcVolume] = useState("");
  const [excDate, setExcDate] = useState(() => isoDate(new Date()));
  const [excTime, setExcTime] = useState("10:30");
  const [excComment, setExcComment] = useState("");
  const [addPlaceKey, setAddPlaceKey] = useState("");
  // partenaire « Link citoyen » choisi dans « Ajouter un point » : on lance un Link vers la communauté des Linkers de la ville (pas un arrêt du camion)
  const [linkKg, setLinkKg] = useState("10");
  const [linkFrom, setLinkFrom] = useState("10:00");
  const [linkTo, setLinkTo] = useState("11:00");
  const [linksRefresh, setLinksRefresh] = useState(0);

  const [checklistOpen, setChecklistOpen] = useState(false);
  const [checklistTemplates, setChecklistTemplates] = useState<Record<number, ChecklistItem[]>>({});
  const [checklistOverride, setChecklistOverride] = useState<ChecklistItem[] | null>(null);
  const [checklistNewItem, setChecklistNewItem] = useState("");

  const [pendingReqs, setPendingReqs] = useState<PartnerReq[]>([]);
  const [linkPartners, setLinkPartners] = useState<Omit<LinkReminder, "linked">[]>([]);
  const [linkedToday, setLinkedToday] = useState<Set<string>>(new Set());
  const [resultStop, setResultStop] = useState<Stop | null>(null);
  const [resultMode, setResultMode] = useState<"status" | "data">("status");
  const [gallery, setGallery] = useState<{ name: string; urls: string[] } | null>(null);
  async function openGallery(s: Stop) {
    const urls = await signedUrls(supabase, s.photoPaths);
    setGallery({ name: s.name, urls: urls.filter(Boolean) });
  }

  const dragSrcId = useRef<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const dirty = useRef(false);
  const persistTimer = useRef<number | null>(null);

  function showToast(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  }
  function fail(prefix: string, message: string) {
    showToast(`${prefix} : ${message}`);
  }

  const iso = isoDate(currentDate);
  // horaire proposé pour un Link citoyen : refait à chaque changement de lieu ou de jour (toujours dans le futur le jour même)
  useEffect(() => {
    const pl = places.find((x) => x.key === addPlaceKey);
    if (!pl?.citizen) return;
    const w = defaultLinkWindow(iso, slotsForDate(pl.creneaux, iso)[0]);
    setLinkFrom(w.from);
    setLinkTo(w.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addPlaceKey, iso, places]);
  const depotGeo = geo[DEPOT.address];

  /* ---------- coordinates ---------- */
  const stopsC: StopC[] = useMemo(
    () =>
      stops.map((s) => {
        const g = geo[s.address];
        return { ...s, coords: g && depotGeo ? toKm(g, depotGeo) : pseudoCoords(s.address || s.name) };
      }),
    [stops, geo, depotGeo],
  );
  // real road routing: depot → active stops (in order) → depot, computed by /api/route once every address is geolocated
  const [route, setRoute] = useState<{ key: string; legs: Leg[]; geometry: [number, number][]; provider: string } | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const routePts = useMemo(() => {
    if (!depotGeo) return null;
    const pts: LatLng[] = [depotGeo];
    for (const s of stops) {
      if (s.status === "annule" || s.kind === "pause" || (s.kind === "mission" && !s.address)) continue;
      const g = geo[s.address];
      if (!g) return null;
      pts.push(g);
    }
    if (pts.length < 2) return null;
    pts.push(depotGeo);
    return pts;
  }, [stops, geo, depotGeo]);
  const routeKey = routePts ? routePts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join("|") : null;
  const activeRoute = route && route.key === routeKey ? route : null;
  const [dayStart, setDayStart] = useState(DEFAULT_DAY_START);
  const sched = useMemo(() => computeSchedule(stopsC, activeRoute?.legs, dayStart, iso), [stopsC, activeRoute, dayStart, iso]);

  useEffect(() => {
    if (!routePts || !routeKey || route?.key === routeKey) return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch("/api/route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: routePts }) });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? "Calcul d'itinéraire impossible");
        setRoute({
          key: routeKey,
          provider: json.provider,
          geometry: json.geometry,
          legs: (json.legs as { seconds: number; meters: number }[]).map((l) => ({ min: (l.seconds / 60) * TRAFFIC_FACTOR, km: l.meters / 1000 })),
        });
        setRouteError(null);
      } catch (e) {
        setRouteError((e as Error).message);
      }
    }, 600);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey]);
  const activeStops = sched.stops.filter((s) => s.status !== "annule");
  const cancelledCount = stops.length - activeStops.length;
  const overflow = sched.dayEnd - HARD_LIMIT;

  // geocode every address we have not seen yet
  useEffect(() => {
    const addrs = Array.from(new Set([DEPOT.address, ...stops.map((s) => s.address)])).filter((a) => a && !geo[a]);
    if (!addrs.length) return;
    let cancelled = false;
    (async () => {
      const found: Record<string, LatLng> = {};
      for (const a of addrs) {
        const g = await geocode(a);
        if (g) found[a] = g;
      }
      if (!cancelled && Object.keys(found).length) setGeo((prev) => ({ ...prev, ...found }));
    })();
    return () => {
      cancelled = true;
    };
  }, [stops, geo]);

  /* ---------- initial load: city, places, checklist templates ---------- */
  useEffect(() => {
    (async () => {
      const [ps, bs, tpl, lp] = await Promise.all([
        // les partenaires « Link citoyen » ne sont pas dans la tournée automatique du camion, mais ils se proposent ici : on peut les ajouter à la main
        supabase.from("partners").select("id,name,category,address,benevole_only,passage:fiche->passage,creneaux:fiche->creneaux,rythme:fiche->>rythme,duree:fiche->dureeCollecte,aussiDepose:fiche->aussiDepose").eq("city_id", cityId ?? "").eq("active", true).is("deleted_at", null).order("name"),
        supabase.from("beneficiaries").select("id,name,category,address,creneaux:fiche->creneaux").eq("city_id", cityId ?? "").eq("active", true).is("deleted_at", null).order("name"),
        supabase.from("checklist_templates").select("weekday,items").eq("city_id", cityId ?? ""),
        supabase.from("partners").select("id,name,creneaux:fiche->creneaux").eq("city_id", cityId ?? "").eq("active", true).eq("fiche->>rythme", "regulier").eq("fiche->linkSystematique", true).is("deleted_at", null).order("name"),
      ]);
      setLinkPartners(((lp.data ?? []) as unknown as { id: string; name: string; creneaux: Creneaux | null }[]).map((p) => ({ partnerId: p.id, name: p.name, creneaux: p.creneaux ?? {} })));
      const list: Place[] = [
        ...((ps.data ?? []) as unknown as { id: string; name: string; category: string | null; address: string | null; passage: Passage | null; creneaux: Creneaux | null; rythme: string | null; duree: number | null; aussiDepose?: boolean | null; benevole_only?: boolean | null }[]).map((p) => ({
          key: "p:" + p.id, kind: "partner" as const, name: p.name, cat: p.category ?? "", address: p.address ?? "", partnerId: p.id, beneficiaryId: null, passage: p.passage ?? undefined, creneaux: p.creneaux ?? undefined,
          regulier: p.rythme === "regulier",
          citizen: p.benevole_only === true,
          duration: Number(p.duree) > 0 ? Number(p.duree) : undefined, // « Durée de collecte » de la fiche
        })),
        // une fiche partenaire « peut aussi recevoir des dépôts » se propose aussi comme lieu de dépose (même fiche, deux rôles)
        ...((ps.data ?? []) as unknown as { id: string; name: string; category: string | null; address: string | null; creneaux: Creneaux | null; aussiDepose?: boolean | null }[])
          .filter((p) => p.aussiDepose === true)
          .map((p) => ({ key: "pd:" + p.id, kind: "dropoff" as const, name: p.name, cat: p.category ?? "", address: p.address ?? "", partnerId: p.id, beneficiaryId: null, creneaux: p.creneaux ?? undefined })),
        ...((bs.data ?? []) as unknown as { id: string; name: string; category: string | null; address: string | null; creneaux: Creneaux | null }[]).map((b) => ({
          key: "b:" + b.id, kind: "dropoff" as const, name: b.name, cat: b.category ?? "", address: b.address ?? "", partnerId: null, beneficiaryId: b.id, creneaux: b.creneaux ?? undefined,
        })),
        DEPOT_PLACE,
        DEPOT_IN_PLACE,
        // la déchetterie (Meyzieu) est celle de Lyon : les autres villes n'ont pas ce passage hebdomadaire
        ...(city?.name === "Lyon" ? [DECHETTERIE_PLACE] : []),
      ];
      setPlaces(list);
      const firstPartner = list.find((p) => p.kind === "partner" && !p.citizen);
      setExcPlaceKey(firstPartner?.key ?? "");
      setAddPlaceKey(list[0].key);
      const t: Record<number, ChecklistItem[]> = {};
      ((tpl.data ?? []) as { weekday: number; items: ChecklistItem[] }[]).forEach((r) => (t[r.weekday] = r.items));
      setChecklistTemplates(t);
    })();
  }, [supabase]);

  /* ---------- load the selected day (+ its checklist override + the week) ---------- */
  async function loadDay() {
    const forIso = iso;
    const my = ++dayLoad.current;
    setLoadingDay(true);
    setStopsIso(null);
    dirty.current = false;
    let dayQuery = supabase.from("collectes").select(SELECT_DAY).eq("city_id", cityId ?? "").eq("scheduled_date", forIso).eq("source", "planning");
    if (multi) dayQuery = dayQuery.eq("tour_no", tourNo); // plusieurs tournées : la liste détaillée est celle de la tournée choisie
    const { data, error } = await dayQuery.order("sort_order");
    if (isoRef.current !== forIso || my !== dayLoad.current) return; // on a changé de jour ou de tournée entre-temps : ce chargement n'est plus le bon
    if (error) fail("Chargement impossible", error.message);
    const list = ((data ?? []) as unknown as DbCollecte[]).map((r) => rowToStop(r, stockAddress));
    setStops(list);
    setStopsIso(forIso);
    setStopsTour(tourNo);
    void loadTeamNotes(forIso);
    void loadDeclarations(list.map((x) => x.id), forIso);
    void loadTeamFiles(forIso);
    void loadStopExtras(forIso);
    // rows that were never scheduled (fresh copies) get their times written once
    if ((data ?? []).some((r) => (r as { scheduled_time: string | null }).scheduled_time === null && (r as { status: string }).status !== "annule")) dirty.current = true;
    setLoadingDay(false);
  }
  const NOTE_SUGGESTIONS = ["Appeler avant d'arriver", "Prévoir plus de caisses", "Passer après 11h", "Se garer côté quai", "Le contact a changé"];
  const [noteEdit, setNoteEdit] = useState<{ id: string; text: string } | null>(null);
  async function loadTeamNotes(forIso: string) {
    const { data, error } = await supabase.from("collectes").select("id,team_note,team_note_at").eq("city_id", cityId ?? "").eq("scheduled_date", forIso).eq("source", "planning").not("team_note", "is", null);
    if (error || !data || isoRef.current !== forIso) return; // sans la migration 073, pas de commentaires : le planning fonctionne comme avant
    const m = new Map((data as { id: string; team_note: string | null; team_note_at: string | null }[]).map((r) => [r.id, r]));
    setStops((prev) => prev.map((s) => (m.has(s.id) ? { ...s, teamNote: m.get(s.id)!.team_note, teamNoteAt: m.get(s.id)!.team_note_at } : s)));
  }
  // Dons déclarés par les partenaires depuis leur lien (migration 085) : requête à part, le planning marche comme avant sans elle
  async function loadDeclarations(ids: string[], forIso: string) {
    if (!ids.length) return;
    let res = await supabase.from("partner_declarations").select("collecte_id,items,files,value,created_at").in("collecte_id", ids).order("created_at", { ascending: false });
    if (res.error) res = (await supabase.from("partner_declarations").select("collecte_id,items,files,created_at").in("collecte_id", ids).order("created_at", { ascending: false })) as typeof res; // avant la migration 089
    const { data, error } = res;
    if (error || !data || isoRef.current !== forIso) return;
    const m = new Map<string, { text: string; files: number; value?: number | null }>();
    for (const r of data as unknown as { collecte_id: string | null; items: { denree: string; kg: number }[] | null; files: unknown[] | null; value?: number | string | null }[]) {
      if (!r.collecte_id || m.has(r.collecte_id)) continue;
      const items = r.items ?? [];
      m.set(r.collecte_id, { text: items.length ? items.map((i) => `${i.denree} ${i.kg} kg`).join(" · ") : r.value ? "valeur seule" : "fichier joint", files: (r.files ?? []).length, value: r.value == null ? null : Number(r.value) });
    }
    if (m.size) setStops((prev) => prev.map((x) => (m.has(x.id) ? { ...x, declared: m.get(x.id) } : x)));
  }
  // Adresse des missions et heures fixées à la main (migration 077) : requête à part, le planning marche comme avant sans elle
  async function loadStopExtras(forIso: string) {
    const { data, error } = await supabase.from("collectes").select("id,kind,address,fixed_time").eq("city_id", cityId ?? "").eq("scheduled_date", forIso).eq("source", "planning");
    if (error || !data || isoRef.current !== forIso) return;
    const m = new Map((data as { id: string; kind: string; address: string | null; fixed_time: string | null }[]).map((r) => [r.id, r]));
    setStops((prev) =>
      prev.map((s) => {
        const r = m.get(s.id);
        if (!r) return s;
        return { ...s, fixedTime: r.fixed_time ? r.fixed_time.slice(0, 5) : null, ...(s.kind === "mission" ? { address: r.address ?? "", cat: r.address ?? "" } : {}) };
      }),
    );
  }
  /** Fixe (ou libère, avec null) l'heure d'arrivée d'un arrêt : les arrêts suivants se recalculent à partir d'elle. */
  async function setFixedTime(id: string, value: string | null) {
    if (ro) return;
    const { error } = await supabase.from("collectes").update({ fixed_time: value }).eq("id", id);
    if (error) return fail("Heure non enregistrée", error.message + (error.message.includes("fixed_time") ? " (la migration 077 est-elle passée ?)" : ""));
    editStops((prev) => prev.map((s) => (s.id === id ? { ...s, fixedTime: value } : s)));
  }

  // Missions de la Todo prévues pour ce jour (migration 077) : rappel sous la tournée, avec la personne concernée
  const [dayMissions, setDayMissions] = useState<{ id: string; title: string; status: string; who: string }[]>([]);
  useEffect(() => {
    if (!cityId) return;
    let live = true;
    (async () => {
      const r = await supabase.from("missions").select("id,title,status,assigned_to").eq("city_id", cityId).eq("planned_day", iso).order("created_at");
      if (!live) return;
      if (r.error || !r.data) return setDayMissions([]); // sans la migration 077 : rien à afficher
      const rows = r.data as { id: string; title: string; status: string; assigned_to: string | null }[];
      const ids = Array.from(new Set(rows.map((x) => x.assigned_to).filter((x): x is string => !!x)));
      const names = new Map<string, string>();
      if (ids.length) {
        const pr = await supabase.from("profiles").select("id,full_name,email").in("id", ids);
        for (const x of (pr.data ?? []) as { id: string; full_name: string | null; email: string | null }[]) names.set(x.id, x.full_name || x.email || "Sans nom");
      }
      if (live) setDayMissions(rows.map((x) => ({ id: x.id, title: x.title, status: x.status, who: x.assigned_to ? names.get(x.assigned_to) ?? "—" : "Non attribuée" })));
    })();
    return () => {
      live = false;
    };
  }, [supabase, cityId, iso]);

  // Arrêt « Mission » : texte libre (commentaire), adresse facultative, durée
  const [missionForm, setMissionForm] = useState<{ id?: string; text: string; address: string; duration: number } | null>(null);
  async function saveMission() {
    if (!missionForm || !cityId) return;
    const text = missionForm.text.trim();
    const address = missionForm.address.trim();
    if (!text) return showToast("Décris la mission en quelques mots.");
    const duration = Math.max(10, Math.round((missionForm.duration || 30) / 10) * 10);
    const hint = " (la migration 077 est-elle passée ?)";
    if (missionForm.id) {
      const id = missionForm.id;
      const { error } = await supabase.from("collectes").update({ comment: text, address: address || null, duration_min: duration }).eq("id", id);
      if (error) return fail("Mission non enregistrée", error.message + hint);
      editStops((prev) => prev.map((s) => (s.id === id ? { ...s, comment: text, address, cat: address, duration } : s)));
      setMissionForm(null);
      return showToast("Mission modifiée.");
    }
    const forIso = iso;
    const { data, error } = await supabase
      .from("collectes")
      .insert({ city_id: cityId, kind: "mission", label: "Mission", comment: text, address: address || null, scheduled_date: forIso, sort_order: stops.length, status: "todo", duration_min: duration, ...(multi ? { tour_no: tourNo } : {}) })
      .select("id")
      .single();
    if (error || !data) return fail("Ajout impossible", (error?.message ?? "erreur inconnue") + hint);
    setMissionForm(null);
    if (isoRef.current !== forIso) return;
    const stop: Stop = { id: data.id as string, name: "Mission", cat: address, kind: "mission", duration, status: "planifie", dbStatus: "todo", comment: text, address, partnerId: null, beneficiaryId: null, label: "Mission", photoPaths: [] };
    editStops((prev) => [...prev, stop]);
    showToast("Mission ajoutée — glisse-la où tu veux dans la tournée.");
  }

  const [fileEdit, setFileEdit] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const fmtFileSize = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1).replace(".", ",")} Mo` : `${Math.max(1, Math.round(b / 1024))} Ko`);
  async function loadTeamFiles(forIso: string) {
    const { data, error } = await supabase.from("collectes").select("id,team_files").eq("city_id", cityId ?? "").eq("scheduled_date", forIso).eq("source", "planning").neq("team_files", "[]");
    if (error || !data || isoRef.current !== forIso) return; // sans la migration 074, pas de fichiers : le planning fonctionne comme avant
    const m = new Map((data as { id: string; team_files: TeamFile[] | null }[]).map((r) => [r.id, r.team_files ?? []]));
    setStops((prev) => prev.map((s) => (m.has(s.id) ? { ...s, teamFiles: m.get(s.id) } : s)));
  }
  async function saveTeamFiles(id: string, files: TeamFile[]) {
    const { error } = await supabase.from("collectes").update({ team_files: files }).eq("id", id);
    if (error) {
      fail("Fichier non enregistré", error.message + (error.message.includes("team_files") ? " (la migration 074 est-elle passée ?)" : ""));
      return false;
    }
    setStops((prev) => prev.map((s) => (s.id === id ? { ...s, teamFiles: files } : s))); // pas d'editStops : rien à réécrire dans la tournée
    return true;
  }
  async function addTeamFiles(stop: Stop, list: FileList | null) {
    if (!list?.length || !cityId) return;
    const current = stop.teamFiles ?? [];
    if (current.length + list.length > 10) return showToast("10 fichiers maximum par arrêt.");
    setFileBusy(true);
    const added: TeamFile[] = [];
    for (const f of Array.from(list)) {
      try {
        added.push(await uploadPrivateFile(supabase, `${cityId}/${stop.id}/files`, f));
      } catch (e) {
        fail("Fichier non envoyé", (e as Error).message);
      }
    }
    if (added.length && (await saveTeamFiles(stop.id, [...current, ...added]))) showToast(added.length > 1 ? "Fichiers ajoutés : le logisticien les voit sur son arrêt." : "Fichier ajouté : le logisticien le voit sur son arrêt.");
    setFileBusy(false);
  }
  async function removeTeamFile(stop: Stop, f: TeamFile) {
    if (!window.confirm(`Retirer le fichier « ${f.name} » de cet arrêt ?`)) return;
    if (await saveTeamFiles(stop.id, (stop.teamFiles ?? []).filter((x) => x.path !== f.path))) await supabase.storage.from("collecte-photos").remove([f.path]);
  }
  // Photos ajoutées par l'équipe sur un arrêt (le logisticien, lui, ne peut que prendre des photos).
  // Elles rejoignent les photos de l'arrêt (collectes.photo_paths) : la base les range aussi dans « Mes photos de collecte » du partenaire, à la date de l'arrêt.
  const [timeEdit, setTimeEdit] = useState<string | null>(null); // arrêt dont on choisit l'heure d'arrivée
  const [photoEdit, setPhotoEdit] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoThumbs, setPhotoThumbs] = useState<Record<string, string>>({});
  async function loadPhotoThumbs(paths: string[]) {
    const urls = await signedUrls(supabase, paths);
    setPhotoThumbs((prev) => ({ ...prev, ...Object.fromEntries(paths.map((p, i) => [p, urls[i]]).filter((e) => e[1])) }));
  }
  async function savePhotoPaths(id: string, paths: string[]) {
    const { error } = await supabase.from("collectes").update({ photo_paths: paths, photos_count: paths.length }).eq("id", id);
    if (error) {
      fail("Photo non enregistrée", error.message);
      return false;
    }
    setStops((prev) => prev.map((s) => (s.id === id ? { ...s, photoPaths: paths } : s)));
    return true;
  }
  async function addStopPhotos(stop: Stop, list: FileList | null) {
    if (!list?.length || !cityId) return;
    const files = Array.from(list).filter((f) => f.type.startsWith("image/"));
    if (!files.length) return showToast("Choisis une image (JPG, PNG…). Pour un autre type de document, utilise « Fichier ».");
    if (stop.photoPaths.length + files.length > 30) return showToast("30 photos maximum par arrêt.");
    setPhotoBusy(true);
    const added: string[] = [];
    for (const f of files) {
      try {
        added.push(await uploadPrivatePhoto(supabase, `${cityId}/${stop.id}`, f));
      } catch (e) {
        fail("Photo non envoyée", (e as Error).message);
      }
    }
    if (added.length && (await savePhotoPaths(stop.id, [...stop.photoPaths, ...added]))) {
      void loadPhotoThumbs(added);
      showToast(added.length > 1 ? "Photos ajoutées : rangées dans les photos de collecte du partenaire." : "Photo ajoutée : rangée dans les photos de collecte du partenaire.");
    }
    setPhotoBusy(false);
  }
  async function removeStopPhoto(stop: Stop, path: string) {
    if (!window.confirm("Retirer cette photo de l'arrêt ? Elle disparaîtra aussi des documents du partenaire.")) return;
    if (await savePhotoPaths(stop.id, stop.photoPaths.filter((x) => x !== path))) await supabase.storage.from("collecte-photos").remove([path]);
  }
  async function openTeamFile(path: string) {
    const err = await openPrivateFile(supabase, path);
    if (err) fail("Ouverture impossible", err);
  }
  async function saveTeamNote(id: string, text: string) {
    const v = text.trim().slice(0, 200);
    const { error } = await supabase.from("collectes").update({ team_note: v || null }).eq("id", id);
    if (error) return fail("Commentaire non enregistré", error.message + (error.message.includes("team_note") ? " (la migration 073 est-elle passée ?)" : ""));
    setStops((prev) => prev.map((s) => (s.id === id ? { ...s, teamNote: v || null, teamNoteAt: v ? new Date().toISOString() : null } : s))); // pas d'editStops : rien à réécrire dans la tournée
    setNoteEdit(null);
    showToast(v ? "Commentaire envoyé : le logisticien le voit sur son arrêt." : "Commentaire retiré.");
  }
  async function loadRequests() {
    const { data } = await supabase
      .from("exceptional_requests")
      .select("id,partner_id,wished_date,wished_time,denree,volume_kg,comment,partners!inner(name,city_id)")
      .eq("partners.city_id", cityId ?? "")
      .eq("status", "en_attente")
      .order("wished_date");
    setPendingReqs((data ?? []) as unknown as PartnerReq[]);
  }
  async function validateRequest(r: PartnerReq) {
    if (!cityId) return;
    const { error } = await supabase.from("collectes").insert({
      city_id: cityId, kind: "demande_client", partner_id: r.partner_id, scheduled_date: r.wished_date, scheduled_time: r.wished_time,
      sort_order: 99, status: "todo", comment: r.comment, duration_min: 10, denree: r.denree, volume_kg: r.volume_kg,
    });
    if (error) return fail("Validation impossible", error.message);
    const { error: e2 } = await supabase.from("exceptional_requests").update({ status: "validee" }).eq("id", r.id);
    if (e2) return fail("Validation impossible", e2.message);
    setPendingReqs((prev) => prev.filter((x) => x.id !== r.id));
    if (r.wished_date === iso) await loadDay();
    else setCurrentDate(new Date(r.wished_date + "T00:00:00"));
    showToast("Demande validée — ajoutée au planning (en violet).");
  }
  async function refuseRequest(r: PartnerReq) {
    const { error } = await supabase.from("exceptional_requests").update({ status: "refusee" }).eq("id", r.id);
    if (error) return fail("Refus impossible", error.message);
    setPendingReqs((prev) => prev.filter((x) => x.id !== r.id));
    showToast("Demande refusée.");
  }
  // Links déjà créés ce jour-là pour les partenaires « Link bénévole systématique » (hors Links annulés)
  async function loadLinkedToday() {
    const ids = linkPartners.map((p) => p.partnerId);
    if (!ids.length) return; // pas de rappel à afficher : rien à vérifier
    const { data } = await supabase.from("links").select("partner_id").in("partner_id", ids).eq("window_date", iso).neq("status", "annulee");
    setLinkedToday(new Set(((data ?? []) as { partner_id: string }[]).map((r) => r.partner_id)));
  }
  useEffect(() => {
    loadLinkedToday();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkPartners, iso]);
  const linkReminders: LinkReminder[] = linkPartners
    .filter((p) => slotsForDate(p.creneaux, iso).length > 0)
    .map((p) => ({ ...p, linked: linkedToday.has(p.partnerId) }));

  async function loadDayStart() {
    const { data } = await supabase.from("day_settings").select("start_min").eq("city_id", cityId ?? "").eq("day", iso).maybeSingle();
    setDayStart(data?.start_min ?? DEFAULT_DAY_START);
  }
  async function changeDayStart(min: number) {
    setDayStart(min);
    dirty.current = true; // arrival times shift: write them back for the logisticien
    if (!cityId) return;
    const { error } = await supabase.from("day_settings").upsert({ city_id: cityId, day: iso, start_min: min });
    if (error) fail("Heure de départ non enregistrée", error.message + " (la migration 010 est-elle passée ?)");
  }
  async function loadOverride() {
    const { data } = await supabase.from("checklist_overrides").select("items").eq("city_id", cityId ?? "").eq("day", iso).maybeSingle();
    setChecklistOverride((data?.items as ChecklistItem[] | undefined) ?? null);
  }
  async function loadWeek() {
    setBoardKey((k) => k + 1); // le tableau « Tournées du jour » se recharge à chaque changement du planning
    const monday = new Date(currentDate);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    const week = (cols: string) => supabase
      .from("collectes")
      .select(cols)
      .eq("city_id", cityId ?? "")
      .eq("source", "planning")
      .gte("scheduled_date", isoDate(monday))
      .lte("scheduled_date", isoDate(sunday))
      .order("scheduled_date")
      .order("sort_order");
    const cols = "scheduled_date,scheduled_time,status,label,sort_order,partners(name),beneficiaries(name)";
    let res = await week(cols + ",tour_no");
    if (res.error) res = await week(cols); // avant la migration 123
    const data = res.data;
    setWeekLines(
      ((data ?? []) as unknown as { scheduled_date: string; scheduled_time: string | null; status: string; label: string | null; tour_no?: number | null; partners: { name: string } | { name: string }[] | null; beneficiaries: { name: string } | { name: string }[] | null }[]).map((r) => ({
        date: r.scheduled_date,
        time: r.scheduled_time ? r.scheduled_time.slice(0, 5) : null,
        name: one(r.partners)?.name ?? one(r.beneficiaries)?.name ?? r.label ?? "Point",
        status: r.status,
        tourNo: r.tour_no ?? null,
      })),
    );
  }
  useEffect(() => {
    if (!cityId) return;
    isoRef.current = iso;
    loadDayStart();
    loadOverride();
    loadWeek();
    loadRequests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso]);
  // la tournée détaillée se (re)charge au changement de jour ou de véhicule, une fois la flotte connue
  useEffect(() => {
    if (!cityId || fleet === null) return;
    isoRef.current = iso;
    loadDay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cityId, iso, fleet, multi, tourNo]);

  // Les arrêts réguliers (partenaires « Régulier », associations à créneau fixe, déchetterie de Lyon) ne sont plus
  // ajoutés à l'ouverture d'un jour : ils sont créés une fois par mois, d'un bloc, par generate_planning_month
  // (migration 056 — bouton « Générer le planning du mois » ci-dessous, ou tâche automatique le 20 pour le mois suivant).
  const monthIso = iso.slice(0, 7) + "-01";
  const [monthGen, setMonthGen] = useState<{ generated_at: string; stops_created: number } | null | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  async function loadMonthGen() {
    const { data } = await supabase.from("planning_generations").select("generated_at,stops_created").eq("city_id", cityId ?? "").eq("month", monthIso).maybeSingle();
    setMonthGen((data as { generated_at: string; stops_created: number } | null) ?? null);
  }
  useEffect(() => {
    if (!cityId) return;
    supabase.from("planning_generations").select("generated_at,stops_created").eq("city_id", cityId).eq("month", monthIso).maybeSingle()
      .then(({ data }) => setMonthGen((data as { generated_at: string; stops_created: number } | null) ?? null));
  }, [supabase, cityId, monthIso]);
  async function generateMonth() {
    if (!cityId) return;
    const label = `${MONTH_NAMES[Number(monthIso.slice(5, 7)) - 1]} ${monthIso.slice(0, 4)}`;
    if (!window.confirm(`Générer toutes les collectes régulières de ${label} à partir des fiches (partenaires « Régulier », associations à créneau fixe${city?.name === "Lyon" ? ", déchetterie" : ""}) ?\n\nLes arrêts déjà présents ne sont pas recréés. Tu pourras ensuite revoir et réarranger chaque journée.`)) return;
    setGenerating(true);
    const { data, error } = await supabase.rpc("generate_planning_month", { p_city: cityId, p_month: monthIso });
    setGenerating(false);
    if (error) return fail("Génération impossible", error.message + (error.message.includes("generate_planning_month") ? " (la migration 056 est-elle passée ?)" : ""));
    const r = data as { already?: boolean; stops_created?: number };
    await loadMonthGen();
    await loadDay();
    loadWeek();
    showToast(r.already ? `Le planning de ${label} avait déjà été généré.` : r.stops_created ? `${r.stops_created} arrêts créés pour ${label} — ouvre chaque journée pour vérifier l'ordre et les heures.` : `Aucun arrêt à créer pour ${label} (fiches sans créneau, ou arrêts déjà présents).`);
  }

  async function completeMonth() {
    if (!cityId) return;
    setGenerating(true);
    const { data, error } = await supabase.rpc("complete_planning_month", { p_city: cityId, p_month: monthIso });
    setGenerating(false);
    if (error) return fail("Complément impossible", error.message + (error.message.includes("complete_planning_month") ? " (la migration 107 est-elle passée ?)" : ""));
    const n = (data as { stops_created?: number }).stops_created ?? 0;
    await loadMonthGen();
    await loadDay();
    loadWeek();
    showToast(n ? `${n} arrêt${n > 1 ? "s" : ""} manquant${n > 1 ? "s" : ""} ajouté${n > 1 ? "s" : ""} au planning.` : "Rien à ajouter : tous les arrêts réguliers sont déjà au planning.");
  }

  /* ---------- write back order / times after user edits ---------- */
  useEffect(() => {
    if (!dirty.current || !cityId || loadingDay || stops.length === 0 || stopsIso !== iso) return;
    if (persistTimer.current) window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(async () => {
      const rows = sched.stops.map((st, i) => ({
        id: st.id,
        city_id: cityId,
        kind: st.kind,
        partner_id: st.partnerId,
        beneficiary_id: st.beneficiaryId,
        label: st.label,
        scheduled_date: iso,
        scheduled_time: st.scheduledTime,
        sort_order: i,
        status: st.dbStatus,
        comment: st.comment ?? null,
        duration_min: st.duration,
      }));
      const { error } = await supabase.from("collectes").upsert(rows);
      if (error) fail("Enregistrement impossible", error.message);
      else loadWeek(); // the logisticien's notification is created by a database trigger
    }, 800);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sched]);

  function editStops(fn: (prev: Stop[]) => Stop[]) {
    if (ro) return; // read only
    dirty.current = true;
    setStops(fn);
  }

  /* ---------- checklist ---------- */
  const weekday = dbWeekday(currentDate);
  const checklistItems = checklistOverride ?? checklistTemplates[weekday] ?? [];
  const checklistRepeatsNow = checklistOverride === null;

  async function saveChecklist(items: ChecklistItem[], repeats: boolean) {
    if (!cityId) return;
    if (repeats) {
      setChecklistTemplates((prev) => ({ ...prev, [weekday]: items }));
      setChecklistOverride(null);
      const a = await supabase.from("checklist_templates").upsert({ city_id: cityId, weekday, items });
      const b = await supabase.from("checklist_overrides").delete().eq("city_id", cityId).eq("day", iso);
      if (a.error || b.error) fail("Checklist non enregistrée", (a.error ?? b.error)!.message);
    } else {
      setChecklistOverride(items);
      const { error } = await supabase.from("checklist_overrides").upsert({ city_id: cityId, day: iso, items });
      if (error) fail("Checklist non enregistrée", error.message);
    }
  }
  function addChecklistItem() {
    const label = checklistNewItem.trim();
    if (!label) return;
    saveChecklist([...checklistItems, { id: "ck" + Date.now(), label }], checklistRepeatsNow);
    setChecklistNewItem("");
  }
  function removeChecklistItem(idx: number) {
    saveChecklist(checklistItems.filter((_, i) => i !== idx), checklistRepeatsNow);
  }

  /* ---------- stops ---------- */
  async function insertStop(place: Place, kind: Kind, extra: { comment?: string; denree?: string; volume?: number | null }, insertAt?: number) {
    if (!cityId) return showToast("Aucune ville n'est associée à ton compte.");
    // on ne passe jamais deux fois au même endroit le même jour : une dépose déjà prévue (par une sortie de stock, par exemple) est réutilisée
    if (kind === "dropoff" && place.beneficiaryId && stops.some((x) => x.kind === "dropoff" && x.beneficiaryId === place.beneficiaryId && x.dbStatus !== "annule")) {
      showToast(`${place.name} est déjà dans la tournée de ce jour : une seule dépose par lieu.`);
      return false;
    }
    const forIso = iso;
    const stopDuration = kind === "dechetterie" ? 60 : (place.duration ?? 10);
    const { data, error } = await supabase
      .from("collectes")
      .insert({
        city_id: cityId,
        kind,
        stock_direction: place.direction ?? "sortie",
        partner_id: place.partnerId,
        beneficiary_id: place.beneficiaryId,
        label: !place.partnerId && !place.beneficiaryId ? place.name : null,
        scheduled_date: forIso,
        sort_order: stops.length,
        status: "todo",
        comment: extra.comment || null,
        duration_min: stopDuration,
        denree: extra.denree ?? null,
        volume_kg: extra.volume ?? null,
        ...(multi ? { tour_no: tourNo } : {}), // plusieurs tournées : le point rejoint la tournée affichée
      })
      .select("id")
      .single();
    if (error || !data) { fail("Ajout impossible", error?.message ?? "erreur inconnue"); return false; }
    if (isoRef.current !== forIso) return true; // l'arrêt est bien créé à sa date, mais on affiche un autre jour : ne pas le mélanger
    const stop: Stop = {
      id: data.id as string, name: place.name, cat: place.cat, kind, duration: stopDuration, status: "planifie", dbStatus: "todo",
      comment: extra.comment || undefined, address: place.address, partnerId: place.partnerId, beneficiaryId: place.beneficiaryId,
      label: !place.partnerId && !place.beneficiaryId ? place.name : null,
      photoPaths: [],
      passage: place.passage,
      creneaux: place.creneaux,
      stockIn: place.direction === "entree",
    };
    editStops((prev) => {
      const next = [...prev];
      next.splice(insertAt ?? next.length, 0, stop);
      return next;
    });
    return true;
  }

  async function launchLink(place: Place) {
    if (!cityId || !place.partnerId) return;
    const kg = parseFloat(linkKg.replace(",", "."));
    if (!(kg > 0) || kg > 75) return showToast("Indique un poids entre 1 et 75 kg (au-delà de 25 kg, le Link est coupé en 1/2, 2/2…).");
    if (!linkFrom || !linkTo || linkTo <= linkFrom) return showToast("Indique une plage horaire valide.");
    const nowD = new Date();
    if (iso < isoDate(nowD)) return showToast("Ce jour est passé : un Link ne peut pas être lancé dans le passé.");
    if (iso === isoDate(nowD) && new Date(`${iso}T${linkFrom}`).getTime() - 10 * 60000 <= nowD.getTime()) {
      return showToast("L'heure de début est déjà passée (ou trop proche) : les Linkers ne verraient pas ce Link. Choisis un horaire plus tard.");
    }
    // au-delà de 25 kg : plusieurs Links simultanés (25 kg maximum chacun), nommés 1/2, 2/2…
    const n = Math.max(1, Math.ceil(kg / 25));
    const each = Math.round((kg / n) * 10) / 10;
    const rows = Array.from({ length: n }, (_, i) => ({
      city_id: cityId, partner_id: place.partnerId, status: "proposee", kg_estime: each, is_fresh: false, mode_required: "walk",
      window_date: iso, window_from: linkFrom, window_to: linkTo, denree: n > 1 ? `${i + 1}/${n} · Collecte à la demande` : "Collecte à la demande",
    }));
    const { error } = await supabase.from("links").insert(rows);
    if (error) return fail("Link non lancé", error.message);
    setLinksRefresh((x) => x + 1);
    showToast(n > 1 ? `${n} Links lancés pour ${place.name} (${each} kg chacun, 1/${n} à ${n}/${n}) : les Linkers de la ville sont prévenus.` : `Link lancé pour ${place.name} : les Linkers de la ville sont prévenus (ou son Linker référent).`);
  }

  function addPlaceToTour() {
    const place = places.find((p) => p.key === addPlaceKey);
    if (place?.citizen && role === "resp_logistique") return showToast("Les Links bénévoles sont lancés par le responsable d'antenne.");
    if (place?.citizen) { void launchLink(place); return; }
    if (place) insertStop(place, place.kind, {}).then((ok) => ok && showToast(`${place.name} ajouté à la tournée.`));
  }

  /** La pause déjeuner est une étape comme une autre : déplaçable par glisser-déposer, sans trajet propre —
   * voir computeSchedule pour la règle "reprise pas avant 14h, durée mini garantie même en retard". */
  async function addLunchStop() {
    if (!cityId) return showToast("Aucune ville n'est associée à ton compte.");
    const { data, error } = await supabase
      .from("collectes")
      .insert({ city_id: cityId, kind: "pause", label: "Pause déjeuner", scheduled_date: iso, sort_order: stops.length, status: "todo", duration_min: LUNCH_DEFAULT_DURATION, ...(multi ? { tour_no: tourNo } : {}) })
      .select("id")
      .single();
    if (error || !data) return fail("Ajout impossible", error?.message ?? "erreur inconnue (la migration 031 est-elle passée ?)");
    const stop: Stop = {
      id: data.id as string, name: "Pause déjeuner", cat: "", kind: "pause", duration: LUNCH_DEFAULT_DURATION, status: "planifie", dbStatus: "todo",
      address: "", partnerId: null, beneficiaryId: null, label: "Pause déjeuner", photoPaths: [],
    };
    editStops((prev) => [...prev, stop]);
    showToast("Pause déjeuner ajoutée — glisse-la où tu veux dans la tournée.");
  }

  async function submitExceptional() {
    const place = places.find((p) => p.key === excPlaceKey);
    if (!place) return showToast("Choisis d'abord un partenaire (crée-en un dans l'onglet Partenaires).");
    const dateVal = excDate || iso;
    const [hh, mm] = (excTime || "10:30").split(":");
    const desiredMin = +hh * 60 + +mm;
    if (dateVal !== iso) {
      // insert on another day, then jump there
      const { error } = await supabase.from("collectes").insert({
        city_id: cityId, kind: "exceptionnel", partner_id: place.partnerId, beneficiary_id: place.beneficiaryId, scheduled_date: dateVal,
        sort_order: 99, status: "todo", comment: excComment.trim() || null, duration_min: 10, denree: excDenree, volume_kg: excVolume ? +excVolume : null,
      });
      if (error) return fail("Ajout impossible", error.message);
      setCurrentDate(new Date(dateVal + "T00:00:00"));
      showToast(`Planning basculé sur le ${fmtDayLabel(new Date(dateVal + "T00:00:00"))} — collecte exceptionnelle ajoutée.`);
    } else {
      let insertAt = stops.length;
      for (let i = 0; i < sched.stops.length; i++) {
        if ((sched.stops[i].arrivalMin ?? -Infinity) > desiredMin) {
          insertAt = i;
          break;
        }
      }
      await insertStop(place, "exceptionnel", { comment: excComment.trim(), denree: excDenree, volume: excVolume ? +excVolume : null }, insertAt);
      showToast("Collecte exceptionnelle ajoutée au planning.");
    }
    setExcOpen(false);
    setExcVolume("");
    setExcComment("");
  }

  function toggleCancel(id: string) {
    editStops((prev) =>
      prev.map((s) => {
        if (s.id !== id || s.dbStatus === "collecte") return s;
        const cancel = s.status !== "annule";
        return { ...s, status: cancel ? "annule" : "planifie", dbStatus: cancel ? "annule" : "todo" };
      }),
    );
  }
  async function removeStop(id: string) {
    const { error } = await supabase.from("collectes").delete().eq("id", id);
    if (error) return fail("Suppression impossible", error.message);
    editStops((prev) => prev.filter((s) => s.id !== id));
    setBoardKey((k) => k + 1);
  }
  function updateDuration(idx: number, value: number) {
    editStops((prev) => prev.map((s, i) => (i === idx ? { ...s, duration: Math.max(0, value) } : s)));
  }
  function handleDrop(targetId: string) {
    const srcId = dragSrcId.current;
    setDragOverId(null);
    if (!srcId || srcId === targetId) return;
    editStops((prev) => {
      const srcIdx = prev.findIndex((s) => s.id === srcId);
      const tgtIdx = prev.findIndex((s) => s.id === targetId);
      const next = [...prev];
      const [moved] = next.splice(srcIdx, 1);
      next.splice(tgtIdx, 0, moved);
      return next;
    });
  }

  async function copyFromLastWeek() {
    if (!cityId) return;
    const prev = new Date(currentDate);
    prev.setDate(prev.getDate() - 7);
    const { data, error } = await supabase
      .from("collectes")
      .select("kind,stock_direction,partner_id,beneficiary_id,label,duration_min,sort_order")
      .eq("city_id", cityId)
      .eq("source", "planning")
      .eq("scheduled_date", isoDate(prev))
      .in("kind", ["partner", "dropoff", "stock"])
      .order("sort_order");
    if (error) return fail("Copie impossible", error.message);
    if (!data || data.length === 0) return showToast(`Aucune tournée le ${fmtDayLabel(prev)} à recopier.`);
    const present = new Set(stops.filter((x) => x.kind === "dropoff" && x.beneficiaryId && x.dbStatus !== "annule").map((x) => x.beneficiaryId));
    if (multi) {
      // plusieurs véhicules : les déposes déjà au planning ce jour-là sont sur d'autres tournées ; les arrêts recopiés arrivent dans « Points du jour »
      const ex = await supabase.from("collectes").select("beneficiary_id").eq("city_id", cityId).eq("scheduled_date", iso).eq("source", "planning").eq("kind", "dropoff").neq("status", "annule");
      for (const r of (ex.data ?? []) as { beneficiary_id: string | null }[]) if (r.beneficiary_id) present.add(r.beneficiary_id);
    }
    const rows = data.filter((r) => !(r.kind === "dropoff" && r.beneficiary_id && present.has(r.beneficiary_id))).map((r, i) => ({ ...r, city_id: cityId, scheduled_date: iso, sort_order: i, status: "todo" }));
    const { error: e2 } = await supabase.from("collectes").insert(rows);
    if (e2) return fail("Copie impossible", e2.message);
    await loadDay();
    showToast(`Tournée du ${fmtDayLabel(prev)} recopiée.`);
  }

  /* ---------- map projection (km → svg) ---------- */
  const KIND_HEX: Record<Kind, string> = { partner: "#0a1a3f", stock: "#b97600", dropoff: "#1a8f68", exceptionnel: "#1f93a8", demande_client: "#7c5cd9", pause: "#7a7f8c", dechetterie: "#6b7f3a", mission: "#c2410c" };
  const mapPoints: MapPoint[] = [];
  if (depotGeo) mapPoints.push({ lat: depotGeo.lat, lng: depotGeo.lng, label: "Entrepôt Linkee — départ", color: "#4FC1D6", num: "home", time: `Début de journée ${fmtTime(dayStart)}` });
  activeStops.forEach((s) => {
    const g = geo[s.address];
    if (g) mapPoints.push({ lat: g.lat, lng: g.lng, label: s.name, color: KIND_HEX[s.kind], num: sched.stops.findIndex((x) => x.id === s.id) + 1, time: s.scheduledTime ?? undefined });
  });
  const unlocated = activeStops.filter((s) => !(s.kind === "mission" && !s.address) && !geo[s.address]).length;

  /* ---------- plusieurs tournées : la carte prend leur couleur, et peut les montrer toutes ---------- */
  const { tours, error: toursError, setTour } = useDayTours(supabase, { cityId, iso, fleet: fleet ?? [], enabled: multi, refreshKey: boardKey });
  const tour = multi ? (tours.find((t) => t.number === tourNo) ?? null) : null;
  const tourTitle = tour ? tourName(tour.number, tour.vehicle) : "";
  const showAll = multi && mapAll;
  const tourLayers = useTourMap(supabase, { enabled: showAll, cityId, iso, refreshKey: boardKey, depot: depotGeo, stockAddress, dumpAddress: DECHETTERIE_ADDRESS, skip: tourNo });
  if (tour) {
    for (const p of mapPoints) {
      if (typeof p.num !== "number") continue;
      p.color = tour.color;
      p.square = sched.stops[p.num - 1]?.kind === "dropoff";
    }
  }
  const liveTour = stopsIso === iso && stopsTour === tourNo; // la tournée choisie est affichée d'après ce qui est à l'écran
  const allPoints: MapPoint[] = [];
  const allPaths: MapPath[] = [];
  if (showAll) {
    if (mapPoints[0]?.num === "home") allPoints.push(mapPoints[0]);
    for (const t of tours) {
      const tip = (time: string | null | undefined) => `${tourName(t.number, t.vehicle)}${time ? ` · ${time}` : ""}`;
      if (t.number === tourNo && liveTour) {
        const own = mapPoints.filter((p) => p.num !== "home");
        allPoints.push(...own.map((p) => ({ ...p, time: tip(p.time) })));
        if (own.length && depotGeo) allPaths.push({ color: t.color, path: activeRoute?.geometry ?? [depotGeo, ...own, depotGeo].map((p) => [p.lat, p.lng] as [number, number]) });
      } else {
        const layer = tourLayers.find((l) => l.tourNo === t.number);
        if (!layer) continue;
        allPoints.push(...layer.points.map((p) => ({ lat: p.lat, lng: p.lng, label: p.name, color: t.color, num: p.num, time: tip(p.time), square: p.drop })));
        allPaths.push({ color: t.color, path: layer.path });
      }
    }
    for (const layer of tourLayers) {
      if (layer.tourNo && tours.some((t) => t.number === layer.tourNo)) continue;
      allPoints.push(...layer.points.map((p) => ({ lat: p.lat, lng: p.lng, label: p.name, color: NO_TOUR_COLOR, num: "?" as const, time: "Hors tournée", square: p.drop })));
    }
  }

  const weekDays = (() => {
    const monday = new Date(currentDate);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    return Array.from({ length: 7 }, (_, k) => {
      const d = new Date(monday);
      d.setDate(monday.getDate() + k);
      return d;
    });
  })();

  return (
    <div>
      <div className="mb-[18px] flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-[32px] leading-none font-black">Mode Planning</h1>
          <p className="text-[13.5px] text-[var(--slate)]">{multi ? "Une couleur par tournée. Glissez-déposez pour répartir et réorganiser les points — les horaires se recalculent en direct." : "Glissez-déposez pour réorganiser la tournée d'Akram — les horaires et indicateurs se recalculent en direct."}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3.5">
          {multi && (
            <Link href="/planning/registre" className="rounded-[40px] border-[1.5px] border-[var(--navy)] px-4 py-2 font-display text-[13px] font-bold text-[var(--navy)]">
              Registre des tournées
            </Link>
          )}
          <div className="flex rounded-[40px] border border-[var(--border)] bg-[var(--card)] p-[3px] shadow-[var(--shadow)]">
            {(["jour", "semaine"] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                className={`rounded-[40px] px-[18px] py-2 font-display text-[13.5px] font-bold ${view === v ? "bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "text-[var(--slate)]"}`}
              >
                {v === "jour" ? "Jour" : "Semaine"}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label="Jour précédent"
              onClick={() => {
                const d = new Date(currentDate);
                d.setDate(d.getDate() - 1);
                setCurrentDate(d);
              }}
              className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5">
                <path d="M15 5 L8 12 L15 19" />
              </svg>
            </button>
            <span className="min-w-[170px] text-center font-display text-base font-extrabold text-[var(--navy)]">{fmtDayLabel(currentDate)}</span>
            <input
              type="date"
              value={iso}
              onChange={(e) => e.target.value && setCurrentDate(new Date(e.target.value + "T00:00:00"))}
              className="rounded-[10px] border border-[var(--border)] bg-[var(--card)] px-2.5 py-1.5 text-[12.5px] font-semibold text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
            />
            <button
              type="button"
              aria-label="Jour suivant"
              onClick={() => {
                const d = new Date(currentDate);
                d.setDate(d.getDate() + 1);
                setCurrentDate(d);
              }}
              className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-[var(--border)] bg-[var(--card)] text-[var(--navy)]"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5">
                <path d="M9 5 L16 12 L9 19" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {view === "jour" ? (
        <div>
          {ro && (
            <div className="mb-3 flex items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--input-bg)] px-4 py-2.5 text-[12.5px] font-semibold text-[var(--slate)]">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 flex-none"><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10 V7 A4 4 0 0 1 16 7 V10" /></svg>
              Planning en lecture seule — seul le Superadmin peut le modifier.
            </div>
          )}
          {!ro && monthGen !== undefined && iso.slice(0, 7) >= isoDate(new Date()).slice(0, 7) && (
            <div className="mb-3 flex flex-wrap items-center gap-3 rounded-2xl border-[1.5px] border-[var(--border)] bg-[var(--card)] px-4 py-3">
              <span className="min-w-0 flex-1">
                <div className="text-[13.5px] font-bold text-[var(--navy)]">Planning de {MONTH_NAMES[Number(monthIso.slice(5, 7)) - 1]} {monthIso.slice(0, 4)}</div>
                <div className="text-[11.5px] text-[var(--slate)]">
                  {monthGen
                    ? `Généré le ${new Date(monthGen.generated_at).toLocaleDateString("fr-FR")} — ${monthGen.stops_created} arrêts réguliers créés d'après les fiches. Revois et réarrange chaque journée si besoin.`
                    : "Pas encore généré : les collectes régulières (partenaires « Régulier », associations à créneau fixe) seront créées d'un coup, sans doublon. Généré automatiquement le 20 du mois précédent."}
                </div>
              </span>
              {!monthGen && (
                <button type="button" disabled={generating} onClick={generateMonth} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[13px] font-bold text-[var(--panel-fg)] disabled:opacity-50">
                  {generating ? "Génération…" : "Générer le planning du mois"}
                </button>
              )}
              {monthGen && (
                <button type="button" disabled={generating} onClick={completeMonth} title="Ajoute les arrêts réguliers manquants (partenaire ajouté ou créneaux modifiés après la génération), sans recréer ceux qui existent" className="rounded-[40px] border-[1.5px] border-[var(--navy)] px-4 py-2 font-display text-[13px] font-bold text-[var(--navy)] disabled:opacity-50">
                  {generating ? "Ajout…" : "Compléter le planning du mois"}
                </button>
              )}
            </div>
          )}
          {!ro && role !== "resp_logistique" && iso >= isoDate(new Date()) && linkReminders.length > 0 && (
            <div className="mb-3 rounded-2xl border-[1.5px] border-[#eb6834] bg-[rgba(235,104,52,.08)] p-4">
              <h4 className="mb-2.5 font-display text-[15px] font-extrabold text-[#eb6834]">Links citoyens à prévoir ({linkReminders.filter((r) => !r.linked).length})</h4>
              <div className="flex flex-col gap-2">
                {linkReminders.map((r) => (
                  <div key={r.partnerId} className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--card)] px-3.5 py-2.5">
                    <span className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-bold text-[var(--navy)]">{r.name}</div>
                      <div className="text-[11.5px] text-[var(--slate)]">
                        Créneau régulier · {slotsForDate(r.creneaux, iso).map((sl) => `${sl.open}–${sl.close}`).join(", ")}
                      </div>
                    </span>
                    {r.linked ? (
                      <span className="rounded-[40px] bg-[var(--good-bg)] px-3 py-1 text-[12px] font-bold text-[var(--good)]">✓ Link créé</span>
                    ) : (
                      <span className="rounded-[40px] bg-[var(--warn-bg)] px-3 py-1 text-[12px] font-bold text-[var(--warn)]">Link à créer</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {needsMigration && (
            <div className="mb-3 rounded-2xl border-[1.5px] border-[var(--warn)] bg-[var(--warn-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--warn)]">
              Les tournées numérotées demandent la migration 123 (Supabase → SQL Editor). En attendant, tous les arrêts de la ville sont dans une seule liste.
            </div>
          )}
          {multi && toursError && <div className="mb-3 rounded-2xl bg-[var(--critical-bg)] px-4 py-3 text-[13px] font-semibold text-[var(--critical)]">Tournées non chargées : {toursError}</div>}
          {multi && cityId && fleet && (
            <TourBoard
              supabase={supabase}
              cityId={cityId}
              iso={iso}
              canEdit={!ro}
              tours={tours}
              fleet={fleet}
              selected={tourNo}
              onSelect={(n) => {
                setTourNo(n);
                setMapAll(false);
              }}
              onSetTour={setTour}
              refreshKey={boardKey}
              places={places
                .filter((p) => (p.kind === "partner" && !p.citizen) || p.kind === "dropoff")
                .map<BoardPlace>((p) => ({ key: p.key, kind: p.kind as "partner" | "dropoff", name: p.name, cat: p.cat, partnerId: p.partnerId, beneficiaryId: p.beneficiaryId, creneaux: p.creneaux, duration: p.duration }))}
              onChanged={(numbers) => {
                if (numbers.includes(tourNo)) {
                  // la tournée affichée a changé : on annule l'enregistrement différé de l'ancien ordre, puis on la recharge
                  if (persistTimer.current) window.clearTimeout(persistTimer.current);
                  dirty.current = false;
                  void loadDay();
                }
                void loadWeek();
              }}
            />
          )}
          {view === "jour" && cityId && (
            <PonctuelsDuJour
              supabase={supabase}
              cityId={cityId}
              iso={iso}
              canEdit={!ro}
              tours={multi ? tours : []}
              refreshKey={boardKey}
              onPlaced={(n) => {
                if (n === null || n === tourNo) {
                  // la liste affichée a changé : on annule l'enregistrement différé de l'ancien ordre, puis on la recharge
                  if (persistTimer.current) window.clearTimeout(persistTimer.current);
                  dirty.current = false;
                  void loadDay();
                }
                void loadWeek();
              }}
            />
          )}
          {!ro && pendingReqs.length > 0 && (
            <div className="mb-3 rounded-2xl border-[1.5px] border-[var(--client-req)] bg-[var(--client-req-bg)] p-4">
              <h4 className="mb-2.5 font-display text-[15px] font-extrabold text-[var(--client-req)]">Demandes des partenaires en attente ({pendingReqs.length})</h4>
              <div className="flex flex-col gap-2">
                {pendingReqs.map((r) => {
                  const d = new Date(r.wished_date + "T00:00:00");
                  return (
                    <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--card)] px-3.5 py-2.5">
                      <span className="min-w-0 flex-1">
                        <div className="truncate text-[13.5px] font-bold text-[var(--navy)]">{one(r.partners)?.name ?? "Partenaire"}</div>
                        <div className="text-[11.5px] text-[var(--slate)]">
                          {fmtDayLabel(d)} · {r.wished_time ? r.wished_time.slice(0, 5) : "heure libre"} · {r.denree ?? "—"}
                          {r.volume_kg ? ` · ~${r.volume_kg} kg` : ""}
                          {r.comment ? ` · « ${r.comment} »` : ""}
                        </div>
                      </span>
                      <button type="button" onClick={() => validateRequest(r)} className="rounded-[40px] bg-[var(--client-req)] px-3.5 py-1.5 font-display text-[13px] font-bold text-white">
                        Valider
                      </button>
                      <button type="button" onClick={() => refuseRequest(r)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 font-display text-[13px] font-bold text-[var(--slate)]">
                        Refuser
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {!ro && (
          <button
            type="button"
            onClick={() => {
              setExcOpen((v) => !v);
              if (!excOpen) setExcDate(iso);
            }}
            className="mb-3 flex w-full items-center gap-2 rounded-2xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-3 text-[13px] font-bold text-[var(--navy)] hover:border-[var(--exc-accent)] hover:text-[var(--exc-accent)]"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
              <path d="M12 5 V19 M5 12 H19" />
            </svg>
            Ajouter une collecte exceptionnelle
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={`ml-auto h-4 w-4 transition-transform ${excOpen ? "rotate-180" : ""}`}>
              <path d="M6 9 L12 15 L18 9" />
            </svg>
          </button>
          )}
          {!ro && excOpen && (
            <div className="mb-[18px] rounded-2xl border-[1.5px] border-[var(--exc-accent)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
              <h4 className="mb-3 font-display text-[15px] font-extrabold text-[var(--navy)]">Nouvelle collecte exceptionnelle</h4>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className={labelCls}>Partenaire</label>
                  <select value={excPlaceKey} onChange={(e) => setExcPlaceKey(e.target.value)} className={inputCls}>
                    {places.filter((p) => p.kind === "partner").length === 0 && <option value="">Aucun partenaire — crée-en un d&apos;abord</option>}
                    {places.filter((p) => p.kind === "partner").map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.name} ({p.cat})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Type de denrée</label>
                  <select value={excDenree} onChange={(e) => setExcDenree(e.target.value)} className={inputCls}>
                    {DENREE_OPTIONS.map((d) => (
                      <option key={d}>{d}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Volume estimé (kg)</label>
                  <input type="number" min={0} value={excVolume} onChange={(e) => setExcVolume(e.target.value)} placeholder="Ex : 20" className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>Date</label>
                  <input type="date" value={excDate} onChange={(e) => setExcDate(e.target.value)} className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>Créneau souhaité</label>
                  <HalfHourSelect allowEmpty value={excTime} onChange={setExcTime} className={inputCls} />
                </div>
                <div className="sm:col-span-3">
                  <label className={labelCls}>Commentaire (optionnel)</label>
                  <textarea value={excComment} onChange={(e) => setExcComment(e.target.value)} rows={2} placeholder="Ex : accès particulier, contexte, consigne pour le logisticien…" className={`${inputCls} resize-y`} />
                  <p className="mt-1.5 text-[11px] text-[var(--slate)]">S&apos;il est renseigné, ce commentaire s&apos;affiche directement sous l&apos;adresse côté logisticien, sans avoir besoin de dérouler.</p>
                </div>
              </div>
              <div className="mt-3.5 flex gap-2.5">
                <button type="button" onClick={submitExceptional} className="rounded-[40px] bg-[var(--exc-accent)] px-[18px] py-2.5 font-display text-[13.5px] font-bold text-white">
                  Ajouter au planning
                </button>
                <button type="button" onClick={() => setExcOpen(false)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2.5 font-display text-[13.5px] font-bold text-[var(--slate)]">
                  Annuler
                </button>
              </div>
            </div>
          )}

          {!ro && (
          <button
            type="button"
            onClick={() => setChecklistOpen((v) => !v)}
            className="mb-3 flex w-full items-center gap-2 rounded-2xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-3 text-[13px] font-bold text-[var(--navy)] hover:border-[var(--good)] hover:text-[var(--good)]"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
              <path d="M9 11 L12 14 L20 6" />
              <path d="M20 12 V18 A2 2 0 0 1 18 20 H6 A2 2 0 0 1 4 18 V6 A2 2 0 0 1 6 4 H14" />
            </svg>
            Checklist de départ
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={`ml-auto h-4 w-4 transition-transform ${checklistOpen ? "rotate-180" : ""}`}>
              <path d="M6 9 L12 15 L18 9" />
            </svg>
          </button>
          )}
          {!ro && checklistOpen && (
            <div className="mb-[18px] rounded-2xl border-[1.5px] border-[var(--good)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]">
              <h4 className="mb-3 font-display text-[15px] font-extrabold text-[var(--navy)]">
                Checklist de départ — <span>{DOW_NAMES[currentDate.getDay()]}</span>
              </h4>
              <p className="mb-3 text-[11.5px] text-[var(--slate)]">À cocher entièrement par le logisticien avant de pouvoir lancer sa journée.</p>
              {checklistItems.length === 0 ? (
                <p className="text-[11.5px] text-[var(--slate)]">Aucun point pour l&apos;instant — ajoutez-en un ci-dessous.</p>
              ) : (
                checklistItems.map((it, idx) => (
                  <div key={it.id} className="flex items-center justify-between gap-2.5 border-b border-[var(--border)] py-2.5 text-[13px] font-semibold text-[var(--navy)] last:border-none">
                    <span>{it.label}</span>
                    <button type="button" onClick={() => removeChecklistItem(idx)} title="Retirer" className="flex h-6 w-6 flex-none items-center justify-center rounded-full border-[1.5px] border-[var(--border)] bg-[var(--card)] text-sm leading-none text-[var(--slate)] hover:border-[var(--critical)] hover:bg-[var(--critical-bg)] hover:text-[var(--critical)]">
                      ×
                    </button>
                  </div>
                ))
              )}
              <div className="mt-3 flex gap-2">
                <input
                  value={checklistNewItem}
                  onChange={(e) => setChecklistNewItem(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addChecklistItem();
                    }
                  }}
                  placeholder="Ajouter un point…"
                  className={`${inputCls} flex-1`}
                />
                <button type="button" onClick={addChecklistItem} className="rounded-[40px] bg-[var(--good)] px-4 py-2.5 font-display text-[13.5px] font-bold whitespace-nowrap text-white">
                  + Ajouter
                </button>
              </div>
              <label className="mt-3.5 flex cursor-pointer items-center gap-2 text-[12.5px] font-semibold text-[var(--slate)]">
                <input type="checkbox" checked={checklistRepeatsNow} onChange={(e) => saveChecklist(checklistItems, e.target.checked)} />
                Se répète chaque semaine (tous les {DOW_NAMES[currentDate.getDay()]}s)
              </label>
            </div>
          )}

          <div className="mb-[18px] rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-[18px] shadow-[var(--shadow)]" style={tour && !showAll ? { borderTop: `6px solid ${tour.color}` } : undefined}>
            <h3 id="tour-detail" className="mb-0.5 scroll-mt-4 font-display text-base font-extrabold">{showAll ? "Carte des tournées du jour" : `Itinéraire du jour${tourTitle ? ` — ${tourTitle}` : ""}`}</h3>
            {multi && (
              <div className="my-2 flex flex-wrap gap-2" role="group" aria-label="Tournées affichées sur la carte">
                <button type="button" aria-pressed={showAll} onClick={() => setMapAll(true)} className={`rounded-[40px] border-2 border-[var(--navy)] px-3.5 py-1.5 font-display text-[12.5px] font-bold ${showAll ? "bg-[var(--navy-deep)] text-[var(--panel-fg)]" : "text-[var(--navy)]"}`}>
                  Toutes les tournées
                </button>
                {tours.map((t) => {
                  const on = !showAll && t.number === tourNo;
                  return (
                    <button
                      key={t.number}
                      type="button"
                      aria-pressed={on}
                      onClick={() => {
                        setTourNo(t.number);
                        setMapAll(false);
                      }}
                      className="flex items-center gap-1.5 rounded-[40px] border-2 px-3.5 py-1.5 font-display text-[12.5px] font-bold"
                      style={on ? { background: t.color, borderColor: t.color, color: "#fff" } : { borderColor: t.color, color: t.color }}
                    >
                      <span className="h-2.5 w-2.5 rounded-full" style={{ background: on ? "#fff" : t.color }} />
                      {tourName(t.number, t.vehicle)}
                    </button>
                  );
                })}
              </div>
            )}
            <p className="mb-2.5 text-[11.5px] text-[var(--slate)] italic">
              {showAll
                ? `Chaque tournée a sa couleur.${tour ? ` La liste et les horaires ci-dessous sont ceux de la tournée ${tour.number} : clique sur une tournée pour changer.` : ""}`
                : activeRoute
                ? `Itinéraire routier réel (${activeRoute.provider === "ors" ? "OpenRouteService" : "OSRM"} · fond OpenStreetMap), retour au dépôt inclus. Temps de trajet majorés de 15 % pour la circulation.`
                : routeError
                  ? `Calcul routier indisponible (${routeError}) — temps estimés à vol d'oiseau en attendant.`
                  : unlocated > 0
                    ? `Géolocalisation des adresses en cours… (${unlocated} adresse(s) à trouver — vérifie qu'elles sont complètes dans fiche partenaire).`
                    : "Calcul de l'itinéraire routier en cours…"}
            </p>
            {(showAll ? allPoints : mapPoints).length > 1 ? <RouteMap points={showAll ? allPoints : mapPoints} line={activeRoute?.geometry ?? []} paths={showAll ? allPaths : tour ? [{ color: tour.color, path: activeRoute?.geometry ?? mapPoints.map((p) => [p.lat, p.lng] as [number, number]) }] : undefined} height={showAll ? 440 : 340} /> : <div className="flex h-[200px] items-center justify-center rounded-xl bg-[var(--input-bg)] text-[12.5px] text-[var(--slate)]">Ajoute des points à la tournée pour voir la carte.</div>}
            <div className="mt-2.5 flex flex-wrap gap-x-[18px] gap-y-2.5 border-t border-[var(--border)] pt-2.5">
              {multi ? (
                <span className="text-[11px] font-semibold text-[var(--slate)]">⌂ Départ dépôt · numéro = ordre dans la tournée · carré = dépose à une association{showAll ? " · gris = hors tournée" : ""}</span>
              ) : [
                ["var(--turquoise)", "Départ dépôt"],
                ["var(--navy-deep)", "Collecte partenaire"],
                ["var(--stock-accent)", "Stock"],
                ["var(--dropoff)", "Dépose association"],
                ["var(--exc-accent)", "Collecte exceptionnelle"],
                ["var(--client-req)", "Demande exceptionnelle client"],
              ].map(([color, label]) => (
                <span key={label} className="flex items-center text-[11px] font-semibold text-[var(--slate)]">
                  <i className="mr-[5px] inline-block h-[9px] w-[9px] rounded-full" style={{ background: color }} />
                  {label}
                </span>
              ))}
            </div>
          </div>

          <div className="mb-[22px] flex flex-col gap-2.5">
            <div className="mb-0.5 flex items-center gap-3 rounded-2xl bg-[var(--navy-deep)] px-3.5 py-3 text-[var(--panel-fg)]">
              <span className="flex h-[34px] w-[34px] flex-none items-center justify-center rounded-full bg-white/14 text-base">🏠</span>
              <span className="min-w-0 flex-1">
                <div className="text-[13.5px] font-bold">Début de journée — départ de l&apos;Entrepôt Linkee</div>
                <div className="text-[11.5px] text-[var(--panel-fg-dim)]">{DEPOT.address}</div>
              </span>
              <label className="flex flex-none flex-col items-end gap-0.5">
                <span className="text-[9.5px] font-bold tracking-[0.05em] text-[var(--panel-fg-dim)] uppercase">Départ ce jour-là ✎</span>
                <HalfHourSelect
                  from={5 * 60}
                  to={13 * 60}
                  disabled={ro}
                  ariaLabel="Heure de départ de la journée"
                  value={fmtTime(dayStart)}
                  onChange={(v) => {
                    if (v) changeDayStart(toMin(v));
                  }}
                  className="cursor-pointer rounded-lg border-[1.5px] border-[var(--turquoise)] bg-white/10 px-2 py-1 font-display text-[16px] font-extrabold text-[var(--turquoise)] outline-none hover:bg-white/20 [&>option]:text-black"
                />
                {/* l'heure ne vaut que pour la date affichée : les autres jours gardent 9h00 */}
                <span className="text-[10.5px] text-[var(--panel-fg-dim)]">
                  {dayStart === DEFAULT_DAY_START ? (
                    `Habituellement ${fmtTime(DEFAULT_DAY_START)}`
                  ) : (
                    <>
                      Modifiée pour ce jour
                      {!ro && (
                        <>
                          {" · "}
                          <button type="button" onClick={(e) => { e.preventDefault(); changeDayStart(DEFAULT_DAY_START); }} className="font-bold text-[var(--turquoise)] underline">
                            revenir à {fmtTime(DEFAULT_DAY_START)}
                          </button>
                        </>
                      )}
                    </>
                  )}
                </span>
              </label>
            </div>

            {loadingDay && <div className="py-6 text-center text-[13px] text-[var(--slate)]">Chargement…</div>}

            {!loadingDay && stops.length === 0 && (
              <div className="rounded-2xl border-[1.5px] border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-8 text-center text-[13px] text-[var(--slate)]">
                {tour ? `Aucun arrêt sur la tournée ${tour.number} ce jour. Glisse des points depuis le tableau « Tournées du jour ».` : "Aucune collecte planifiée ce jour."}
                <div className="mt-3 flex flex-wrap justify-center gap-2.5">
                  {!ro && !multi && (
                    <button type="button" onClick={copyFromLastWeek} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[13px] font-bold text-[var(--panel-fg)]">
                      Recopier la tournée de la semaine dernière
                    </button>
                  )}
                </div>
              </div>
            )}

            {sched.stops.map((s, i) => {
              const cancelled = s.status === "annule";
              const done = s.dbStatus === "collecte";
              return (
                <div key={s.id}>
                  {cancelled ? (
                    <div className="py-1 pl-[50px] text-[11px] font-semibold text-[var(--critical)] italic">Annulé — exclu du calcul de trajet et de la carte</div>
                  ) : s.kind === "pause" || (s.kind === "mission" && !s.address) ? null : (
                    <div className="flex items-center gap-1.5 py-0.5 pl-[50px] text-[11px] font-semibold text-[var(--muted)]">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-[13px] w-[13px]">
                        <path d="M12 5 V19 M6 13 L12 19 L18 13" />
                      </svg>
                      <span>
                        {fmtDuration(s.travelFromPrev)} de trajet · {s.travelKmFromPrev.toFixed(1)} km
                      </span>
                    </div>
                  )}
                  <div
                    draggable={!ro}
                    onDragStart={() => (dragSrcId.current = s.id)}
                    onDragEnd={() => setDragOverId(null)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOverId(s.id);
                    }}
                    onDragLeave={() => setDragOverId(null)}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDrop(s.id);
                    }}
                    className={`flex cursor-grab items-center gap-3 rounded-2xl border-[1.5px] bg-[var(--card)] px-3.5 py-3 shadow-[var(--shadow)] transition-[opacity,transform] ${KIND_BORDER[s.kind]} ${dragOverId === s.id ? "-translate-y-0.5 border-[var(--turquoise)]" : "border-[var(--border)]"} ${cancelled ? "opacity-55" : ""}`}
                  >
                    <span className="flex-none text-[var(--muted)]">
                      <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4">
                        <circle cx="9" cy="6" r="1.6" />
                        <circle cx="15" cy="6" r="1.6" />
                        <circle cx="9" cy="12" r="1.6" />
                        <circle cx="15" cy="12" r="1.6" />
                        <circle cx="9" cy="18" r="1.6" />
                        <circle cx="15" cy="18" r="1.6" />
                      </svg>
                    </span>
                    <span className="flex h-[26px] w-[26px] flex-none items-center justify-center rounded-full bg-[var(--track)] font-display text-xs font-extrabold text-[var(--navy)]" style={tour ? { background: tour.color, color: "#fff" } : undefined}>{i + 1}</span>
                    <span className={`w-[110px] flex-none leading-tight ${cancelled ? "opacity-60" : ""}`}>
                      <span className="block text-[9.5px] font-bold tracking-[0.05em] text-[var(--slate)] uppercase">{s.kind === "dropoff" ? "Dépose" : s.kind === "stock" ? (s.stockIn ? "Dépose stock" : "Prise stock") : s.kind === "pause" ? "Pause" : s.kind === "dechetterie" ? "Déchetterie" : s.kind === "mission" ? "Mission" : "Collecte"}</span>
                      {!cancelled && !ro && s.arrivalMin !== undefined ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setTimeEdit(timeEdit === s.id ? null : s.id);
                          }}
                          title="Choisir l'heure d'arrivée de cet arrêt (par demi-heure) : les arrêts suivants se recalculent"
                          className={`block w-[106px] cursor-pointer rounded-[8px] border-[1.5px] px-1 py-0.5 text-left font-display text-[14px] font-extrabold whitespace-nowrap text-[var(--navy)] ${s.fixedTime ? "border-[var(--turquoise)] bg-[var(--input-bg)]" : "border-transparent hover:border-[var(--border)]"}`}
                        >
                          {windowOfMin(s.arrivalMin)}
                        </button>
                      ) : (
                        <span className="block font-display text-[14px] font-extrabold whitespace-nowrap text-[var(--navy)]">{s.arrivalMin !== undefined ? windowOfMin(s.arrivalMin) : "—"}</span>
                      )}
                      {s.fixedTime && !cancelled && !ro && (
                        <button type="button" onClick={(e) => { e.stopPropagation(); void setFixedTime(s.id, null); }} title="Revenir à l'heure calculée automatiquement" className="block text-[10px] font-bold text-[var(--turquoise)] underline">
                          ✎ fixée · ↺ auto
                        </button>
                      )}
                      {s.arrivalMin !== undefined && (
                        <span className="block text-[10.5px] text-[var(--slate)]">→ vers {hm(ceil30(s.kind === "pause" ? Math.max(LUNCH_RESUME_FLOOR, s.arrivalMin + s.duration) : s.arrivalMin + s.duration))}</span>
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className={`truncate text-[13.5px] font-bold text-[var(--navy)] ${cancelled ? "line-through" : ""}`}>{s.name}</span>
                        <PassageBadges passage={s.passage} size={24} />
                        {s.photoPaths.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openGallery(s);
                            }}
                            title="Voir les photos prises par le logisticien"
                            className="flex h-8 flex-none items-center gap-1.5 rounded-full bg-[var(--turquoise)] px-3 text-[12px] font-bold whitespace-nowrap text-[#04262e] shadow-[0_2px_8px_-2px_rgba(79,193,214,0.7)] hover:brightness-95"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
                              <path d="M4 8 L7 4 H17 L20 8" />
                              <rect x="3" y="8" width="18" height="12" rx="2" />
                              <circle cx="12" cy="14" r="3.2" />
                            </svg>
                            {s.photoPaths.length} photo{s.photoPaths.length > 1 ? "s" : ""}
                          </button>
                        )}
                      </div>
                      {s.declared && (
                        <div className="mt-1 inline-block max-w-full rounded-lg bg-[var(--turquoise-bg,#e3f5f9)] px-2 py-1 text-[12px] leading-[1.3] font-semibold text-[#0e6b7a]" title="Déclaré par le partenaire depuis son lien : le logisticien le retrouve pré-rempli">
                          📦 Déclaré par le partenaire : {s.declared.text}{s.declared.value ? ` · valeur ${s.declared.value} €` : ""}{s.declared.files > 0 ? ` · ${s.declared.files} fichier${s.declared.files > 1 ? "s" : ""}` : ""}
                        </div>
                      )}
                      {s.teamNote && noteEdit?.id !== s.id && (
                        <div
                          className="mt-1 inline-block max-w-full rounded-lg border border-[#e2b93b] bg-[#fff4c9] px-2 py-1 text-[12px] leading-[1.3] font-semibold text-[#5b4300]"
                          title={`Visible par le logisticien${s.teamNoteAt ? ` · ajouté à ${new Date(s.teamNoteAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}`}
                        >
                          💬 {s.teamNote}
                        </div>
                      )}
                      {(s.teamFiles ?? []).length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {(s.teamFiles ?? []).map((f) => (
                            <button key={f.path} type="button" onClick={(e) => { e.stopPropagation(); void openTeamFile(f.path); }} title={`Ouvrir ${f.name}`} className="flex max-w-[220px] items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-[11.5px] font-semibold text-[var(--navy)] hover:border-[var(--turquoise)]">
                              <span>📎</span>
                              <span className="truncate">{f.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="text-[11.5px] text-[var(--slate)]">{s.cat}</div>
                      {(s.kind === "partner" || s.kind === "dropoff" || s.kind === "dechetterie") && s.creneaux && (() => {
                        const todaySlots = slotsForDate(s.creneaux, iso);
                        if (!todaySlots.length) return null;
                        const mismatch = s.arrivalMin !== undefined && outsideUsualSlots(s.arrivalMin, todaySlots);
                        return (
                          <div className={`text-[11px] ${mismatch ? "font-semibold text-[var(--warn)]" : "text-[var(--slate)]"}`}>
                            Créneau habituel : {todaySlots.map((sl) => `${sl.open}–${sl.close}`).join(", ")}
                            {mismatch ? " ⚠︎ hors créneau" : s.waitMin ? ` · ⏳ attente ${fmtDuration(s.waitMin)} avant l'ouverture` : ""}
                          </div>
                        );
                      })()}
                      {s.lateBy ? <div className="text-[11px] font-semibold text-[var(--warn)]">⚠︎ Heure fixée {fmtDuration(s.lateBy)} avant l&apos;arrivée possible (trajet)</div> : null}
                      {s.comment && s.kind === "mission" && <div className="text-[12.5px] leading-[1.4] font-semibold whitespace-pre-line text-[var(--navy)]">{s.comment}</div>}
                      {s.comment && (s.kind === "stock" || s.kind === "dropoff") && <div className="truncate text-[11px] text-[var(--stock-accent)] italic" title={s.comment}>{s.comment}</div>}
                    </span>
                    <span className={`flex-none rounded-[40px] px-2 py-[3px] text-[9.5px] font-bold tracking-[0.03em] uppercase ${cancelled ? "bg-[var(--critical-bg)] text-[var(--critical)]" : done ? "bg-[var(--good-bg)] text-[var(--good)]" : KIND_BADGE_CLS[s.kind] || "bg-[var(--track)] text-[var(--slate)]"}`}>
                      {cancelled ? "Annulé" : done ? "Réalisée" : KIND_BADGE[s.kind] || "Collecte"}
                    </span>
                    <span className="flex flex-none items-center gap-1">
                      <button type="button" disabled={ro} aria-label="10 minutes de moins" onClick={(e) => { e.stopPropagation(); updateDuration(i, step10(s.duration, -1)); }} className="flex h-7 w-7 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] text-[14px] font-bold text-[var(--navy)] hover:border-[var(--turquoise)] disabled:opacity-40">−</button>
                      <span title={s.kind === "pause" ? "Durée minimum garantie (la reprise ne se fait jamais avant 14h)" : "Durée sur place, par tranche de 10 minutes"} className="min-w-[38px] text-center text-xs font-semibold text-[var(--navy)]">{s.duration} min</span>
                      <button type="button" disabled={ro} aria-label="10 minutes de plus" onClick={(e) => { e.stopPropagation(); updateDuration(i, step10(s.duration, 1)); }} className="flex h-7 w-7 items-center justify-center rounded-full border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] text-[14px] font-bold text-[var(--navy)] hover:border-[var(--turquoise)] disabled:opacity-40">+</button>
                    </span>
                    <span className="flex flex-none gap-1.5">
                      {!ro && s.kind !== "pause" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setNoteEdit(noteEdit?.id === s.id ? null : { id: s.id, text: s.teamNote ?? "" });
                          }}
                          title="Écrire un commentaire : le logisticien le voit tout de suite sur son arrêt"
                          className={`flex h-[28px] flex-none items-center gap-1 rounded-full border-[1.5px] px-3 text-[11.5px] font-bold whitespace-nowrap hover:brightness-95 ${s.teamNote ? "border-[#e2b93b] bg-[#fff4c9] text-[#5b4300]" : "border-[var(--border)] bg-[var(--input-bg)] text-[var(--navy)]"}`}
                        >
                          💬 {s.teamNote ? "Modifier" : "Commentaire"}
                        </button>
                      )}
                      {!ro && s.kind !== "pause" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setFileEdit(fileEdit === s.id ? null : s.id);
                          }}
                          title="Joindre un fichier (PDF, Word, Excel, image…) : le logisticien le voit sur son arrêt"
                          className={`flex h-[28px] flex-none items-center gap-1 rounded-full border-[1.5px] px-3 text-[11.5px] font-bold whitespace-nowrap hover:brightness-95 ${(s.teamFiles ?? []).length ? "border-[var(--turquoise)] bg-[var(--input-bg)] text-[var(--navy)]" : "border-[var(--border)] bg-[var(--input-bg)] text-[var(--navy)]"}`}
                        >
                          📎 {(s.teamFiles ?? []).length ? `Fichiers (${(s.teamFiles ?? []).length})` : "Fichier"}
                        </button>
                      )}
                      {!ro && s.kind !== "pause" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (photoEdit !== s.id) void loadPhotoThumbs(s.photoPaths);
                            setPhotoEdit(photoEdit === s.id ? null : s.id);
                          }}
                          title="Ajouter une photo à cet arrêt : elle est rangée dans les photos de collecte du partenaire, à la date de l'arrêt"
                          className={`flex h-[28px] flex-none items-center gap-1 rounded-full border-[1.5px] px-3 text-[11.5px] font-bold whitespace-nowrap hover:brightness-95 ${s.photoPaths.length ? "border-[var(--turquoise)] bg-[var(--input-bg)] text-[var(--navy)]" : "border-[var(--border)] bg-[var(--input-bg)] text-[var(--navy)]"}`}
                        >
                          📷 {s.photoPaths.length ? `Photos (${s.photoPaths.length})` : "Photo"}
                        </button>
                      )}
                      {!ro && s.kind === "mission" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMissionForm({ id: s.id, text: s.comment ?? "", address: s.address, duration: s.duration });
                          }}
                          title="Modifier le texte, l'adresse ou la durée de la mission"
                          className="flex h-[28px] flex-none items-center gap-1 rounded-full border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 text-[11.5px] font-bold whitespace-nowrap text-[var(--navy)] hover:brightness-95"
                        >
                          ✎ Mission
                        </button>
                      )}
                      {!ro && !(s.kind === "stock" && !s.stockIn && done) && s.kind !== "pause" && s.kind !== "mission" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setResultMode("data");
                            setResultStop(s);
                          }}
                          title="Saisir les denrées, poids ou produits à la place du logisticien — le statut se met à jour tout seul"
                          className="flex h-[28px] flex-none items-center gap-1 rounded-full bg-[var(--navy-deep)] px-3 text-[11.5px] font-bold whitespace-nowrap text-[var(--panel-fg)] hover:brightness-110"
                        >
                          Compléter les infos
                        </button>
                      )}
                      {!ro && s.kind !== "pause" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setResultMode("status");
                            setResultStop(s);
                          }}
                          title="Changer le statut : à faire, réalisé (denrées, poids) ou annulé (motif)"
                          className={`flex h-[28px] flex-none items-center gap-1 rounded-full border-[1.5px] px-3 text-[11.5px] font-bold whitespace-nowrap hover:brightness-95 ${done ? "border-[var(--good)] bg-[var(--good-bg)] text-[var(--good)]" : cancelled ? "border-[var(--critical)] bg-[var(--critical-bg)] text-[var(--critical)]" : "border-[var(--border)] bg-[var(--input-bg)] text-[var(--navy)]"}`}
                        >
                          {done ? "Réalisée" : cancelled ? "Annulée" : "À faire"}
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3">
                            <path d="M6 9 L12 15 L18 9" />
                          </svg>
                        </button>
                      )}
                      {!done && !ro && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCancel(s.id);
                          }}
                          title={cancelled ? "Réactiver ce point" : "Marquer comme annulé"}
                          className={`flex h-[26px] w-[26px] items-center justify-center rounded-full border-[1.5px] ${cancelled ? "border-[var(--good)] bg-[var(--good-bg)] text-[var(--good)]" : "border-[var(--border)] bg-[var(--input-bg)] text-[var(--slate)] hover:border-[var(--critical)] hover:bg-[var(--critical-bg)] hover:text-[var(--critical)]"}`}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3">
                            {cancelled ? <path d="M20 6 L9 17 L4 12" /> : <path d="M6 6 L18 18 M18 6 L6 18" />}
                          </svg>
                        </button>
                      )}
                      {!done && !ro && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeStop(s.id);
                          }}
                          title="Retirer de la tournée"
                          className="flex h-[26px] w-[26px] items-center justify-center rounded-full border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] text-[var(--slate)] hover:border-[var(--critical)] hover:bg-[var(--critical-bg)] hover:text-[var(--critical)]"
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3">
                            <path d="M4 7 H20 M9 7 V4 H15 V7 M6 7 L7 20 H17 L18 7" />
                          </svg>
                        </button>
                      )}
                    </span>
                  </div>
                  {!ro && noteEdit?.id === s.id && (
                    <div className="mt-1.5 rounded-xl border-[1.5px] border-[#e2b93b] bg-[var(--input-bg)] p-3">
                      <textarea
                        autoFocus
                        maxLength={200}
                        value={noteEdit.text}
                        onChange={(e) => setNoteEdit({ id: s.id, text: e.target.value })}
                        placeholder="Ex : appeler Maryse avant d'arriver, elle prépare 3 caisses de plus"
                        className="min-h-[62px] w-full resize-y rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-2.5 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]"
                      />
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {NOTE_SUGGESTIONS.map((x) => (
                          <button key={x} type="button" onClick={() => setNoteEdit({ id: s.id, text: noteEdit.text.trim() ? `${noteEdit.text.trim()} · ${x}` : x })} className="rounded-full border border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--slate)] hover:border-[var(--turquoise)]">{x}</button>
                        ))}
                      </div>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button type="button" onClick={() => saveTeamNote(s.id, noteEdit.text)} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-1.5 text-[12.5px] font-bold text-[var(--panel-fg)]">Envoyer au logisticien</button>
                        {s.teamNote && <button type="button" onClick={() => saveTeamNote(s.id, "")} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--critical)]">Retirer</button>}
                        <button type="button" onClick={() => setNoteEdit(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--slate)]">Fermer</button>
                        <span className="ml-auto text-[11.5px] text-[var(--muted)]">{noteEdit.text.length} / 200</span>
                      </div>
                      <p className="mt-1.5 text-[11.5px] text-[var(--slate)]">Rattaché à cet arrêt de ce jour uniquement : il reste affiché au logisticien tant que tu ne le retires pas.</p>
                    </div>
                  )}
                  {!ro && !cancelled && timeEdit === s.id && s.arrivalMin !== undefined && (
                    <div className="mt-1.5 rounded-xl border-[1.5px] border-[var(--turquoise)] bg-[var(--input-bg)] p-3">
                      <div className="mb-2 text-[12.5px] font-bold text-[var(--navy)]">Heure d&apos;arrivée de cet arrêt</div>
                      <div className="flex flex-wrap gap-1.5">
                        {Array.from({ length: 29 }, (_, k) => 6 * 60 + k * 30).map((m) => {
                          const on = s.fixedTime ? s.fixedTime === toHHMM(m) : false;
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => {
                                void setFixedTime(s.id, toHHMM(m));
                                setTimeEdit(null);
                              }}
                              className={`h-8 rounded-[8px] border-[1.5px] px-2.5 text-[12.5px] font-bold ${on ? "border-[var(--turquoise)] bg-[var(--card)] text-[var(--navy)]" : m <= (s.arrivalMin ?? 0) && (s.arrivalMin ?? 0) < m + 30 ? "border-[var(--border-strong)] bg-[var(--card)] text-[var(--navy)]" : "border-[var(--border)] bg-[var(--card)] text-[var(--slate)] hover:border-[var(--turquoise)]"}`}
                            >
                              {hm(m)}
                            </button>
                          );
                        })}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        {s.fixedTime && (
                          <button type="button" onClick={() => { void setFixedTime(s.id, null); setTimeEdit(null); }} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--navy)]">
                            ↺ Revenir au calcul auto
                          </button>
                        )}
                        <button type="button" onClick={() => setTimeEdit(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--slate)]">Fermer</button>
                      </div>
                      <p className="mt-1.5 text-[11.5px] text-[var(--slate)]">Heure calculée : {windowOfMin(s.arrivalMin)}. Choisis le début de la demi-heure : les arrêts suivants se recalculent à partir de là.</p>
                    </div>
                  )}
                  {!ro && photoEdit === s.id && (
                    <div className="mt-1.5 rounded-xl border-[1.5px] border-[var(--turquoise)] bg-[var(--input-bg)] p-3">
                      <div className="mb-2 text-[12.5px] font-bold text-[var(--navy)]">Photos de cet arrêt</div>
                      {s.photoPaths.length === 0 && <p className="mb-2 text-[12px] text-[var(--slate)]">Aucune photo pour l&apos;instant.</p>}
                      {s.photoPaths.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-2">
                          {s.photoPaths.map((path) => (
                            <div key={path} className="relative h-[72px] w-[72px] overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--track)]">
                              {photoThumbs[path] && (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={photoThumbs[path]} alt="Photo de l'arrêt" className="h-full w-full object-cover" />
                              )}
                              <button type="button" onClick={() => void removeStopPhoto(s, path)} title="Retirer cette photo" className="absolute top-0.5 right-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/60 text-[12px] leading-none text-white hover:bg-[var(--critical)]">×</button>
                            </div>
                          ))}
                        </div>
                      )}
                      <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[40px] bg-[var(--navy-deep)] px-4 py-1.5 text-[12.5px] font-bold text-[var(--panel-fg)] ${photoBusy ? "opacity-60" : ""}`}>
                        {photoBusy ? "Envoi…" : "+ Ajouter une photo"}
                        <input type="file" accept="image/*" multiple hidden disabled={photoBusy} onChange={(e) => { const list = e.target.files; void addStopPhotos(s, list).then(() => { e.target.value = ""; }); }} />
                      </label>
                      <button type="button" onClick={() => setPhotoEdit(null)} className="ml-2 rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--slate)]">Fermer</button>
                      <p className="mt-1.5 text-[11.5px] text-[var(--slate)]">Les photos sont rangées dans « Mes photos de collecte » du {s.kind === "dropoff" ? "bénéficiaire" : "partenaire"}, à la date de cet arrêt (visibles de l&apos;équipe uniquement).</p>
                    </div>
                  )}
                  {!ro && fileEdit === s.id && (
                    <div className="mt-1.5 rounded-xl border-[1.5px] border-[var(--turquoise)] bg-[var(--input-bg)] p-3">
                      <div className="mb-2 text-[12.5px] font-bold text-[var(--navy)]">Fichiers de cet arrêt</div>
                      {(s.teamFiles ?? []).length === 0 && <p className="mb-2 text-[12px] text-[var(--slate)]">Aucun fichier joint pour l&apos;instant.</p>}
                      {(s.teamFiles ?? []).map((f) => (
                        <div key={f.path} className="flex items-center gap-2 border-t border-[var(--border)] py-1.5 first:border-t-0">
                          <button type="button" onClick={() => void openTeamFile(f.path)} className="min-w-0 flex-1 text-left">
                            <span className="block truncate text-[12.5px] font-semibold text-[var(--navy)] hover:text-[var(--turquoise)]">📎 {f.name}</span>
                            <span className="block text-[11px] text-[var(--slate)]">{fmtFileSize(f.size)}</span>
                          </button>
                          <button type="button" onClick={() => void removeTeamFile(s, f)} title="Retirer ce fichier" className="h-7 w-7 flex-none rounded-full text-[var(--slate)] hover:bg-[var(--critical-bg)] hover:text-[var(--critical)]">×</button>
                        </div>
                      ))}
                      <label className={`mt-2 inline-flex cursor-pointer items-center gap-1.5 rounded-[40px] bg-[var(--navy-deep)] px-4 py-1.5 text-[12.5px] font-bold text-[var(--panel-fg)] ${fileBusy ? "opacity-60" : ""}`}>
                        {fileBusy ? "Envoi…" : "+ Ajouter un fichier"}
                        <input type="file" multiple hidden disabled={fileBusy} onChange={(e) => { const list = e.target.files; void addTeamFiles(s, list).then(() => { e.target.value = ""; }); }} />
                      </label>
                      <button type="button" onClick={() => setFileEdit(null)} className="ml-2 rounded-[40px] border-[1.5px] border-[var(--border)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--slate)]">Fermer</button>
                      <p className="mt-1.5 text-[11.5px] text-[var(--slate)]">PDF, Word, Excel, image… 20 Mo maximum par fichier, 10 par arrêt. Le logisticien les ouvre depuis son arrêt. Ils sont aussi rangés dans « Mes documents » du {s.kind === "dropoff" ? "bénéficiaire" : "partenaire"}, à la date de cet arrêt (équipe uniquement).</p>
                    </div>
                  )}
                </div>
              );
            })}

            {activeStops.length > 0 && (
              <div className="flex items-center gap-3 rounded-2xl border-[1.5px] border-dashed border-[var(--border)] px-3.5 py-2.5 text-[12.5px] text-[var(--slate)]">
                <span className="flex h-[26px] w-[26px] flex-none items-center justify-center rounded-full bg-[var(--track)] text-sm">🏠</span>
                <span className="flex-1">
                  Retour Entrepôt Linkee · {fmtDuration(sched.returnMin)} de trajet · {sched.returnKm.toFixed(1)} km
                </span>
                <span className="font-display text-[15px] font-extrabold text-[var(--navy)]">{fmtTime(sched.dayEnd)}</span>
              </div>
            )}

            {dayMissions.length > 0 && (
              <div className="mt-1 mb-2 rounded-2xl border-[1.5px] border-[#c2410c] bg-[#c2410c0d] px-3.5 py-3">
                <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-bold text-[var(--navy)]">
                  📋 Missions de la Todo prévues ce jour
                  <a href="/todo" className="ml-auto text-[11.5px] font-bold text-[var(--turquoise)] underline">Ouvrir la Todo</a>
                </div>
                <div className="flex flex-col gap-1">
                  {dayMissions.map((m) => (
                    <div key={m.id} className={`flex items-center gap-2 text-[12.5px] ${m.status === "fait" ? "text-[var(--slate)] line-through" : "text-[var(--navy)]"}`}>
                      <span className="min-w-0 flex-1 truncate font-semibold">{m.title}</span>
                      <span className="flex-none rounded-[40px] bg-[var(--track)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--navy)]">{m.who}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {cityId && <DayLinks cityId={cityId} day={iso} canAssign={!ro} refresh={linksRefresh} />}

            {!ro && (
            <div className="mt-1 flex flex-wrap items-center gap-2.5 rounded-2xl border border-[var(--border)] bg-[var(--card)] px-3.5 py-3">
              <span className="text-[12.5px] font-bold text-[var(--navy)]">Ajouter un point à la tournée</span>
              <select value={addPlaceKey} onChange={(e) => setAddPlaceKey(e.target.value)} className={`${inputCls} !w-auto min-w-[220px] flex-1`}>
                {places.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.name} — {p.kind === "dropoff" ? "dépose" : p.kind === "stock" ? (p.direction === "entree" ? "dépose au stock" : "prise au stock") : p.citizen ? "🚶 lancer un Link citoyen" : "collecte"}
                    {p.kind === "partner" && formatCreneaux(p.creneaux) ? ` (${formatCreneaux(p.creneaux)})` : ""}
                  </option>
                ))}
              </select>
              {places.find((x) => x.key === addPlaceKey)?.citizen && (
                <span className="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold text-[var(--slate)]">
                  <input value={linkKg} onChange={(e) => setLinkKg(e.target.value)} inputMode="decimal" aria-label="Poids estimé en kg" className={`${inputCls} !w-[64px]`} /> kg
                  <input type="time" value={linkFrom} onChange={(e) => setLinkFrom(e.target.value)} aria-label="De" className={`${inputCls} !w-auto`} />
                  <input type="time" value={linkTo} onChange={(e) => setLinkTo(e.target.value)} aria-label="À" className={`${inputCls} !w-auto`} />
                  {parseFloat(linkKg.replace(",", ".")) > 25 && (() => { const k = parseFloat(linkKg.replace(",", ".")); const n = Math.ceil(k / 25); return <span className="basis-full text-[11.5px] font-bold text-[#c2410c]">⚠️ Plus de 25 kg : {k > 75 ? "75 kg maximum par demande" : `${n} Links de ${Math.round((k / n) * 10) / 10} kg seront créés (1/${n} à ${n}/${n}), à prendre par ${n} Linkers`}.</span>; })()}
                </span>
              )}
              <button type="button" onClick={addPlaceToTour} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[13px] font-bold text-[var(--panel-fg)]">
                {places.find((x) => x.key === addPlaceKey)?.citizen ? "🚶 Lancer le Link" : "+ Ajouter"}
              </button>
              <button type="button" onClick={() => setMissionForm({ text: "", address: "", duration: 30 })} className="rounded-[40px] border-[1.5px] border-dashed border-[#c2410c] px-4 py-2 font-display text-[13px] font-bold text-[#c2410c] hover:bg-[#c2410c1a]">
                + Mission
              </button>
              {!stops.some((s) => s.kind === "pause") && (
                <button type="button" onClick={addLunchStop} className="rounded-[40px] border-[1.5px] border-dashed border-[var(--border)] px-4 py-2 font-display text-[13px] font-bold text-[var(--slate)] hover:border-[var(--turquoise)] hover:text-[var(--turquoise)]">
                  + Pause déjeuner
                </button>
              )}
            </div>
            )}

            {!ro && missionForm && (
              <div className="mt-2 rounded-2xl border-[1.5px] border-[#c2410c] bg-[var(--card)] p-4">
                <h4 className="mb-2.5 font-display text-[15px] font-extrabold text-[var(--navy)]">{missionForm.id ? "Modifier la mission" : "Nouvelle mission"}</h4>
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Que faut-il faire ? (le logisticien le voit sur son arrêt)</label>
                <textarea value={missionForm.text} onChange={(e) => setMissionForm({ ...missionForm, text: e.target.value })} rows={3} maxLength={600} placeholder="Ex : Récupérer le colis chez le fournisseur, déposer les caisses vides au local…" className={`${inputCls} resize-y`} />
                <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_120px]">
                  <label className="text-[11.5px] font-semibold text-[var(--slate)]">
                    Adresse (facultatif — avec une adresse, le trajet est calculé)
                    <input value={missionForm.address} onChange={(e) => setMissionForm({ ...missionForm, address: e.target.value })} placeholder="Laisser vide si la mission se fait sur place" className={`${inputCls} mt-1`} />
                  </label>
                  <label className="text-[11.5px] font-semibold text-[var(--slate)]">
                    Durée (min)
                    <input type="number" min={10} step={10} value={missionForm.duration} onChange={(e) => setMissionForm({ ...missionForm, duration: +e.target.value })} className={`${inputCls} mt-1`} />
                  </label>
                </div>
                <div className="mt-3 flex gap-2.5">
                  <button type="button" onClick={() => void saveMission()} className="rounded-[40px] bg-[var(--navy-deep)] px-5 py-2 font-display text-[13px] font-bold text-[var(--panel-fg)]">
                    {missionForm.id ? "Enregistrer" : "Ajouter la mission"}
                  </button>
                  <button type="button" onClick={() => setMissionForm(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[13px] font-bold text-[var(--slate)]">
                    Annuler
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="mb-[18px] grid grid-cols-2 gap-3.5 lg:grid-cols-5">
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
              <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Distance totale</span>
              <span className="font-display text-2xl font-black text-[var(--navy)]">{sched.totalKm.toFixed(1)} km</span>
              <div className="mt-1 text-[11.5px] text-[var(--slate)]">sur {activeStops.length} points actifs</div>
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
              <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Trajet vs collecte</span>
              <span className="font-display text-2xl font-black text-[var(--navy)]">{fmtDuration(sched.totalTravel)}</span>
              <div className="mt-1 text-[11.5px] text-[var(--slate)]">{fmtDuration(sched.totalDuration)} passés sur place</div>
              <div className="mt-2 flex h-[7px] overflow-hidden rounded-md bg-[var(--track)]">
                {(() => {
                  const sum = sched.totalTravel + sched.totalDuration;
                  const travelPct = sum ? Math.round((sched.totalTravel / sum) * 100) : 0;
                  return (
                    <>
                      <span style={{ width: `${travelPct}%`, background: "var(--exc-accent)" }} />
                      <span style={{ width: `${100 - travelPct}%`, background: "var(--good)" }} />
                    </>
                  );
                })()}
              </div>
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
              <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Points de tournée</span>
              <span className="font-display text-2xl font-black text-[var(--navy)]">{activeStops.length}</span>
              <div className="mt-1 text-[11.5px] text-[var(--slate)]">{cancelledCount ? `${cancelledCount} annulé(s) exclu(s)` : `${stops.filter((s) => s.kind === "exceptionnel").length} exceptionnel(s)`}</div>
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
              <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">Amplitude horaire</span>
              <span className={`font-display text-2xl font-black ${overflow > 0 ? "text-[var(--critical)]" : "text-[var(--good)]"}`}>
                {fmtTime(dayStart)} → {fmtTime(sched.dayEnd)}
              </span>
              <div className="mt-1 text-[11.5px] text-[var(--slate)]">{fmtDuration(sched.dayEnd - dayStart)} au total</div>
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
              <span className="mb-1.5 block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">{overflow > 0 ? "Dépassement" : "Marge disponible"}</span>
              <span className={`font-display text-2xl font-black ${overflow > 0 ? "text-[var(--critical)]" : "text-[var(--good)]"}`}>{fmtDuration(Math.abs(overflow))}</span>
              <div className="mt-1 text-[11.5px] text-[var(--slate)]">avant 18h00</div>
            </div>
          </div>

          <div className={`flex items-center gap-2.5 rounded-2xl px-4 py-3 text-[13px] font-semibold ${activeStops.length === 0 || overflow <= 0 ? "bg-[var(--good-bg)] text-[var(--good)]" : "bg-[var(--critical-bg)] text-[var(--critical)]"}`}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-[18px] flex-none">
              {activeStops.length === 0 || overflow <= 0 ? <path d="M20 6 L9 17 L4 12" /> : <path d="M12 9 V13 M12 17 H12.01" />}
            </svg>
            {activeStops.length === 0 ? (
              <span>Aucune collecte active ce jour.</span>
            ) : overflow > 0 ? (
              <span>
                Tournée <strong>non réalisable</strong> dans les créneaux 9h-12h / 13h-18h — dépassement de {fmtDuration(overflow)} après 18h00. Retirez un point ou avancez le départ.
              </span>
            ) : (
              <span>
                Tournée <strong>réalisable</strong> — marge de {fmtDuration(-overflow)} avant 18h00.
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
          {weekDays
            .filter((d) => d.getDay() !== 0 || weekLines.some((l) => l.date === isoDate(d)))
            .map((d) => {
              const key = isoDate(d);
              const isToday = key === isoDate(new Date());
              const lines = weekLines.filter((l) => l.date === key);
              return (
                <div key={key} className={`rounded-2xl border bg-[var(--card)] p-4 shadow-[var(--shadow)] ${isToday ? "border-[var(--turquoise)]" : "border-[var(--border)]"}`}>
                  <h4 className="mb-2.5 font-display text-base font-extrabold text-[var(--navy)]">
                    {DOW_NAMES[d.getDay()]} {d.getDate()} {MONTH_NAMES[d.getMonth()].slice(0, 4)}.{isToday ? " · aujourd'hui" : ""}
                  </h4>
                  {lines.length === 0 ? (
                    <p className="text-[12.5px] text-[var(--slate)]">Rien de planifié.</p>
                  ) : (
                    // une seule tournée : la liste telle quelle ; plusieurs : un bloc coloré par numéro de tournée
                    (multi ? [...Array.from(new Set(lines.map((l) => l.tourNo).filter((n): n is number => !!n))).sort((x, y) => x - y), null] : [null]).map((n) => {
                      const own = multi ? lines.filter((l) => l.tourNo === n || (!n && !l.tourNo)) : lines;
                      if (!own.length) return null;
                      const color = n ? tourColor(n) : NO_TOUR_COLOR;
                      return (
                        <div key={n ?? "none"} className={multi ? "mb-2 border-l-4 pl-2 last:mb-0" : ""} style={multi ? { borderColor: color } : undefined}>
                          {multi && <div className="text-[12px] font-extrabold" style={{ color }}>{n ? `Tournée ${n}` : "Hors tournée"}</div>}
                          {own.map((l, i) => (
                            <div key={i} className="flex justify-between gap-2.5 border-b border-[var(--border)] py-1.5 text-[12.5px] last:border-none">
                              <span className="flex-none font-bold text-[var(--slate)]">{l.status === "annule" ? "Annulé" : (l.time ?? "—")}</span>
                              <span className="truncate text-right font-semibold text-[var(--navy)]">{l.name}</span>
                            </div>
                          ))}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
        </div>
      )}

      {resultStop && cityId && (
        <AdminStopModal
          stop={{ id: resultStop.id, name: resultStop.name, kind: resultStop.kind, partnerId: resultStop.partnerId, cat: resultStop.cat, stockIn: resultStop.stockIn }}
          cityId={cityId}
          date={iso}
          current={resultStop.dbStatus}
          mode={resultMode}
          onClose={() => setResultStop(null)}
          onSaved={(r) => {
            const id = resultStop.id;
            setStops((prev) => prev.map((s) => (s.id === id ? { ...s, status: r.status === "annule" ? "annule" : "planifie", dbStatus: r.status === "todo" ? "todo" : r.status, photoPaths: r.photoPaths } : s)));
            setResultStop(null);
            loadWeek();
            showToast(r.status === "annule" ? "Arrêt marqué comme annulé." : r.status === "todo" ? "Arrêt remis à faire." : "Arrêt enregistré comme réalisé — visible dans les statistiques.");
          }}
        />
      )}

      {gallery && (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 p-4" onClick={() => setGallery(null)}>
          <div className="max-h-[90vh] w-full max-w-[720px] overflow-auto rounded-[20px] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h4 className="font-display text-[17px] font-extrabold text-[var(--navy)]">Photos — {gallery.name}</h4>
              <button type="button" onClick={() => setGallery(null)} className="rounded-full border-[1.5px] border-[var(--border)] px-3 py-1 text-[12px] font-bold text-[var(--slate)]">
                Fermer
              </button>
            </div>
            {gallery.urls.length === 0 ? (
              <p className="text-[13px] text-[var(--slate)]">Impossible d&apos;afficher les photos.</p>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                {gallery.urls.map((u, i) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={i} src={u} alt={`Photo ${i + 1}`} className="w-full rounded-xl object-cover" />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {toast && <div className="fixed bottom-[26px] left-1/2 z-[999] max-w-[380px] -translate-x-1/2 rounded-[14px] bg-[var(--navy-deep)] px-[18px] py-3 text-center text-[13px] font-semibold text-[var(--panel-fg)] shadow-[var(--shadow)]">{toast}</div>}
    </div>
  );
}

const inputCls = "w-full rounded-[10px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-2.5 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";
const labelCls = "mb-[5px] block text-[11px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase";
