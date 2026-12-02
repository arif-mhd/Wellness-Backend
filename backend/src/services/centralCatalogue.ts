import { v4 as uuidv4 } from "uuid";
import {
  catalogMedicinesContainer,
  medicineRequestsContainer,
  pharmacyProductsContainer,
  pharmaciesContainer,
} from "../config/cosmos";
import { getPharmacyIdsForOrg } from "../utils/orgScope";
import { buildInClause } from "../utils/clinicScope";
import { LatLng, isLatLng } from "../utils/geo";
import { routeCart, medicineKey, CartLine, RoutingResult, StockOffer } from "../utils/pharmacyRouting";
import { genericsForBrand } from "../utils/medicineBrands";
import {
  CatalogMedicine,
  StockItemInput,
  SelectionError,
  buildLinkedProduct,
  planSelection,
  parsePrice,
} from "../utils/catalogCore";

// The central catalogue lists medicines by COMPOSITION only: the active
// ingredient(s), strength and form — never a brand. Brands differ from
// pharmacy to pharmacy, and so do prices, so a pharmacy that stocks a
// composition says which brand it sells and at what price. That pair lives on
// a linked pharmacyProducts row (id derived from the pharmacy + catalogue ids,
// so it is idempotent) which orders, the pharmacy portal and prescription
// review keep using unchanged.

export {
  CatalogMedicine,
  StockItemInput,
  SelectionError,
  linkedProductId,
  buildCatalogMedicine,
  validateCatalogMedicine,
  parsePrice,
  buildLinkedProduct,
  planSelection,
} from "../utils/catalogCore";

export async function listCatalog(includeRetired = false): Promise<CatalogMedicine[]> {
  const { resources } = await catalogMedicinesContainer.items
    .query(includeRetired ? "SELECT * FROM c" : "SELECT * FROM c WHERE c.status = 'active'")
    .fetchAll();
  return (resources as CatalogMedicine[]).sort((a, b) => a.name.localeCompare(b.name));
}

export async function findCatalogByKey(key: string): Promise<CatalogMedicine | null> {
  const { resources } = await catalogMedicinesContainer.items
    .query({ query: "SELECT * FROM c WHERE c.key = @k", parameters: [{ name: "@k", value: key }] })
    .fetchAll();
  return (resources[0] as CatalogMedicine) ?? null;
}

// After an admin edits a composition, every pharmacy row linked to it is
// refreshed (never the pharmacy's own brand or price). Retiring one takes it
// out of stock everywhere rather than deleting pharmacy rows.
export async function syncCatalogToProducts(cat: CatalogMedicine): Promise<number> {
  const { resources } = await pharmacyProductsContainer.items
    .query({ query: "SELECT * FROM c WHERE c.catalogId = @id", parameters: [{ name: "@id", value: cat.id }] })
    .fetchAll();
  for (const p of resources as any[]) {
    await pharmacyProductsContainer.items.upsert({
      ...p,
      strength: cat.strength,
      category: cat.category,
      genericName: cat.name,
      requiresPrescription: cat.requiresPrescription,
      productSummary: cat.productSummary,
      recommendedFor: cat.recommendedFor,
      benefits: cat.benefits,
      sideEffects: cat.sideEffects,
      howToUse: cat.howToUse,
      name: p.brandName ?? cat.name,
      ...(cat.status === "retired" ? { inStock: false } : {}),
      updatedAt: new Date().toISOString(),
    });
  }
  return resources.length;
}

export async function getPharmacySelection(pharmacyId: string): Promise<Map<string, any>> {
  const { resources } = await pharmacyProductsContainer.items
    .query(
      { query: "SELECT * FROM c WHERE c.pharmacyId = @p AND IS_DEFINED(c.catalogId)", parameters: [{ name: "@p", value: pharmacyId }] },
      { partitionKey: pharmacyId }
    )
    .fetchAll();
  return new Map((resources as any[]).map((p) => [p.catalogId, p]));
}

// Make the pharmacy's linked stock exactly match `items`: new ticks get a
// product row (brand + price required), unticked ones lose it. Rows with no
// catalogId (legacy, un-migrated) are never touched. An existing row keeps its
// own inStock toggle, and its brand/price unless new ones are supplied.
// Throws SelectionError — before writing anything — if a price is missing or invalid.
export async function setPharmacySelection(
  pharmacyId: string,
  items: StockItemInput[]
): Promise<{ added: number; removed: number; unknown: string[] }> {
  const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
  const live = pharmacy?.status === "approved";

  const catalog = await listCatalog();
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const existing = await getPharmacySelection(pharmacyId);

  const plan = planSelection(items, byId, existing);
  if (plan.invalidPrice.length) throw new SelectionError("Prices must be valid non-negative numbers.", "INVALID_PRICE", plan.invalidPrice);
  if (plan.missingPrice.length) throw new SelectionError("Enter your price for every medicine you tick.", "PRICE_REQUIRED", plan.missingPrice);

  const now = new Date().toISOString();
  let added = 0;
  for (const item of plan.wanted) {
    const prev = existing.get(item.catalogId);
    if (!prev) added++;
    const doc = buildLinkedProduct({ pharmacyId, cat: byId.get(item.catalogId)!, prev, item, live, now });
    await pharmacyProductsContainer.items.upsert(doc);
  }

  const keep = new Set(plan.wanted.map((i) => i.catalogId));
  let removed = 0;
  for (const [catalogId, p] of existing) {
    if (!keep.has(catalogId)) {
      await pharmacyProductsContainer.item(p.id, pharmacyId).delete();
      removed++;
    }
  }
  return { added, removed, unknown: plan.unknown };
}

// ─── Requests for medicines that aren't in the catalogue yet ────────────────

export interface MedicineRequestInput {
  /** The medicine as the pharmacy knows it (usually the brand). */
  name: string;
  strength?: string | null;
  form?: string | null;
  category?: string | null;
  requiresPrescription?: boolean;
  note?: string | null;
  /** The pharmacy's own price — required: it is used when the request is approved. */
  price?: number | string | null;
}

export async function createMedicineRequest(pharmacyId: string, input: MedicineRequestInput) {
  const name = (input.name ?? "").trim();
  if (!name) throw new Error("name is required.");
  const price = parsePrice(input.price);
  if (price === null || Number.isNaN(price)) throw new Error("price is required (your price for this medicine).");
  const key = medicineKey(name, input.strength);

  // Already in the catalogue — by composition name, or because the name is a
  // known brand of a composition we list? Then it's a match, not a request.
  const direct = await findCatalogByKey(key);
  if (direct) return { kind: "already_in_catalogue" as const, catalogId: direct.id };
  for (const generic of genericsForBrand(name)) {
    const viaBrand = await findCatalogByKey(medicineKey(generic, input.strength));
    if (viaBrand) return { kind: "already_in_catalogue" as const, catalogId: viaBrand.id };
  }

  // One open request per pharmacy per medicine.
  const { resources: open } = await medicineRequestsContainer.items
    .query(
      {
        query: "SELECT * FROM c WHERE c.pharmacyId = @p AND c.key = @k AND c.status = 'pending'",
        parameters: [{ name: "@p", value: pharmacyId }, { name: "@k", value: key }],
      },
      { partitionKey: pharmacyId }
    )
    .fetchAll();
  if (open.length) return { kind: "already_requested" as const, request: open[0] };

  const request = {
    id: uuidv4(),
    pharmacyId,
    name,
    strength: input.strength?.trim() || null,
    form: input.form?.trim() || null,
    category: input.category?.trim() || null,
    requiresPrescription: input.requiresPrescription === true,
    note: input.note?.trim() || null,
    price,
    key,
    status: "pending" as "pending" | "approved" | "merged" | "rejected",
    resolvedCatalogId: null as string | null,
    adminNote: null as string | null,
    createdAt: new Date().toISOString(),
    resolvedAt: null as string | null,
  };
  await medicineRequestsContainer.items.upsert(request);
  return { kind: "created" as const, request };
}

// ─── Patient-side: availability and nearest-pharmacy routing ────────────────

export async function getStockOffers(orgId: string, catalogIds: string[]) {
  const stock = new Map<string, StockOffer[]>();
  const pharmacyLocations = new Map<string, LatLng>();
  if (!catalogIds.length) return { stock, pharmacyLocations };

  const orgPharmacyIds = await getPharmacyIdsForOrg(orgId);
  if (!orgPharmacyIds.length) return { stock, pharmacyLocations };

  const { clause: pClause, parameters: pParams } = buildInClause("c.pharmacyId", orgPharmacyIds);
  const { resources } = await pharmacyProductsContainer.items
    .query({
      query:
        `SELECT c.id, c.pharmacyId, c.catalogId, c.price, c.name FROM c WHERE c.status = 'approved' AND c.inStock != false ` +
        `AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${pClause} AND ARRAY_CONTAINS(@catIds, c.catalogId)`,
      parameters: [...pParams, { name: "@catIds", value: catalogIds }],
    } as any)
    .fetchAll();
  for (const r of resources as any[]) {
    if (!stock.has(r.catalogId)) stock.set(r.catalogId, []);
    stock.get(r.catalogId)!.push({ pharmacyId: r.pharmacyId, productId: r.id, price: r.price, name: r.name });
  }

  const holders = [...new Set((resources as any[]).map((r) => r.pharmacyId))];
  if (holders.length) {
    const { resources: pharmacies } = await pharmaciesContainer.items
      .query({ query: "SELECT c.id, c.coordinates FROM c WHERE ARRAY_CONTAINS(@ids, c.id)", parameters: [{ name: "@ids", value: holders }] })
      .fetchAll();
    for (const p of pharmacies as any[]) if (isLatLng(p.coordinates)) pharmacyLocations.set(p.id, p.coordinates);
  }
  return { stock, pharmacyLocations };
}

export async function routeForPatient(orgId: string, lines: CartLine[], patient: LatLng): Promise<RoutingResult> {
  const { stock, pharmacyLocations } = await getStockOffers(orgId, lines.map((l) => l.catalogId));
  return routeCart({ lines, stock, pharmacyLocations, patient });
}

export async function getPharmacyCatalogIds(pharmacyId: string): Promise<string[]> {
  return [...(await getPharmacySelection(pharmacyId)).keys()];
}

// Stock one composition for a pharmacy with the brand and price it asked for
// (used when an admin approves or merges a pharmacy's request).
export async function addPharmacyCatalogItem(pharmacyId: string, item: StockItemInput) {
  const current = await getPharmacySelection(pharmacyId);
  const keepers: StockItemInput[] = [...current.values()].map((p) => ({ catalogId: p.catalogId }));
  return setPharmacySelection(pharmacyId, [...keepers.filter((k) => k.catalogId !== item.catalogId), item]);
}
