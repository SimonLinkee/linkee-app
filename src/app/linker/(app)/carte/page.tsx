"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// L'ancienne page « Links » est devenue l'accueil : on renvoie les anciens liens (notifications, favoris) au bon endroit.
export default function LinkerCarteRedirect() {
  const router = useRouter();
  useEffect(() => { router.replace("/linker/accueil"); }, [router]);
  return <p className="py-10 text-center text-[14px] font-semibold text-[var(--slate)]">Chargement…</p>;
}
