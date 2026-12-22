"use client";

import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

export type MapPoint = { lat: number; lng: number; label: string; color: string; num: number | "home" | "?"; time?: string; /** point de dépose : carré */ square?: boolean };
export type MapPath = { color: string; path: [number, number][] };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** OpenStreetMap map with numbered stops and the road route. Load it with next/dynamic({ ssr: false }). */
export default function RouteMap({ points, line, paths, height = 340 }: { points: MapPoint[]; line: [number, number][]; /** plusieurs tracés colorés (une tournée chacun), à la place de `line` */ paths?: MapPath[]; height?: number }) {
  const fitted = useRef("");
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { scrollWheelZoom: false, zoomControl: true }).setView([45.764, 4.8357], 12); // Lyon
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    map.current = m;
    fitted.current = ""; // carte neuve : à recadrer
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const g = layer.current;
    if (!m || !g) return;
    g.clearLayers();
    const path = paths ? paths.flatMap((p) => p.path) : line.length > 1 ? line : points.map((p) => [p.lat, p.lng] as [number, number]);
    if (paths) {
      for (const t of paths) {
        if (t.path.length < 2) continue;
        L.polyline(t.path, { color: "#fff", weight: 7, opacity: 0.85 }).addTo(g);
        L.polyline(t.path, { color: t.color, weight: 4, opacity: 0.9 }).addTo(g);
      }
    } else if (path.length > 1) {
      L.polyline(path, { color: "#001641", weight: 5, opacity: 0.35 }).addTo(g);
      L.polyline(path, { color: "#4FC1D6", weight: 3, opacity: 0.95 }).addTo(g);
    }
    for (const p of points) {
      const home = p.num === "home";
      const icon = L.divIcon({
        className: "",
        iconSize: [30, 30],
        iconAnchor: [15, 15],
        html: `<div style="width:30px;height:30px;border-radius:${p.square ? "7px" : "50%"};background:${p.color};color:#fff;border:2.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:700 13px system-ui,sans-serif">${home ? "⌂" : p.num}</div>`,
      });
      const tip = `<strong>${esc(p.label)}</strong>${p.time ? `<br/>${esc(p.time)}` : ""}`;
      L.marker([p.lat, p.lng], { icon }).bindTooltip(tip, { direction: "top", offset: [0, -14] }).addTo(g);
    }
    const all = [...path, ...points.map((p) => [p.lat, p.lng] as [number, number])];
    // on ne recadre que si les points ou les tracés changent : le zoom choisi à la main n'est pas annulé à chaque rafraîchissement
    const key = all.length + ":" + points.map((p) => `${p.lat},${p.lng}`).join("|");
    if (all.length && key !== fitted.current) {
      fitted.current = key;
      m.fitBounds(L.latLngBounds(all), { padding: [30, 30], maxZoom: 15 });
    }
  }, [points, line, paths]);

  return <div ref={el} style={{ height }} className="z-0 w-full overflow-hidden rounded-xl border border-[var(--border)]" />;
}
