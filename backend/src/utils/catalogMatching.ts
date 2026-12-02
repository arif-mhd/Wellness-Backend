import { medicineKey } from "./pharmacyRouting";

export interface UploadRow {
  name: string;
  strength?: string | null;
  form?: string | null;
  /** The pharmacy's own price for it, when the file has one. */
  price?: number | null;
  /** Units in one pack ("10 Tablets"), when the file says. */
  packSize?: string | null;
}

export interface CatalogRef {
  id: string;
  name: string;
  strength: string | null;
  key: string;
}

export type MatchResult =
  | { row: UploadRow; match: "exact" | "fuzzy"; catalogId: string }
  | { row: UploadRow; match: "none" };

const tokens = (s: string) => new Set(s.split(" ").filter((t) => t.length > 1));

function strengthOf(key: string): string | null {
  const m = key.match(/\d+(\.\d+)?(mg|mcg|g|ml|iu|%)/);
  return m ? m[0] : null;
}

const STRENGTH_RE = /\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|%)/i;

// Matches rows from a pharmacy's stock file against the central catalogue,
// which lists compositions, while files usually list brands. Order of attempts:
//  1. exact composition + strength;
//  2. a known brand of one composition ("Panadol 500mg" -> Paracetamol 500mg),
//     when `genericsOf` is supplied — the same strength is required;
//  3. fuzzy. Exact (normalised name + strength) wins. Otherwise a fuzzy match is only
// accepted when the strengths agree (or neither names one) and the names share
// nearly all their words — "Panadol Extra 500mg" must never be tied to a
// different strength just because the names are close.
export function matchRowsToCatalog(
  rows: UploadRow[],
  catalog: CatalogRef[],
  genericsOf?: (name: string) => string[]
): MatchResult[] {
  const byKey = new Map(catalog.map((c) => [c.key, c]));
  const prepared = catalog.map((c) => ({ c, tokens: tokens(c.key), strength: strengthOf(c.key) }));

  return rows.map((row) => {
    const key = medicineKey(row.name ?? "", row.strength);
    if (!key) return { row, match: "none" as const };
    const exact = byKey.get(key);
    if (exact) return { row, match: "exact" as const, catalogId: exact.id };

    // A brand the pharmacy sells under: map it to its composition. Only when
    // it names exactly one composition (a combination brand is ambiguous) and
    // the strength agrees, so the wrong dose is never ticked.
    if (genericsOf) {
      const brandPart = (row.name ?? "").replace(STRENGTH_RE, " ").replace(/\s+/g, " ").trim();
      const generics = brandPart ? genericsOf(brandPart) : [];
      const strengthKey = strengthOf(key);
      if (generics.length === 1) {
        const viaBrand = byKey.get(medicineKey(generics[0], strengthKey ?? undefined));
        if (viaBrand && strengthKey) return { row, match: "exact" as const, catalogId: viaBrand.id };
        if (!strengthKey) {
          // No strength in the file: only safe when the catalogue has a single strength of it.
          const sameDrug = catalog.filter((c) => medicineKey(c.name) === medicineKey(generics[0]));
          if (sameDrug.length === 1) return { row, match: "fuzzy" as const, catalogId: sameDrug[0].id };
        }
      }
    }

    const rowTokens = tokens(key);
    const rowStrength = strengthOf(key);
    let best: { id: string; score: number } | null = null;
    for (const p of prepared) {
      if (p.strength !== rowStrength) continue;
      const inter = [...rowTokens].filter((t) => p.tokens.has(t)).length;
      const union = new Set([...rowTokens, ...p.tokens]).size;
      const score = union ? inter / union : 0;
      if (score >= 0.8 && (!best || score > best.score)) best = { id: p.c.id, score };
    }
    return best ? { row, match: "fuzzy" as const, catalogId: best.id } : { row, match: "none" as const };
  });
}
