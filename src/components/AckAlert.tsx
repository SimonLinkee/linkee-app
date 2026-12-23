"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

// Notification « à confirmer » : prend TOUT L'ÉCRAN tant que la personne n'a pas appuyé sur « OK, j'ai vu » (migration 100).
// Utilisée pour les demandes de collecte des partenaires : on doit être sûr que l'équipe les a vues.
// La confirmation est enregistrée par personne (ack_at) ; la notification reste dans la cloche.
export type Notif = { id: string; type: string; title: string; body: string | null; link: string | null; created_at: string };

export default function AckAlert() {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const [queue, setQueue] = useState<Notif[]>([]);
  const [busy, setBusy] = useState(false);
  const seen = useRef<string | null>(null);
  const [now, setNow] = useState(() => Date.now()); // pour « il y a X min », rafraîchi toutes les 30 s
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let live = true;
    async function check() {
      void supabase.rpc("run_link_reminders"); // relances des Links (migration 104) : sans effet s'il n'y a rien à envoyer
      // seulement MES notifications : la base laisse aussi l'expéditeur relire celles qu'il a envoyées aux autres
      const { data: s } = await supabase.auth.getSession();
      const uid = s.session?.user.id;
      if (!uid) return;
      const { data, error } = await supabase
        .from("notifications")
        .select("id,type,title,body,link,created_at")
        .eq("user_id", uid)
        .eq("ack_required", true)
        .is("ack_at", null)
        .order("created_at", { ascending: true })
        .limit(20);
      if (live && !error) setQueue((data ?? []) as Notif[]);
    }
    (async () => {
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user || !live) return;
      void check();
      // temps réel : une nouvelle demande apparaît tout de suite ; une confirmation faite sur un autre appareil fait disparaître l'écran
      channel = supabase
        .channel("ack-" + auth.user.id)
        .on("postgres_changes", { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${auth.user.id}` }, () => void check())
        .subscribe();
    })();
    const poll = window.setInterval(() => void check(), 30000); // filet de sécurité si le temps réel n'est pas actif
    const onVisible = () => document.visibilityState === "visible" && void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
      if (channel) supabase.removeChannel(channel);
    };
  }, [supabase]);

  const n = queue[0];

  // un petit signal (vibration) quand une nouvelle demande s'affiche
  useEffect(() => {
    if (n && seen.current !== n.id) {
      seen.current = n.id;
      try {
        navigator.vibrate?.([250, 120, 250]);
      } catch {
        /* vibration non disponible */
      }
    }
  }, [n]);

  if (!n) return null;

  async function confirm(andOpen: boolean) {
    if (!n || busy) return;
    setBusy(true);
    const link = n.link;
    const { error } = await supabase.from("notifications").update({ ack_at: new Date().toISOString() }).eq("id", n.id);
    setBusy(false);
    if (error) return; // pas de réseau : l'écran reste, on réessaie
    setQueue((q) => q.filter((x) => x.id !== n.id));
    if (andOpen && link) router.push(link);
  }

  return <AckScreen n={n} count={queue.length} now={now} busy={busy} onOk={() => void confirm(false)} onOpen={() => void confirm(true)} />;
}

/** L'écran plein écran lui-même (sans logique), pour pouvoir le prévisualiser. */
export function AckScreen({ n, count, now, busy, onOk, onOpen }: { n: Notif; count: number; now: number; busy: boolean; onOk: () => void; onOpen: () => void }) {
  const mins = Math.max(0, Math.round((now - new Date(n.created_at).getTime()) / 60000));
  const ago = mins < 1 ? "à l'instant" : mins < 60 ? `il y a ${mins} min` : mins < 1440 ? `il y a ${Math.round(mins / 60)} h` : new Date(n.created_at).toLocaleDateString("fr-FR", { day: "numeric", month: "long" });

  const cancel = n.type === "cancel"; // annulation d'une collecte par un partenaire : rouge ; demande de collecte : orange
  const link = n.type === "link"; // un Link à prendre (Linkers)
  const accent = cancel ? "#d64545" : link ? "#2a9db0" : "#eb6834";
  return (
    <div
      className="fixed inset-0 z-[1500] flex flex-col bg-[var(--navy-deep)] px-6 text-[var(--panel-fg)]"
      style={{ paddingTop: "max(24px, env(safe-area-inset-top))", paddingBottom: "max(24px, env(safe-area-inset-bottom))" }}
      role="alertdialog"
      aria-modal="true"
      aria-label="Notification à confirmer"
    >
      <div className="mx-auto flex w-full max-w-[560px] items-center gap-3">
        <span className="rounded-[40px] px-3.5 py-1.5 text-[12px] font-extrabold tracking-[0.08em] text-white uppercase" style={{ background: accent }}>À confirmer</span>
        <span className="ml-auto text-[13px] text-[var(--panel-fg-dim)]">{count > 1 ? `1 sur ${count}` : ""}</span>
      </div>

      <div className="mx-auto flex w-full max-w-[560px] flex-1 flex-col justify-center">
        <div className="mb-5 flex h-[84px] w-[84px] items-center justify-center rounded-full text-[44px]" style={{ background: accent, boxShadow: `0 0 0 10px ${accent}40` }} aria-hidden="true">
          {cancel ? "✖" : link ? "🎒" : "🚚"}
        </div>
        <h1 className="font-display text-[34px] leading-[1.05] font-black sm:text-[42px]">{n.title}</h1>
        {n.body && <p className="mt-5 text-[22px] leading-[1.35] font-semibold whitespace-pre-line sm:text-[26px]">{n.body}</p>}
        <p className="mt-4 text-[14px] text-[var(--panel-fg-dim)]">{ago} · {cancel ? "la collecte est annulée dans le planning et reste dans la cloche des notifications." : link ? "le premier Linker qui le prend l'a : ouvre-le vite." : "elle est déjà dans le planning et reste dans la cloche des notifications."}</p>
      </div>

      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-3">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onOk}
          className="min-h-[68px] rounded-[40px] bg-white px-6 font-display text-[24px] font-black text-[var(--navy-deep)] disabled:opacity-60"
        >
          {busy ? "…" : "OK, j'ai vu"}
        </button>
        {n.link && (
          <button type="button" disabled={busy} onClick={onOpen} className="min-h-[52px] rounded-[40px] border-[1.5px] border-white/40 px-6 font-display text-[16px] font-bold text-[var(--panel-fg)] disabled:opacity-60">
            {link ? "OK et voir le Link" : `OK et ouvrir ${n.link === "/journee" ? "ma journée" : "le planning"}`}
          </button>
        )}
      </div>
    </div>
  );
}
