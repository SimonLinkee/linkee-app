"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { CH, type CharKey } from "@/lib/linker/characters";
import { useLinkerBoard, type BoardLink } from "@/lib/linker/useLinkerBoard";
import type { ClickPoint, MapLine } from "@/components/PointsMap";

const PointsMap = dynamic(() => import("@/components/PointsMap"), { ssr: false, loading: () => <div className="flex h-[380px] items-center justify-center text-[13px] text-[var(--slate)]">Chargement de la carte…</div> });

const fmtWin = (r: { window_from: string; window_to: string }) => `${r.window_from.slice(0, 5)} – ${r.window_to.slice(0, 5)}`;
const fmtDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });

/** « 1/2 », « 2/2 » : Link coupé en plusieurs passages de 25 kg maximum */
const partOf = (denree: string | null | undefined) => /^(\d+\/\d+)\b/.exec(denree ?? "")?.[1] ?? null;

const localIso = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function LinkRow({ r, dist, showDay }: { r: BoardLink["link"]; dist: number | null; showDay: boolean }) {
  return (
    <Link href={`/linker/link/${r.id}`} className="flex items-center gap-3 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-3">
      <span className="flex h-12 w-12 flex-none items-center justify-center rounded-[14px] text-[22px]" style={{ background: r.is_fresh ? "#e0f4f7" : "#fff3c4" }}>
        {r.is_fresh ? "🧊" : r.kg_estime > 25 ? "🚗" : "🎒"}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-display text-[16px] font-extrabold text-[var(--navy)]">{r.partner_name}{partOf(r.denree) && <span className="ml-1.5 rounded-[40px] bg-[#fff3c4] px-2 py-0.5 align-middle text-[11px] font-bold text-[#7a5a00]">{partOf(r.denree)}</span>}</span>
        <span className="block text-[12px] font-semibold text-[var(--slate)]">{showDay ? `${fmtDay(r.window_date)} · ` : ""}{fmtWin(r)} · {r.kg_estime} kg</span>
        {r.beneficiary_name && <span className="block truncate text-[12px] font-semibold text-[var(--slate)]">🏠 Livrer à {r.beneficiary_name}</span>}
      </span>
      {dist != null && (
        <span className="text-right">
          <span className="block font-display text-[17px] font-black" style={{ color: "#eb6834" }}>{dist.toFixed(1)} km</span>
          <span className="block text-[10.5px] font-bold text-[var(--good)]">+1 level</span>
        </span>
      )}
    </Link>
  );
}

export default function LinkerAccueilPage() {
  const { ready, linker, loading, available: withDist, taken, mine, done, coords, updatedAt, refresh } = useLinkerBoard();
  const today = localIso();
  // à prendre aujourd'hui : TOUS les Links du jour encore à pourvoir, dans l'ordre du planning (heure de début, puis proximité)
  const todayList = withDist.filter((x) => x.link.window_date <= today).sort((a, b) => a.link.window_from.localeCompare(b.link.window_from) || (a.dist ?? 999) - (b.dist ?? 999));
  const laterList = withDist.filter((x) => x.link.window_date > today).sort((a, b) => a.link.window_date.localeCompare(b.link.window_date) || a.link.window_from.localeCompare(b.link.window_from)); // les jours suivants : liste, jamais sur la carte

  // carte du jour : pour chaque Link (à prendre aujourd'hui, ou à moi aujourd'hui), la prise (rond) et la dépose (carré) reliées par un trait
  const mapLinks = [
    ...todayList.map((x) => x.link),
    ...mine.filter((r) => r.window_date <= today && r.status !== "annulee"),
  ];
  const points: ClickPoint[] = [];
  const lines: MapLine[] = [];
  for (const r of mapLinks) {
    const a = r.partner_address ? coords[r.partner_address] : null;
    const d = r.beneficiary_address ? coords[r.beneficiary_address] : null;
    const color = r.linker_id ? "#1a8f68" : r.is_fresh ? "#4fc1d6" : "#ff9a3c";
    if (a) points.push({ id: r.id, lat: a.lat, lng: a.lng, label: `Prise : ${r.partner_name ?? "Link"}`, sub: `${fmtWin(r)} · ${r.kg_estime} kg`, color });
    if (d) points.push({ id: r.id, lat: d.lat, lng: d.lng, label: `Dépose : ${r.beneficiary_name ?? "destination"}`, sub: r.partner_name ?? undefined, color: "#0b2a5b", kind: "drop" });
    if (a && d) lines.push({ from: [a.lat, a.lng], to: [d.lat, d.lng], color });
  }

  if (!ready || !linker) return <p className="py-10 text-center text-[14px] font-semibold text-[var(--slate)]">Chargement…</p>;

  const dayTitle = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  return (
    <div className="flex flex-col gap-3 pb-4">
      <div className="flex flex-col gap-2">
        <h1 className="font-display text-[22px] leading-none font-black text-[var(--navy)]">🟢 Mes Links prévus{mine.length > 0 ? ` (${mine.length})` : ""}</h1>
        <p className="-mt-0.5 text-[12px] font-semibold text-[var(--slate)]">Ceux où tu es déjà positionné : tu n&apos;as plus qu&apos;à y aller.</p>
        {mine.length === 0 && <p className="rounded-[18px] border border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-4 text-center text-[13px] font-semibold text-[var(--slate)]">Aucun Link prévu pour toi. Prends-en un dans « À prendre » plus bas.</p>}
          {mine.map((r) => {
            const tel = (r.beneficiary_contacts ?? []).find((c) => c.tel)?.tel;
            const telPartner = (r.partner_contacts ?? []).find((c) => c.tel)?.tel;
            const cancelled = r.status === "annulee";
            return (
              <div key={r.id} className={`rounded-[18px] border-2 bg-[var(--card)] p-3 ${cancelled ? "border-[var(--critical)] opacity-80" : "border-[var(--good)]"}`}>
                <Link href={`/linker/link/${r.id}`} className="block">
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-display text-[15px] font-extrabold text-[var(--navy)]">{fmtDay(r.window_date)} · {fmtWin(r)}</span>
                    <span className="rounded-[40px] px-2.5 py-0.5 text-[11px] font-bold" style={cancelled ? { background: "var(--critical-bg)", color: "var(--critical)" } : { background: "var(--good-bg)", color: "var(--good)" }}>{cancelled ? "annulé" : r.status === "collectee" ? "récupéré" : "accepté"}</span>
                  </span>
                </Link>
                {/* une ligne par lieu : nom + adresse à gauche, bouton téléphone vert à droite */}
                <div className="mt-1.5 flex items-center gap-2">
                  <Link href={`/linker/link/${r.id}`} className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-bold text-[var(--navy)]">🛍️ {r.partner_name} <span className="font-semibold text-[var(--slate)]">· {r.kg_estime} kg{partOf(r.denree) ? ` · ${partOf(r.denree)}` : ""}</span></span>
                    {r.partner_address && <span className="block truncate text-[12px] font-semibold text-[var(--slate)]">{r.partner_address}</span>}
                  </Link>
                  {!cancelled && telPartner && <a href={`tel:${telPartner}`} aria-label={`Appeler ${r.partner_name ?? "le partenaire"}`} className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-[var(--turquoise)] text-[20px] text-[#04262e]">📞</a>}
                </div>
                {(r.beneficiary_name || r.beneficiary_address) && (
                  <div className="mt-1.5 flex items-center gap-2">
                    <Link href={`/linker/link/${r.id}`} className="min-w-0 flex-1">
                      {r.beneficiary_name && <span className="block truncate text-[13px] font-bold text-[var(--navy)]">🏠 Livrer à : {r.beneficiary_name}</span>}
                      {r.beneficiary_address && <span className="block truncate text-[12px] font-semibold text-[var(--slate)]">{r.beneficiary_address}</span>}
                    </Link>
                    {!cancelled && tel && <a href={`tel:${tel}`} aria-label={`Appeler ${r.beneficiary_name ?? "l'association"}`} className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-[var(--turquoise)] text-[20px] text-[#04262e]">📞</a>}
                  </div>
                )}
                <Link href={`/linker/link/${r.id}`} className="mt-1 block">
                  {cancelled && r.motif && <span className="block text-[12px] font-bold text-[var(--critical)]">{r.motif}</span>}
                  {r.team_note && !cancelled && <span className="mt-1 block rounded-[10px] bg-[#fff4c9] px-2.5 py-1.5 text-[12px] font-semibold text-[#5b4300]">💬 {r.team_note}</span>}
                  <span className="mt-1 block text-[11.5px] font-bold text-[#eb6834]">Voir la fiche et les contacts →</span>
                </Link>
              </div>
            );
          })}
      </div>

      <div className="mt-3 border-t-2 border-[var(--border)] pt-3" />
      <div className="flex items-center justify-between gap-2">
        <h1 className="font-display text-[22px] leading-none font-black text-[var(--navy)]">🟠 À prendre aujourd&apos;hui</h1>
        <button type="button" onClick={refresh} className="flex-none rounded-[40px] border-[1.5px] border-[var(--border)] bg-[var(--card)] px-3 py-1.5 text-[12.5px] font-bold text-[var(--navy)]">↻ Actualiser</button>
      </div>
      <p className="-mt-1 text-[12px] font-semibold text-[var(--slate)]">
        <span className="capitalize">{dayTitle}</span> · {todayList.length} à prendre — touche un Link pour te positionner · dans l&apos;ordre du planning
        {updatedAt ? ` · à jour à ${updatedAt.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}
      </p>

      {loading ? (
        <p className="py-10 text-center text-[13px] text-[var(--slate)]">Chargement des Links…</p>
      ) : todayList.length === 0 ? (
        <p className="rounded-[18px] border border-dashed border-[var(--border)] bg-[var(--card)] px-4 py-6 text-center text-[13px] font-semibold text-[var(--slate)]">
          Aucun Link à prendre aujourd&apos;hui (un Link dont l&apos;heure de début est passée n&apos;est plus proposé). {laterList.length > 0 ? "Les Links des prochains jours sont plus bas." : "Tu seras prévenu dès qu'un partenaire en demande un."}
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {todayList.map(({ link: r, dist }) => <LinkRow key={r.id} r={r} dist={dist} showDay={false} />)}
        </div>
      )}

      {mapLinks.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          <h2 className="font-display text-[17px] font-black text-[var(--navy)]">🗺️ Trajets du jour</h2>
          <p className="-mt-1 text-[12px] font-semibold text-[var(--slate)]">● la prise · ■ la dépose, reliées par un trait. Orange : à prendre · vert : à toi. Touche un point pour ouvrir le Link.</p>
          <PointsMap points={points} lines={lines} selectedId={null} onSelect={(id) => (window.location.href = `/linker/link/${id}`)} height={380} />
        </div>
      )}

      {laterList.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          <h2 className="font-display text-[17px] font-black text-[var(--navy)]">🟠 À prendre les jours suivants ({laterList.length})</h2>
          <p className="-mt-1 text-[12px] font-semibold text-[var(--slate)]">Pas sur la carte (réservée à aujourd&apos;hui). Touche un Link pour te positionner.</p>
          {laterList.map(({ link: r, dist }) => <LinkRow key={r.id} r={r} dist={dist} showDay />)}
        </div>
      )}

      {done.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          <h2 className="font-display text-[17px] font-black text-[var(--navy)]">Déjà faits ({done.length})</h2>
          {done.map((r) => (
            <Link key={r.id} href={`/linker/link/${r.id}`} className="flex items-center gap-3 rounded-[18px] border border-[var(--border)] bg-[var(--card)] p-3">
              <span className="flex h-10 w-10 flex-none items-center justify-center rounded-[14px] bg-[var(--good-bg)] text-[20px]">✅</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-display text-[14.5px] font-extrabold text-[var(--navy)]">{r.partner_name}</span>
                <span className="block text-[12px] font-semibold text-[var(--slate)]">{fmtDay(r.window_date)} · {r.kg_estime} kg{r.beneficiary_name ? ` → ${r.beneficiary_name}` : ""}</span>
              </span>
            </Link>
          ))}
        </div>
      )}

      {taken.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          <h2 className="font-display text-[17px] font-black text-[var(--navy)]">Déjà pris ({taken.length})</h2>
          {taken.map((r) => (
            <div key={r.id} className="flex items-center gap-3 rounded-[18px] border border-[var(--border)] bg-[var(--track)] p-3">
              <span className="flex h-11 w-11 flex-none items-center justify-center rounded-[14px] bg-[var(--card)] text-[22px]">{CH[r.taker_character as CharKey]?.e ?? "🙂"}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-display text-[15px] font-extrabold text-[var(--navy)]">{r.partner_name}</span>
                <span className="block text-[12px] font-semibold text-[var(--slate)]">{fmtDay(r.window_date)} · {fmtWin(r)} · {r.kg_estime} kg</span>
              </span>
              <span className="text-right">
                <span className="block text-[12.5px] font-extrabold text-[var(--navy)]">{r.taker_name ?? "Un Linker"}</span>
                <span className="block text-[10.5px] font-bold text-[var(--slate)]">{r.status === "collectee" ? "collecté" : "pris"}{r.taker_level ? ` · lvl ${r.taker_level}` : ""}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
