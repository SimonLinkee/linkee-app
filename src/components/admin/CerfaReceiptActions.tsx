"use client";

// Boutons d'un reçu du générateur (télécharger, valider, envoyer, annuler) et la fenêtre de validation / envoi.
import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { areEmails, cerfaDefaultRecipient, cerfaPeriodPhrase, cerfaRecipients, cerfaTargets, defaultCerfaMessage, fmtEuro } from "@/lib/cerfa";
import { partnerOf, receiptFile, receiptFileName, receiptState, saveFile, validateReceipt, type Receipt } from "@/lib/cerfaReceipts";

export type Notice = { ok: boolean; text: string };
type Dialog = { to: string; custom: boolean; message: string; validate: boolean };

export default function CerfaReceiptActions({ receipt: r, onDone }: { receipt: Receipt; onDone: (notice: Notice) => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = receiptState(r);
  const partner = partnerOf(r);
  const targets = cerfaTargets(partner?.fiche);
  const options = [...(targets.length > 1 ? [{ email: targets.map((t) => t.email).join(", "), label: "Tous les contacts cochés" }] : []), ...cerfaRecipients(partner?.fiche)];

  function open(validate: boolean) {
    const def = cerfaDefaultRecipient(partner?.fiche);
    const phrase = cerfaPeriodPhrase({ periodStart: r.date_from, periodEnd: r.date_to ?? r.date_from });
    setError(null);
    setDialog({ validate, to: def?.email ?? "", custom: !def, message: defaultCerfaMessage(r.amount, r.issued_on, { phrase, spaceUrl: `${window.location.origin}/espace-partenaire` }) });
  }

  async function download() {
    try {
      saveFile(await receiptFile(supabase, r), receiptFileName(r.number, r.donor_name));
    } catch (e) {
      onDone({ ok: false, text: (e as Error).message });
    }
  }

  async function confirm(send: boolean) {
    if (!dialog) return;
    setBusy(true);
    setError(null);
    try {
      if (dialog.validate) await validateReceipt(supabase, r);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      return;
    }
    const validated = dialog.validate ? `Reçu n° ${r.number} validé. ` : "";
    if (!send) {
      setDialog(null);
      setBusy(false);
      return onDone({ ok: true, text: `${validated}Il est dans « Mes Cerfa » du partenaire ; aucun mail n'est parti.` });
    }
    const res = await fetch("/api/cerfa/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: r.request_id, to: dialog.to.trim(), message: dialog.message }) }).catch(() => null);
    const j = res ? ((await res.json().catch(() => ({}))) as { error?: string; to?: string }) : {};
    setDialog(null);
    setBusy(false);
    onDone(res?.ok
      ? { ok: true, text: `${validated}Envoyé par mail à ${j.to ?? dialog.to}.` }
      : { ok: false, text: `${validated}L'envoi par mail n'a pas abouti : ${j.error ?? "réseau indisponible"}. Tu peux réessayer avec « Envoyer ».` });
  }

  async function cancel() {
    const warning = state === "valide" || state === "envoye" ? "\nLe partenaire le verra marqué « Annulée »" + (state === "envoye" ? " : préviens-le, il l'a déjà reçu." : ".") : "";
    const reason = window.prompt(`Annuler le reçu n° ${r.number} (${r.donor_name}) ?\nSon numéro ne sera pas réutilisé.${warning}\n\nMotif :`);
    if (reason == null) return;
    const { error: failed } = await supabase.rpc("cancel_cerfa_receipt", { p_id: r.id, p_reason: reason });
    onDone(failed ? { ok: false, text: failed.message } : { ok: true, text: `Reçu n° ${r.number} annulé.` });
  }

  const main = "rounded-[40px] bg-[var(--navy-deep)] px-3 py-1 font-display text-[11.5px] font-bold text-[var(--panel-fg)]";
  const input = "w-full rounded-[11px] border-[1.5px] border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-[13px] font-medium text-[var(--navy)] outline-none focus:border-[var(--turquoise)]";

  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-[12.5px]">
      {state === "a_valider" && <button type="button" onClick={() => open(true)} className={main}>Valider…</button>}
      {(state === "valide" || state === "envoye") && <button type="button" onClick={() => open(false)} className={main}>{state === "envoye" ? "Renvoyer" : "Envoyer"}</button>}
      <button type="button" onClick={() => void download()} className="font-bold text-[#2a78d6]">Télécharger</button>
      {r.status === "emis" && <button type="button" onClick={() => void cancel()} className="font-semibold text-[var(--slate)]">Annuler</button>}

      {dialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(0,10,30,0.45)] p-4 text-left whitespace-normal" onClick={() => !busy && setDialog(null)}>
          <div role="dialog" aria-modal="true" className="max-h-[92vh] w-full max-w-[540px] overflow-auto rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-5 shadow-[var(--shadow)]" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-display text-[21px] font-black text-[var(--navy)]">{dialog.validate ? "Valider le reçu" : "Envoyer le Cerfa par mail"}</h3>
            <p className="mb-3 text-[12.5px] text-[var(--slate)]">N° {r.number} · {partner?.name ?? r.donor_name} · {fmtEuro(r.amount)}</p>
            {dialog.validate && <p className="mb-3 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--warn)]">Relis le PDF (« Télécharger ») avant de valider : il sera ensuite visible par le partenaire.</p>}
            <label className="mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Destinataire du mail</label>
            <select className={input} value={dialog.custom ? "__other" : dialog.to} onChange={(e) => setDialog({ ...dialog, custom: e.target.value === "__other", to: e.target.value === "__other" ? "" : e.target.value })}>
              {options.map((o) => <option key={o.email} value={o.email}>{o.label} · {o.email}</option>)}
              <option value="__other">Autre adresse…</option>
            </select>
            {dialog.custom && <input type="email" aria-label="Adresse e-mail" placeholder="adresse@exemple.fr" className={`${input} mt-2`} value={dialog.to} onChange={(e) => setDialog({ ...dialog, to: e.target.value })} />}
            {options.length === 0 && <p className="mt-1 text-[11.5px] font-semibold text-[var(--critical)]">Aucune adresse e-mail sur la fiche du partenaire.</p>}
            <label className="mt-3 mb-1 block text-[11.5px] font-semibold text-[var(--slate)]">Message</label>
            <textarea rows={7} className={input} value={dialog.message} onChange={(e) => setDialog({ ...dialog, message: e.target.value })} />
            <p className="mt-2 text-[12px] text-[var(--slate)]">📎 Le Cerfa est joint automatiquement.</p>
            {error && <div className="mt-2 rounded-lg bg-[var(--critical-bg)] px-3 py-2 text-[12.5px] font-semibold text-[var(--critical)]">{error}</div>}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setDialog(null)} className="rounded-[40px] border-[1.5px] border-[var(--border)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--slate)]">Fermer</button>
              {dialog.validate && <button type="button" disabled={busy} onClick={() => void confirm(false)} className="rounded-[40px] border-[1.5px] border-[var(--navy)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--navy)] disabled:opacity-50">Valider sans envoyer</button>}
              <button type="button" disabled={busy || !areEmails(dialog.to)} onClick={() => void confirm(true)} className="rounded-[40px] bg-[var(--navy-deep)] px-4 py-2 font-display text-[12.5px] font-bold text-[var(--panel-fg)] disabled:opacity-50">{busy ? "Un instant…" : dialog.validate ? "Valider et envoyer" : "Envoyer"}</button>
            </div>
          </div>
        </div>
      )}
    </span>
  );
}
