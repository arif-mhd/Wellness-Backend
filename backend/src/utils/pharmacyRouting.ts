import { haversineKm, LatLng } from "./geo";

// Pure nearest-pharmacy selection — no database access, so the routing rules
// can be unit-tested with plain objects. The DB-facing wrapper lives in
// centralCatalogue.ts.

export interface CartLine {
  catalogId: string;
  quantity: number;
}

export interface StockOffer {
  pharmacyId: string;
  productId: string;
  /** The pharmacy's own price and brand for this composition. */
  price?: number;
  name?: string;
  /** Units per pack at this pharmacy ("10 Tablets"). */
  packSize?: string | null;
}

export interface RoutedLine {
  catalogId: string;
  productId: string;
  quantity: number;
  /** Price per unit at the chosen pharmacy (pharmacies price their own brands). */
  unitPrice: number | null;
  /** What the chosen pharmacy sells it as (its brand), if known. */
  name: string | null;
  /** Units per pack at the chosen pharmacy, if it recorded one. */
  packSize: string | null;
}

export interface RoutedPackage {
  pharmacyId: string;
  distanceKm: number | null;
  lines: RoutedLine[];
}

export interface RoutingResult {
  packages: RoutedPackage[];
  outOfStock: string[];
}

// How far out a patient's order may be fulfilled from. The search widens in
// steps (nearby first, then "a little farther"); anything beyond the last ring
// counts as out of stock.
export const DEFAULT_RADII_KM = [5, 15, 30, 60];

export interface RoutingInput {
  lines: CartLine[];
  /** catalogId -> pharmacies that currently stock it (approved + in stock). */
  stock: Map<string, StockOffer[]>;
  /** pharmacyId -> coordinates. A pharmacy with none can never be "near". */
  pharmacyLocations: Map<string, LatLng>;
  patient: LatLng;
  radiiKm?: number[];
}

function distanceTo(patient: LatLng, pharmacyLocations: Map<string, LatLng>, pharmacyId: string): number | null {
  const loc = pharmacyLocations.get(pharmacyId);
  return loc ? haversineKm(patient, loc) : null;
}

export function routeCart(input: RoutingInput): RoutingResult {
  const radii = input.radiiKm ?? DEFAULT_RADII_KM;
  const maxKm = radii[radii.length - 1];

  // Candidate offers per line, nearest first, limited to the widest ring.
  // Pharmacies without coordinates are skipped: we can't say they're close.
  const candidates = new Map<string, (StockOffer & { km: number })[]>();
  for (const line of input.lines) {
    const offers = (input.stock.get(line.catalogId) ?? [])
      .map((o) => ({ ...o, km: distanceTo(input.patient, input.pharmacyLocations, o.pharmacyId) }))
      .filter((o): o is StockOffer & { km: number } => o.km !== null && o.km <= maxKm)
      .sort((a, b) => a.km - b.km || a.pharmacyId.localeCompare(b.pharmacyId));
    candidates.set(line.catalogId, offers);
  }

  const outOfStock = input.lines.filter((l) => !candidates.get(l.catalogId)!.length).map((l) => l.catalogId);
  const orderable = input.lines.filter((l) => candidates.get(l.catalogId)!.length);
  if (!orderable.length) return { packages: [], outOfStock };

  // Each line's own nearest pharmacy.
  const nearest = orderable.map((l) => ({ line: l, offer: candidates.get(l.catalogId)![0] }));
  const worstNearestKm = Math.max(...nearest.map((n) => n.offer.km));

  // One package is better than several: use the closest pharmacy that holds
  // every orderable line, as long as it is no farther than the farthest
  // pharmacy a split order would need anyway.
  let coverAll: { pharmacyId: string; km: number } | null = null;
  const firstLineOffers = candidates.get(orderable[0].catalogId)!;
  for (const offer of firstLineOffers) {
    const holdsAll = orderable.every((l) => candidates.get(l.catalogId)!.some((o) => o.pharmacyId === offer.pharmacyId));
    if (holdsAll && (!coverAll || offer.km < coverAll.km)) coverAll = { pharmacyId: offer.pharmacyId, km: offer.km };
  }

  const packages = new Map<string, RoutedPackage>();
  const add = (km: number, line: CartLine, offer: StockOffer) => {
    if (!packages.has(offer.pharmacyId)) packages.set(offer.pharmacyId, { pharmacyId: offer.pharmacyId, distanceKm: round1(km), lines: [] });
    packages.get(offer.pharmacyId)!.lines.push({
      catalogId: line.catalogId,
      productId: offer.productId,
      quantity: line.quantity,
      unitPrice: offer.price ?? null,
      name: offer.name ?? null,
      packSize: offer.packSize ?? null,
    });
  };

  if (coverAll && coverAll.km <= worstNearestKm) {
    for (const l of orderable) {
      const offer = candidates.get(l.catalogId)!.find((o) => o.pharmacyId === coverAll!.pharmacyId)!;
      add(offer.km, l, offer);
    }
  } else {
    for (const { line, offer } of nearest) add(offer.km, line, offer);
  }

  return {
    packages: [...packages.values()].sort((a, b) => (a.distanceKm ?? 0) - (b.distanceKm ?? 0)),
    outOfStock,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// Matching key for linking a pharmacy's own medicine rows to a catalogue item.
// Deliberately forgiving about case, spacing and punctuation, but strict about
// strength — "Paracetamol 500mg" and "Paracetamol 650mg" are different items.
// `form` is optional (callers that can't reliably supply it, e.g. fuzzy legacy-
// product matching, just omit it) but when given it's part of the identity too
// — a tablet and a sustained-release tablet of the same composition+strength
// are different catalogue items, not duplicates.
export function medicineKey(name: string, strength?: string | null, form?: string | null): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/(\d)\s+(mg|mcg|g|ml|iu|%)/g, "$1$2")
      .replace(/[^a-z0-9%.]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  const n = clean(name);
  const s = strength ? clean(strength) : "";
  // Don't double up when the strength (or form) is already part of the name.
  let key = s && !n.includes(s) ? `${n} ${s}` : n;
  const f = form ? clean(form) : "";
  if (f && !key.includes(f)) key = `${key} ${f}`;
  return key;
}
