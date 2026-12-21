"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { useLinker } from "@/components/linker/LinkerContext";
import { geocode, toKm } from "@/lib/geocode";
import { signedUrls } from "@/lib/photos";
import { accessChips, fetchLinkerLinks, type LinkerLink, type PhoneContact } from "@/lib/linker/linkerLinks";

const DENREES = ["Boulangerie", "Fruits et légumes", "Produits frais", "Secs", "Plats préparés", "Autres"];
type DeclItem = { denree?: string; kg?: number; note?: string; name?: string; quantity?: number; unit?: string };
type Declaration = { items: DeclItem[]; value: number | string | null; note: string | null; nb_files: number | null; last_at: string };
const declKg = (i: DeclItem) => Math.round((Number(i.kg) || 0) * 100) / 100;
const declLabel = (i: DeclItem) => i.name || i.note || i.denree || "Produit";
const declLinesFor = (d: Declaration) => d.items.map((i) => ({ denree: i.denree || "Autres", name: i.name || i.note || "", kg: declKg(i) > 0 ? String(declKg(i)) : "" }));
const declaredLines = declLinesFor;
/** La déclaration peut être confirmée telle quelle seulement si chaque ligne a un poids. */
const declComplete = (d: Declaration) => d.items.length > 0 && d.items.every((i) => declKg(i) > 0);
const fmtWin = (r: LinkerLink) => `${r.window_from.slice(0, 5)} – ${r.window_to.slice(0, 5)}`;
const fmtDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });

function PhoneList({ label, contacts, note }: { label: string; contacts: PhoneContact[] | null; note?: string | null }) {
  const list = (contacts ?? []).filter((c) => c.tel);
  if (!list.length && !note) return null;
  return (
    <div className="mt-2.5">
      <div className="text-[10.5px] font-bold tracking-[0.03em] text-[var(--slate)] uppercase">{label}</div>
      {list.map((c, i) => (
        <a key={i} href={`tel:${c.tel}`} className="mt-1.5 flex min-h-[42px] items-center justify-center gap-2 rounded-[40px] bg-[var(--turquoise)] px-3 font-display text-[14px] font-bold text-[#04262e]">
          📞 {[c.nom, c.type].filter(Boolean).join(" · ") || "Appeler"} — {c.tel}
        </a>
      ))}
      {note && <p className="mt-1.5 rounded-[12px] bg-[var(--track)] px-3 py-2 text-[12.5px] font-semibold text-[var(--navy)]">🔑 {note}</p>}
    </div>
  );
}

export default function LinkFichePage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const { linker } = useLinker();
  const [row, setRow] = useState<LinkerLink | null>(null);
  const [dist, setDist] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // ce que le Linker a récupéré : une ligne par produit (denrée, nom libre, kg), comme sur l'appli du logisticien
  type Line = { denree: string; name: string; kg: string };
  const [lines, setLines] = useState<Line[]>([]);
  const [photoUrls, setPhotoUrls] = useState<string[]>([]);
  const [confirmRelease, setConfirmRelease] = useState(false);
  // ce que le partenaire a déclaré depuis son lien pour ce Link (migration 117) : le Linker le confirme, ou corrige / complète lui-même
  const [decl, setDecl] = useState<Declaration | null>(null);
  const [correcting, setCorrecting] = useState(false);

  async function loadDecl(id: string) {
    const d = await supabase.rpc("link_declaration", { p_link_id: id });
    const r = (Array.isArray(d.data) ? d.data[0] : d.data) as Declaration | null | undefined;
    setDecl(!d.error && r && Array.isArray(r.items) ? r : null);
    return !d.error && r && Array.isArray(r.items) ? r : null;
  }

  async function load() {
    const all = await fetchLinkerLinks(supabase);
    const r = all.find((x) => x.id === params.id) ?? null;
    setRow(r);
    if (r && (r.status === "collectee" || r.status === "acceptee")) {
      const own = await supabase.from("links").select("items").eq("id", r.id).maybeSingle();
      const saved = (own.data as { items?: { denree: string; name: string; kg: number }[] | null } | null)?.items ?? [];
      const declared = r.linker_id === linker?.id ? await loadDecl(r.id) : null;
      setLines((cur) => cur.length ? cur : saved.length ? saved.map((i) => ({ denree: i.denree, name: i.name ?? "", kg: String(i.kg) })) : declared?.items.length ? declaredLines(declared) : [{ denree: DENREES.includes(r.denree ?? "") ? (r.denree as string) : "Boulangerie", name: "", kg: String(r.kg_estime) }]);
    }
    setLoading(false);
    if (r?.photo_paths?.length) signedUrls(supabase, r.photo_paths).then((urls) => setPhotoUrls(urls.filter(Boolean)));
    if (r?.partner_address && r?.beneficiary_address) {
      const [a, b] = await Promise.all([geocode(r.partner_address), geocode(r.beneficiary_address)]);
      if (a && b) setDist(Math.hypot(toKm(b, a).x, toKm(b, a).y));
    }
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.id]);

  if (loading) return <p className="py-10 text-center text-[14px] font-semibold text-[var(--slate)]">Chargement…</p>;
  if (!row) return <p className="py-10 text-center text-[14px] font-semibold text-[var(--slate)]">Ce Link n&apos;existe plus — il a peut-être été pris par un autre Linker.</p>;

  const mine = row.linker_id === linker?.id;
  const chips = accessChips(row.partner_access);

  async function toggleConfirmed() {
    if (!row) return;
    const next = !row.asso_confirmed;
    const { data, error } = await supabase.from("links").update({ asso_confirmed: next }).eq("id", row.id).select("id");
    if (error || !data?.length) return setErr("Impossible d'enregistrer pour l'instant.");
    setRow({ ...row, asso_confirmed: next });
  }
  async function accept() {
    setBusy(true);
    setErr("");
    const { error } = await supabase.rpc("accept_link", { p_link_id: row!.id });
    setBusy(false);
    if (error) { setErr(error.message); return load(); }
    load();
  }
  async function release() {
    setBusy(true);
    setErr("");
    const { error } = await supabase.rpc("release_link", { p_link_id: row!.id });
    setBusy(false);
    if (error) return setErr(error.message);
    router.push("/linker/accueil");
  }
  async function collected() {
    setBusy(true);
    setErr("");
    const { error } = await supabase.rpc("mark_link_collected", { p_link_id: row!.id });
    setBusy(false);
    if (error) return setErr(error.message);
    load();
  }
  const kgOf = (l: Line) => parseFloat(l.kg.replace(",", ".")) || 0;
  const total = Math.round(lines.reduce((a, l) => a + kgOf(l), 0) * 100) / 100;
  /** validated = le Linker confirme la déclaration du partenaire telle quelle (lignes du partenaire) ; sinon il livre ce qu'il a noté lui-même */
  async function deliver(validated = false) {
    const src: Line[] = validated && decl ? declLinesFor(decl) : lines;
    const filled = src.filter((l) => kgOf(l) > 0);
    if (!filled.length) return setErr("Note au moins un produit avec son poids.");
    const w = Math.round(filled.reduce((a, l) => a + kgOf(l), 0) * 100) / 100;
    setBusy(true);
    setErr("");
    const sv = await supabase.rpc("set_link_items", { p_link_id: row!.id, p_items: filled.map((l) => ({ denree: l.denree, name: l.name.trim(), kg: kgOf(l) })), ...(validated ? { p_validated: true } : {}) });
    if (sv.error) { setBusy(false); return setErr("Contenu non enregistré : " + sv.error.message + " (la migration 117 est-elle passée ?)"); }
    const { error } = await supabase.rpc("deliver_link", { p_link_id: row!.id, p_weight: w });
    setBusy(false);
    if (error) return setErr(error.message);
    router.push("/linker/recompense");
  }

  return (
    <div className="flex flex-col gap-3.5 pb-4">
      <button type="button" onClick={() => router.push("/linker/accueil")} className="w-fit text-[13px] font-bold text-[var(--slate)]">← Links près de moi</button>

      <div className="rounded-[22px] border border-[var(--border)] bg-[var(--card)] p-4 shadow-[var(--shadow)]">
        <span className="inline-flex items-center gap-1.5 rounded-[40px] px-3 py-1 text-[11.5px] font-bold text-white" style={{ background: row.is_fresh ? "#4fc1d6" : row.kg_estime > 25 ? "#2a78d6" : "#ff9a3c" }}>
          {row.is_fresh ? "🧊 Collecte de frais" : row.kg_estime > 25 ? "🚗 Collecte voiture" : "🎒 Collecte sac à dos"}
        </span>
        <div className="mt-2 flex items-center gap-2.5">
          <div className="min-w-0 flex-1">
            <h1 className="font-display text-[24px] leading-tight font-black text-[var(--navy)]">{row.partner_name}</h1>
            <p className="text-[13px] font-semibold text-[var(--slate)]">{row.partner_address}</p>
          </div>
          {mine && (row.status === "acceptee" || row.status === "collectee") && (row.partner_contacts ?? []).some((c) => c.tel) && (
            <a href={`tel:${(row.partner_contacts ?? []).find((c) => c.tel)!.tel}`} aria-label={`Appeler ${row.partner_name ?? "le partenaire"}`} title="Appeler : le don est-il dispo ?" className="flex h-12 w-12 flex-none items-center justify-center rounded-full bg-[var(--turquoise)] text-[22px] text-[#04262e]">📞</a>
          )}
        </div>
        {mine && row.status === "annulee" && (
          <div className="mt-2 rounded-[14px] bg-[var(--critical-bg)] px-3.5 py-3 text-[13px] font-bold text-[var(--critical)]">❌ Ce Link a été annulé{row.motif ? ` : ${row.motif}` : "."}</div>
        )}
        {mine && row.team_note && (
          <div className="mt-2 rounded-[14px] border-2 border-[#e2b93b] bg-[#fff4c9] px-3.5 py-3 text-[13px] font-semibold text-[#5b4300]">💬 <strong>Message de l&apos;antenne :</strong> {row.team_note}</div>
        )}
        {row.denree && <p className="mt-1 text-[12.5px] font-bold text-[var(--navy)]">🧺 {row.denree}</p>}
        {chips.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {chips.map((c) => <span key={c} className="rounded-[40px] bg-[var(--track)] px-2.5 py-1 text-[11px] font-bold text-[var(--navy)]">{c}</span>)}
          </div>
        )}
        {photoUrls.length > 0 && (
          <div className="mt-2 flex gap-2 overflow-x-auto">
            {photoUrls.map((u, i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={i} src={u} alt="" className="h-20 w-20 flex-none rounded-[14px] object-cover" />
            ))}
          </div>
        )}

        <div className="mt-3 grid grid-cols-3 gap-2">
          <div className="rounded-[14px] bg-[var(--track)] p-2.5 text-center">
            <div className="font-display text-[18px] font-black text-[var(--navy)]">{row.kg_estime} kg</div>
            <div className="text-[10px] font-bold text-[var(--slate)]">volume estimé</div>
          </div>
          <div className="rounded-[14px] bg-[var(--track)] p-2.5 text-center">
            <div className="font-display text-[13px] leading-tight font-black text-[var(--navy)]">{fmtDay(row.window_date)}<br />{fmtWin(row)}</div>
            <div className="text-[10px] font-bold text-[var(--slate)]">fenêtre</div>
          </div>
          <div className="rounded-[14px] bg-[var(--good-bg)] p-2.5 text-center">
            <div className="font-display text-[18px] font-black text-[var(--good)]">+1</div>
            <div className="text-[10px] font-bold text-[var(--slate)]">level à la livraison</div>
          </div>
        </div>

        <div className="mt-3 rounded-[16px] bg-[#f4f8ff] p-3">
          <div className="text-[10.5px] font-bold tracking-[0.03em] text-[var(--blue,#2a78d6)] uppercase">🏠 Association de destination</div>
          <div className="flex items-center gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="font-display text-[17px] leading-tight font-extrabold text-[var(--navy)]">{row.beneficiary_name}</div>
              <div className="text-[12.5px] font-semibold text-[var(--slate)]">{row.beneficiary_address}</div>
            </div>
            {mine && (row.status === "acceptee" || row.status === "collectee") && (row.beneficiary_contacts ?? []).some((c) => c.tel) && (
              <a href={`tel:${(row.beneficiary_contacts ?? []).find((c) => c.tel)!.tel}`} aria-label={`Appeler ${row.beneficiary_name ?? "l'association"}`} className="flex h-12 w-12 flex-none items-center justify-center rounded-full bg-[var(--turquoise)] text-[22px] text-[#04262e]">📞</a>
            )}
          </div>
          {dist != null && <div className="mt-1 text-[12px] font-bold text-[var(--navy)]">Trajet magasin → asso : {dist.toFixed(1)} km</div>}
          {row.beneficiary_address && (
            <a href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(row.beneficiary_address)}&travelmode=${linker?.transport === "velo" ? "bicycling" : "walking"}`} target="_blank" rel="noreferrer" className="mt-2 flex min-h-[42px] items-center justify-center gap-2 rounded-[40px] border-2 border-[var(--border)] bg-white px-3 font-display text-[14px] font-bold text-[var(--navy)]">🧭 Y aller</a>
          )}
        </div>

        {row.status === "proposee" && !row.linker_id && (
          <>
            <div className="mt-3 rounded-[14px] bg-[#fff7dd] px-3.5 py-3 text-[12.5px] leading-[1.5] font-semibold text-[var(--navy)]">
              ✅ Accepte ce Link quand tu connais les contraintes : adresses, créneau, poids. Les numéros de téléphone et les codes d&apos;accès s&apos;affichent juste après, une fois le Link accepté.
            </div>
            {err && <p className="mt-2 rounded-[12px] bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-bold text-[var(--critical)]">{err}</p>}
            <button type="button" disabled={busy} onClick={accept} className="mt-3 flex min-h-[52px] w-full items-center justify-center rounded-[40px] bg-[var(--navy-deep)] font-display text-[16px] font-bold text-[var(--panel-fg)] disabled:opacity-45">
              {busy ? "…" : "Accepter ce Link"}
            </button>
            <p className="mt-1.5 text-center text-[11px] font-semibold text-[var(--muted)]">Premier arrivé, premier servi. Tu pourras te désister avant de collecter.</p>
          </>
        )}

        {mine && (row.status === "acceptee" || row.status === "collectee") && (
          <div className="mt-3 rounded-[16px] border-2 border-[var(--good)] bg-[var(--good-bg)] p-3">
            <div className="font-display text-[15px] font-extrabold text-[var(--navy)]">📞 Contacts</div>
            <PhoneList label="Association de destination" contacts={row.beneficiary_contacts} note={row.beneficiary_access_note} />
            <PhoneList label={`Chez ${row.partner_name ?? "le partenaire"}`} contacts={row.partner_contacts} note={row.partner_access_note} />
            {!(row.beneficiary_contacts?.length || row.partner_contacts?.length) && <p className="mt-1.5 text-[12.5px] font-semibold text-[var(--slate)]">Aucun numéro renseigné pour ce Link. Contacte l&apos;antenne si besoin.</p>}
          </div>
        )}

        {mine && row.status === "acceptee" && (
          <>
            <div className="mt-3 rounded-[14px] bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-bold text-[var(--navy)]">🕐 Passe chez {row.partner_name} entre {fmtWin(row)}.</div>
            <div className="mt-2.5 rounded-[14px] bg-[#fff7dd] px-3.5 py-3 text-[12.5px] leading-[1.5] font-semibold text-[var(--navy)]">
              ⚠️ Avant de partir, appelle l&apos;association pour t&apos;assurer qu&apos;elle peut réceptionner le don.
            </div>
            <button type="button" onClick={toggleConfirmed} className="mt-2.5 flex min-h-[46px] w-full items-center gap-2.5 rounded-[14px] border-2 p-2.5 text-left text-[13px] font-bold" style={{ borderColor: row.asso_confirmed ? "var(--good)" : "var(--border)", background: row.asso_confirmed ? "var(--good-bg)" : "var(--card)" }}>
              <span className="flex h-6 w-6 flex-none items-center justify-center rounded-[8px] text-white" style={{ background: row.asso_confirmed ? "var(--good)" : "#fff", border: row.asso_confirmed ? "none" : "2px solid var(--border)", color: row.asso_confirmed ? "#fff" : "transparent" }}>✓</span>
              Association contactée, livraison OK
            </button>
            {err && <p className="mt-2 rounded-[12px] bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-bold text-[var(--critical)]">{err}</p>}
            <button type="button" disabled={busy} onClick={collected} className="mt-3 flex min-h-[52px] w-full items-center justify-center rounded-[40px] bg-[var(--good)] font-display text-[16px] font-bold text-white disabled:opacity-60">
              🎒 J&apos;ai récupéré les produits
            </button>
            {!confirmRelease ? (
              <button type="button" onClick={() => setConfirmRelease(true)} className="mt-2 w-full py-2 text-center text-[12.5px] font-bold text-[var(--slate)] underline">
                Je ne peux plus : me désister
              </button>
            ) : (
              <div className="mt-2 rounded-[14px] bg-[var(--critical-bg)] p-3 text-center">
                <p className="text-[12.5px] font-bold text-[var(--critical)]">Le Link sera de nouveau proposé aux autres Linkers et l&apos;antenne sera prévenue.</p>
                <div className="mt-2 flex gap-2">
                  <button type="button" disabled={busy} onClick={release} className="flex min-h-[42px] flex-1 items-center justify-center rounded-[40px] bg-[var(--critical)] font-display text-[14px] font-bold text-white disabled:opacity-60">Oui, me désister</button>
                  <button type="button" onClick={() => setConfirmRelease(false)} className="flex min-h-[42px] flex-1 items-center justify-center rounded-[40px] bg-[var(--card)] font-display text-[14px] font-bold text-[var(--navy)]">Non, je garde</button>
                </div>
              </div>
            )}
          </>
        )}

        {mine && row.status === "collectee" && decl && !correcting && (
          <div className="mt-3 rounded-[16px] border-2 border-[var(--good)] bg-[var(--good-bg)] p-3">
            <div className="font-display text-[15px] font-extrabold text-[var(--navy)]">📋 {row.partner_name} a déclaré ce don</div>
            <p className="mt-0.5 text-[12px] font-semibold text-[var(--slate)]">Compare avec ce que tu as réellement récupéré : si c&apos;est bon, confirme en un clic ; sinon corrige.</p>
            <ul className="mt-2 flex flex-col gap-1.5">
              {decl.items.map((i, k) => (
                <li key={k} className="flex items-center gap-2 rounded-[12px] bg-white px-3 py-2 text-[13.5px] font-semibold text-[var(--navy)] shadow">
                  <span className="min-w-0 flex-1">{declLabel(i)}{i.quantity && i.unit && i.unit !== "kg" ? <span className="text-[var(--slate)]"> · {i.quantity} {i.unit === "unite" ? "unité(s)" : i.unit}</span> : null}{i.name && i.denree ? <span className="block text-[11.5px] text-[var(--slate)]">{i.denree}</span> : null}</span>
                  <span className="flex-none font-display text-[16px] font-black">{declKg(i) > 0 ? `${declKg(i).toLocaleString("fr-FR")} kg` : "poids ?"}</span>
                </li>
              ))}
            </ul>
            {Number(decl.value) > 0 && <p className="mt-2 text-[12.5px] font-bold text-[var(--navy)]">Valeur déclarée : {Number(decl.value).toLocaleString("fr-FR")} €</p>}
            {decl.note && <p className="mt-1 text-[12.5px] font-semibold text-[var(--slate)]">💬 {decl.note}</p>}
            {(decl.nb_files ?? 0) > 0 && <p className="mt-1 text-[12px] font-semibold text-[var(--slate)]">📎 {decl.nb_files} document(s) joint(s) (visibles par l&apos;antenne)</p>}
            {err && <p className="mt-2 rounded-[12px] bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-bold text-[var(--critical)]">{err}</p>}
            {declComplete(decl) ? (
              <button type="button" disabled={busy} onClick={() => deliver(true)} className="mt-3 flex min-h-[52px] w-full items-center justify-center rounded-[40px] bg-[var(--good)] px-3 text-center font-display text-[15px] font-bold text-white disabled:opacity-60">
                ✅ C&apos;est exact : je confirme et je livre
              </button>
            ) : (
              <p className="mt-3 rounded-[12px] bg-[#fff7dd] px-3 py-2 text-[12.5px] font-bold text-[var(--navy)]">Il manque un poids sur au moins une ligne : pèse et complète ci-dessous.</p>
            )}
            <button type="button" onClick={() => setCorrecting(true)} className="mt-2 flex min-h-[46px] w-full items-center justify-center rounded-[40px] border-2 border-[var(--border)] bg-white px-3 font-display text-[14px] font-bold text-[var(--navy)]">
              ✏️ Ce n&apos;est pas exact : je corrige / complète
            </button>
          </div>
        )}

        {mine && row.status === "collectee" && (!decl || correcting || !declComplete(decl)) && (
          <div className="mt-3 rounded-[16px] bg-[#fff7dd] p-3">
            <div className="font-display text-[15px] font-extrabold text-[var(--navy)]">🧺 Note ce que tu as récupéré</div>
            {decl ? (
              <p className="mt-0.5 text-[12px] font-semibold text-[var(--slate)]">Les lignes du partenaire sont déjà là : change un poids, retire ou ajoute un produit, puis livre.</p>
            ) : (
              <div className="mt-1 flex items-center gap-2 rounded-[12px] bg-white px-3 py-2 text-[12px] font-semibold text-[var(--slate)]">
                <span className="min-w-0 flex-1">Le partenaire n&apos;a rien déclaré pour l&apos;instant : note toi-même ce que tu as récupéré.</span>
                <button type="button" disabled={busy} onClick={async () => { const d = await loadDecl(row.id); if (d?.items.length && !lines.some((l) => l.name || (parseFloat(l.kg.replace(",", ".")) || 0) !== Number(row.kg_estime))) setLines(declLinesFor(d)); }} className="flex-none rounded-[40px] border-2 border-[var(--border)] bg-white px-3 py-1.5 text-[12px] font-bold text-[var(--navy)]">🔄 Revérifier</button>
              </div>
            )}
            <p className="mt-1.5 text-[12px] font-semibold text-[var(--slate)]">Une ligne par produit : la catégorie, le nom (facultatif, ex. « pains spéciaux ») et le poids en kg.</p>
            <div className="mt-2 flex flex-col gap-2">
              {lines.map((l, i) => (
                <div key={i} className="rounded-[14px] bg-white p-2.5 shadow">
                  <div className="flex gap-2">
                    <select value={l.denree} onChange={(e) => setLines((p) => p.map((x, k) => (k === i ? { ...x, denree: e.target.value } : x)))} className="min-h-[42px] min-w-0 flex-1 rounded-[12px] border-2 border-[var(--border)] bg-white px-2 text-[14px] font-bold text-[var(--navy)]">
                      {DENREES.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <input value={l.kg} onChange={(e) => setLines((p) => p.map((x, k) => (k === i ? { ...x, kg: e.target.value } : x)))} inputMode="decimal" placeholder="kg" className="min-h-[42px] w-[84px] rounded-[12px] border-2 border-[var(--border)] bg-white px-2 text-center font-display text-[18px] font-black text-[var(--navy)]" />
                    {lines.length > 1 && <button type="button" aria-label="Retirer cette ligne" onClick={() => setLines((p) => p.filter((_, k) => k !== i))} className="flex h-[42px] w-[42px] flex-none items-center justify-center rounded-[12px] bg-[var(--track)] text-[16px] font-bold text-[var(--slate)]">✕</button>}
                  </div>
                  <input value={l.name} onChange={(e) => setLines((p) => p.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} placeholder="Produit (facultatif) : pains spéciaux, tomates…" className="mt-2 min-h-[40px] w-full rounded-[12px] border-2 border-[var(--border)] bg-white px-3 text-[13.5px] font-semibold text-[var(--navy)]" />
                </div>
              ))}
            </div>
            <button type="button" onClick={() => setLines((p) => [...p, { denree: "Boulangerie", name: "", kg: "" }])} className="mt-2 w-full rounded-[40px] border-2 border-dashed border-[var(--border)] py-2.5 text-[13.5px] font-bold text-[var(--navy)]">+ Ajouter un produit</button>
            <div className="mt-2.5 text-center font-display text-[18px] font-black text-[var(--navy)]">Total : {total.toLocaleString("fr-FR")} kg</div>
            {err && <p className="mt-2 rounded-[12px] bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-bold text-[var(--critical)]">{err}</p>}
            <button type="button" disabled={busy} onClick={() => deliver(false)} className="mt-3 flex min-h-[52px] w-full items-center justify-center rounded-[40px] bg-[var(--good)] font-display text-[16px] font-bold text-white disabled:opacity-60">
              ✅ Livré à l&apos;association
            </button>
            {decl && correcting && declComplete(decl) && (
              <button type="button" onClick={() => setCorrecting(false)} className="mt-2 w-full py-2 text-center text-[12.5px] font-bold text-[var(--slate)] underline">← Finalement, la déclaration du partenaire est exacte</button>
            )}
          </div>
        )}

        {(row.status === "livree" || (row.status !== "proposee" && !mine)) && (
          <div className="mt-3 rounded-[14px] bg-[var(--track)] px-3 py-2.5 text-center text-[13px] font-bold text-[var(--slate)]">
            {row.status === "livree" ? "✅ Ce Link est terminé." : row.taker_name ? `Ce Link a été pris par ${row.taker_name}.` : "Ce Link a été pris par un autre Linker."}
          </div>
        )}
      </div>
    </div>
  );
}
