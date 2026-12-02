import { v4 as uuidv4 } from "uuid";
import { medicineKey } from "./pharmacyRouting";
import { genericsForBrand } from "./medicineBrands";

// Pure catalogue rules (no database): what a composition looks like, what a
// pharmacy must supply to stock one, and how a selection is validated. Kept
// separate from services/centralCatalogue.ts so it can be unit-tested.
//
// The catalogue lists medicines by COMPOSITION only — active ingredient(s),
// strength and form, never a brand. Brands differ from pharmacy to pharmacy,
// and so do prices, so a pharmacy that stocks a composition says which brand it
// sells and at what price.

export interface CatalogMedicine {
  id: string;
  /** The composition / generic name, e.g. "Paracetamol" or "Amoxicillin + Clavulanate". */
  name: string;
  strength: string | null;
  form: string | null;
  category: string;
  description: string | null;
  requiresPrescription: boolean;
  productSummary: string | null;
  recommendedFor: string | null;
  benefits: string | null;
  sideEffects: string | null;
  howToUse: string | null;
  status: "active" | "retired";
  key: string;
  createdAt: string;
  updatedAt: string;
}

export const linkedProductId = (pharmacyId: string, catalogId: string) => `${pharmacyId}_cat_${catalogId}`;

export function buildCatalogMedicine(input: any, existing?: CatalogMedicine): CatalogMedicine {
  const str = (v: any) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const now = new Date().toISOString();
  const name = str(input.name) ?? existing?.name ?? "";
  const strength = input.strength !== undefined ? str(input.strength) : existing?.strength ?? null;
  const rx = input.requiresPrescription !== undefined
    ? input.requiresPrescription === true || input.requiresPrescription === "true"
    : existing?.requiresPrescription ?? false;
  const pick = (k: keyof CatalogMedicine) => (input[k] !== undefined ? str(input[k]) : (existing?.[k] as any) ?? null);
  return {
    id: existing?.id ?? uuidv4(),
    name,
    strength,
    form: pick("form"),
    category: str(input.category) ?? existing?.category ?? (rx ? "Prescription" : "General"),
    description: pick("description"),
    requiresPrescription: rx,
    productSummary: pick("productSummary"),
    recommendedFor: pick("recommendedFor"),
    benefits: pick("benefits"),
    sideEffects: pick("sideEffects"),
    howToUse: pick("howToUse"),
    status: input.status === "retired" ? "retired" : existing?.status ?? "active",
    key: medicineKey(name, strength),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export function validateCatalogMedicine(m: CatalogMedicine): string | null {
  if (!m.name) return "name (the composition) is required.";
  return null;
}

// ─── What a pharmacy supplies for each composition it stocks ────────────────

export interface StockItemInput {
  catalogId: string;
  /** The brand this pharmacy sells it under. Empty = sold under the composition name. */
  brandName?: string | null;
  manufacturer?: string | null;
  /** This pharmacy's own price. */
  price?: number | string | null;
  /** Units in one pack of this brand, e.g. "10 Tablets" or just 10. A prescription is
   *  converted into whole packs from this, so it matters for tablets and capsules. */
  numberOfTablets?: string | number | null;
}

export class SelectionError extends Error {
  constructor(message: string, public code: "PRICE_REQUIRED" | "INVALID_PRICE" | "INVALID_ITEM", public catalogIds: string[] = []) {
    super(message);
  }
}

export function parsePrice(v: unknown): number | null {
  // null / "" are "no price", never 0 (Number(null) and Number("") are both 0).
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

const clean = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** "10", 10 and "10 Tablets" are all fine; the leading number is what counts. Returns
 *  the text to store, or null for blank. NaN-like input (no number at all) is rejected by
 *  the caller via packSizeOf(). */
export function cleanPackSize(v: unknown): string | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? String(v) : null;
  return clean(v);
}

/** Units per pack from the stored text ("15 Tablets" -> 15), or null if there isn't one. */
export function packSizeOf(v: unknown): number | null {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** How many whole packs cover `totalUnits` prescribed units. One pack when the
 *  pack size or the total is unknown (syrups, creams, no pack size entered). */
export function packsNeeded(totalUnits: number | undefined | null, packSize: unknown): number {
  const size = packSizeOf(packSize);
  if (!totalUnits || totalUnits <= 0 || !size) return 1;
  return Math.max(1, Math.ceil(totalUnits / size));
}

/** The product row for one ticked composition. Pure — easy to test. */
export function buildLinkedProduct(args: {
  pharmacyId: string;
  cat: CatalogMedicine;
  prev?: any;
  item: StockItemInput;
  live: boolean;
  now: string;
}) {
  const { pharmacyId, cat, prev, item, live, now } = args;
  const price = parsePrice(item.price);
  const brandName = item.brandName !== undefined ? clean(item.brandName) : prev?.brandName ?? null;
  return {
    id: linkedProductId(pharmacyId, cat.id),
    pharmacyId,
    batchNumber: null,
    expiryDate: null,
    imageUrl: null,
    inStock: prev ? prev.inStock !== false : true,
    flagged: false,
    flaggedAt: null,
    flaggedBy: null,
    flagReason: null,
    rejectedAt: null,
    rejectedReason: null,
    createdAt: prev?.createdAt ?? now,
    ...prev,
    // Composition details come from the catalogue…
    catalogId: cat.id,
    strength: cat.strength,
    category: cat.category,
    description: cat.description,
    genericName: cat.name,
    requiresPrescription: cat.requiresPrescription,
    productSummary: cat.productSummary,
    recommendedFor: cat.recommendedFor,
    benefits: cat.benefits,
    sideEffects: cat.sideEffects,
    howToUse: cat.howToUse,
    // …the brand and price are this pharmacy's own.
    brandName,
    name: brandName ?? cat.name,
    manufacturer: item.manufacturer !== undefined ? clean(item.manufacturer) : prev?.manufacturer ?? null,
    numberOfTablets: item.numberOfTablets !== undefined ? cleanPackSize(item.numberOfTablets) : prev?.numberOfTablets ?? null,
    price: price !== null ? price : prev?.price,
    status: live ? "approved" : "pending_approval",
    approvedAt: live ? prev?.approvedAt ?? now : null,
    approvedBy: null,
    updatedAt: now,
  };
}

/** Checks a selection before anything is written. Pure. */
export function planSelection(
  items: StockItemInput[],
  catalogById: Map<string, CatalogMedicine>,
  existingByCatalog: Map<string, any>
) {
  const byId = new Map<string, StockItemInput>();
  for (const it of items) if (it && typeof it.catalogId === "string") byId.set(it.catalogId, it);
  const unknown = [...byId.keys()].filter((id) => !catalogById.has(id));
  const missingPrice: string[] = [];
  const invalidPrice: string[] = [];
  const invalidPack: string[] = [];
  for (const [id, it] of byId) {
    if (it.numberOfTablets !== undefined && it.numberOfTablets !== null && it.numberOfTablets !== "" && packSizeOf(it.numberOfTablets) === null) invalidPack.push(id);
    if (!catalogById.has(id)) continue;
    const price = parsePrice(it.price);
    if (Number.isNaN(price)) invalidPrice.push(id);
    else if (price === null && !(existingByCatalog.get(id)?.price >= 0)) missingPrice.push(id);
  }
  return { wanted: [...byId.values()].filter((i) => catalogById.has(i.catalogId)), unknown, missingPrice, invalidPrice, invalidPack };
}

const STRENGTH_IN_NAME = /\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|%)/i;

/** Catalogue keys a pharmacy product might correspond to, most specific first:
 *  its generic name, the composition a known brand maps to (exactly one), then
 *  its own name. Strength must agree, so the wrong dose is never matched. Pure. */
export function catalogKeyCandidates(product: { name?: string | null; genericName?: string | null; brandName?: string | null; strength?: string | null }): string[] {
  const strength = product.strength ?? (String(product.name ?? "").match(STRENGTH_IN_NAME)?.[0] ?? null);
  const strip = (t: string) => t.replace(new RegExp(STRENGTH_IN_NAME.source, "gi"), " ").replace(/\s+/g, " ").trim();
  const names: string[] = [];
  const generic = typeof product.genericName === "string" ? strip(product.genericName) : "";
  if (generic) names.push(generic);
  const own = strip(String(product.brandName ?? product.name ?? ""));
  const viaBrand = own ? genericsForBrand(own) : [];
  if (viaBrand.length === 1) names.push(viaBrand[0]);
  if (own) names.push(own);
  const keys: string[] = [];
  for (const n of names) {
    const k = medicineKey(n, strength);
    if (k && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

/** Catalogue compositions that match any of the search terms (already expanded
 *  to include generics of known brands). A term matches a composition when it is
 *  the whole name or its leading word(s): "paracetamol" finds "Paracetamol 500mg"
 *  and "Paracetamol 650mg" but not "Acetaminophen". Shorter names first. Pure. */
export function matchCatalogByTerms(catalog: CatalogMedicine[], terms: string[], limit = 2): CatalogMedicine[] {
  const wanted = terms.map((t) => medicineKey(t)).filter((t) => t.length >= 3);
  if (!wanted.length) return [];
  const hits = catalog.filter((m) => {
    const name = medicineKey(m.name);
    return wanted.some((t) => name === t || name.startsWith(t + " ") || m.key === t || m.key.startsWith(t + " "));
  });
  return hits.sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key)).slice(0, limit);
}
