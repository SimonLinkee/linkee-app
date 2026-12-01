"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { CityProvider, useCity } from "@/components/admin/CityContext";
import { canAdminCity } from "@/lib/roles";
import LinkeeLogo from "@/components/LinkeeLogo";
import NotificationBell from "@/components/NotificationBell";
import NotificationPopup from "@/components/NotificationPopup";
import AckAlert from "@/components/AckAlert";

/** Frame of the Superadmin's mobile app: slim header (home, city), one column, no side menu. */
function Frame({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { ready, cities, city, isAll, select, canSwitch, role } = useCity();
  // the national view does not exist on mobile: pick a city
  useEffect(() => {
    if (ready && canSwitch && isAll && cities[0]) select(cities[0].id);
  }, [ready, canSwitch, isAll, cities, select]);
  const home = path === "/mobile";
  // l'accueil à tuiles /mobile sert le Superadmin, la Comptabilité et le Responsable d'antenne ; le Resp. Distribution
  // (qui n'ouvre que /mobile/links) revient plutôt à /version, son propre accueil mobile.
  const homeHref = canAdminCity(role) ? "/mobile" : "/version";
  return (
    <div className="mx-auto min-h-screen max-w-[560px] px-4 pt-3 pb-24">
      <header className="mb-4 flex items-center justify-between gap-2">
        {home ? (
          <div className="flex items-end gap-0.5">
            <LinkeeLogo h={35} />
          </div>
        ) : (
          <Link href={homeHref} className="flex h-11 items-center gap-1.5 rounded-full bg-[var(--navy-deep)] px-4 text-[14px] font-bold text-[var(--panel-fg)]">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
              <path d="M15 5 L8 12 L15 19" />
            </svg>
            Accueil
          </Link>
        )}
        {ready && canSwitch && cities.length > 0 && (
          <select
            value={city?.id ?? ""}
            onChange={(e) => select(e.target.value)}
            className="h-11 max-w-[200px] rounded-full border-0 px-4 text-[14px] font-bold text-white"
            style={{ background: city?.color ?? "var(--slate)" }}
            aria-label="Ville"
          >
            {cities.map((c) => (
              <option key={c.id} value={c.id} className="text-[#111]">{c.name}</option>
            ))}
          </select>
        )}
      </header>
      {/* notifications : bien visibles sur téléphone, juste sous la ville */}
      <div className="-mt-2 mb-3 flex justify-end">
        <NotificationBell align="right" size="lg" label="Notifications" />
      </div>
      <NotificationPopup />
      <AckAlert />
      {/* key: switching city remounts the page so it reloads that city's data */}
      <main key={city?.id ?? "none"}>{!ready ? <p className="py-10 text-center text-[14px] text-[var(--slate)]">Chargement…</p> : children}</main>
    </div>
  );
}

export default function MobileShell({ children }: { children: ReactNode }) {
  return (
    <CityProvider>
      <Frame>{children}</Frame>
    </CityProvider>
  );
}
