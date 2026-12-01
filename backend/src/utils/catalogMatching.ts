import { medicineKey } from "./pharmacyRouting";

export interface UploadRow {
  name: string;
  strength?: string | null;
  form?: string | null;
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

// Matches rows from a pharmacy's stock file against the central catalogue.
// Exact (normalised name + strength) wins. Otherwise a fuzzy match is only
// accepted when the strengths agree (or neither names one) and the names share
// nearly all their words — "Panadol Extra 500mg" must never be tied to a
// different strength just because the names are close.
export function matchRowsToCatalog(rows: UploadRow[], catalog: CatalogRef[]): MatchResult[] {
  const byKey = new Map(catalog.map((c) => [c.key, c]));
  const prepared = catalog.map((c) => ({ c, tokens: tokens(c.key), strength: strengthOf(c.key) }));

  return rows.map((row) => {
    const key = medicineKey(row.name ?? "", row.strength);
    if (!key) return { row, match: "none" as const };
    const exact = byKey.get(key);
    if (exact) return { row, match: "exact" as const, catalogId: exact.id };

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
