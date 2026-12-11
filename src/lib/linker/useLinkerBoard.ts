"use client";

// Les Links vus par le Linker connecté : ceux qu'il peut prendre (triés par distance, sans limite de rayon)
// et ceux déjà pris par les autres Linkers de sa ville (avec le nom de celui qui l'a pris).
// Partagé par l'accueil (« Links près de moi ») et la carte.
import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useLinker } from "@/components/linker/LinkerContext";
import { geocode, toKm, type LatLng } from "@/lib/geocode";
import { MAX_KG } from "@/lib/linker/gamification";
import { fetchLinkerLinks, type LinkerLink } from "@/lib/linker/linkerLinks";

export type BoardLink = { link: LinkerLink; g: LatLng | null; dist: number | null };

export function useLinkerBoard() {
  const { ready, linker } = useLinker();
  const [all, setAll] = useState<LinkerLink[]>([]);
  const [coords, setCoords] = useState<Record<string, LatLng | null>>({});
  const [origin, setOrigin] = useState<LatLng | null>(null);
  const [loading, setLoading] = useState(true);

  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!ready || !linker) return;
    let alive = true;
    const load = async () => {
      const rows = await fetchLinkerLinks(createClient());
      if (!alive) return;
      setAll(rows);
      setUpdatedAt(new Date());
      setLoading(false);
    };
    void load();
    const t = window.setInterval(load, 30000); // un Link pris par un autre / créé ou modifié au Planning apparaît sans recharger
    const onVisible = () => { if (document.visibilityState === "visible") void load(); }; // retour sur l'appli : on remet à jour tout de suite
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => { alive = false; window.clearInterval(t); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible); };
  }, [ready, linker, tick]);

  // position du Linker : géolocalisation du navigateur si accordée, sinon son adresse de référence
  useEffect(() => {
    if (!linker) return;
    let done = false;
    const fallback = () => { if (!done && linker.address_ref) geocode(linker.address_ref).then(setOrigin); };
    if ("geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => { done = true; setOrigin({ lat: pos.coords.latitude, lng: pos.coords.longitude }); },
        fallback,
        { timeout: 4000 },
      );
      const t = setTimeout(fallback, 4200);
      return () => clearTimeout(t);
    }
    fallback();
  }, [linker]);

  const open = useMemo(() => all.filter((l) => l.status === "proposee"), [all]);
  // adresses à placer sur la carte : prise ET dépose des Links à prendre ou déjà pris par moi
  const toPlace = useMemo(() => all.filter((l) => l.status === "proposee" || (l.linker_id === linker?.id && (l.status === "acceptee" || l.status === "collectee"))), [all, linker]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (const r of toPlace) {
        for (const addr of [r.partner_address, r.beneficiary_address]) {
          if (cancelled) return;
          if (!addr || coords[addr] !== undefined) continue;
          const g = await geocode(addr);
          if (cancelled) return;
          setCoords((prev) => ({ ...prev, [addr]: g }));
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toPlace]);

  /** À prendre : compatibles avec le profil (poids, frais), du plus proche au plus loin. Plus de limite de rayon. */
  const available = useMemo<BoardLink[]>(() => {
    if (!linker) return [];
    return open
      .filter((r) => r.kg_estime <= MAX_KG.walk && !(r.is_fresh && !linker.cold_ok) && !!r.partner_allow_backpack)
      .map((r) => {
        const g = r.partner_address ? coords[r.partner_address] ?? null : null;
        const dist = g && origin ? Math.hypot(toKm(g, origin).x, toKm(g, origin).y) : null;
        return { link: r, g, dist };
      })
      .sort((a, b) => (a.dist ?? 999) - (b.dist ?? 999));
  }, [open, coords, origin, linker]);

  /** Déjà pris par un autre Linker de la ville (acceptés ou collectés, à venir). */
  const taken = useMemo(() => all.filter((l) => l.linker_id && l.linker_id !== linker?.id && (l.status === "acceptee" || l.status === "collectee")), [all, linker]);

  /** Mes Links : à venir (acceptés / récupérés, du plus proche au plus lointain) et déjà faits (les plus récents d'abord). */
  const mine = useMemo(() => all.filter((l) => l.linker_id && l.linker_id === linker?.id && (l.status === "acceptee" || l.status === "collectee" || (l.status === "annulee" && l.window_date >= new Date().toISOString().slice(0, 10)))), [all, linker]);
  const done = useMemo(() => all.filter((l) => l.linker_id && l.linker_id === linker?.id && l.status === "livree").sort((a, b) => b.window_date.localeCompare(a.window_date)).slice(0, 15), [all, linker]);

  return { ready, linker, loading, available, taken, mine, done, coords, updatedAt, refresh: () => setTick((n) => n + 1) };
}
