// Recherche d'une entreprise (nom, SIREN ou SIRET) dans l'annuaire public recherche-entreprises.api.gouv.fr.
import { legalFormLabel } from "@/lib/siren";

export type Company = { siren: string; name: string; legalForm: string; addrNumber: string; addrStreet: string; postalCode: string; city: string };

type Place = { siret?: string; adresse?: string; numero_voie?: string | null; indice_repetition?: string | null; type_voie?: string | null; libelle_voie?: string | null; code_postal?: string | null; libelle_commune?: string | null };
type Result = { siren: string; nom_complet?: string; nom_raison_sociale?: string; nature_juridique?: string; siege?: Place; matching_etablissements?: Place[] };

/** Découpe « 17 BOULEVARD HAUSSMANN 75009 PARIS » comme le demande le formulaire. */
export function parseAddress(p: Place): Pick<Company, "addrNumber" | "addrStreet" | "postalCode" | "city"> {
  if (p.libelle_voie) {
    return {
      addrNumber: [p.numero_voie, p.indice_repetition].filter(Boolean).join(" "),
      addrStreet: [p.type_voie, p.libelle_voie].filter(Boolean).join(" "),
      postalCode: p.code_postal ?? "",
      city: p.libelle_commune ?? "",
    };
  }
  const m = /^(?:(\d+(?:\s?(?:BIS|TER|QUATER))?(?:-\d+)?)\s+)?(.*?)\s*(\d{5})\s+(.+)$/i.exec(p.adresse?.trim() ?? "");
  return { addrNumber: m?.[1] ?? "", addrStreet: m?.[2] ?? p.adresse ?? "", postalCode: m?.[3] ?? p.code_postal ?? "", city: m?.[4] ?? p.libelle_commune ?? "" };
}

export async function searchCompanies(query: string): Promise<Company[]> {
  const compact = query.replace(/\s/g, "");
  const q = /^\d+$/.test(compact) ? compact : query.trim();
  const res = await fetch(`https://recherche-entreprises.api.gouv.fr/search?q=${encodeURIComponent(q)}&per_page=6`);
  if (!res.ok) throw new Error("L'annuaire des entreprises ne répond pas : remplis les champs à la main.");
  const json = (await res.json()) as { results?: Result[] };
  return (json.results ?? []).map((r) => {
    // un SIRET désigne un établissement précis : on prend son adresse plutôt que celle du siège
    const place = (q.length === 14 ? [...(r.matching_etablissements ?? []), r.siege].find((e) => e?.siret === q) : r.siege) ?? r.siege ?? {};
    return { siren: r.siren, name: r.nom_raison_sociale ?? r.nom_complet ?? "", legalForm: legalFormLabel(r.nature_juridique), ...parseAddress(place) };
  });
}
