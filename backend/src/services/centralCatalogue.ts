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

// The central catalogue is the single source of truth for what can be sold and
// at what price. A pharmacy never sets its own price or details: ticking a
// catalogue item creates a linked pharmacyProducts row (id derived from the
// pharmacy + catalogue ids, so it is idempotent) that carries a copy of the
// catalogue fields. Everything downstream — orders, the pharmacy portal,
// prescription review — keeps working on pharmacyProducts unchanged.

export interface CatalogMedicine {
  id: string;
  name: string;
  strength: string | null;
  form: string | null;
  category: string;
  genericName: string | null;
  brandNames: string[];
  manufacturer: string | null;
  description: string | null;
  numberOfTablets: string | null;
  price: number;
  requiresPrescription: boolean;
  imageUrl: string | null;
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
    genericName: pick("genericName"),
    brandNames: Array.isArray(input.brandNames) ? input.brandNames.map(String).filter(Boolean) : existing?.brandNames ?? [],
    manufacturer: pick("manufacturer"),
    description: pick("description"),
    numberOfTablets: pick("numberOfTablets"),
    // null / "" are "no price", never 0 (Number(null) and Number("") are both 0).
    price: input.price !== undefined && input.price !== null && input.price !== "" ? Number(input.price) : existing?.price ?? NaN,
    requiresPrescription: rx,
    imageUrl: pick("imageUrl"),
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
  if (!m.name) return "name is required.";
  if (!Number.isFinite(m.price) || m.price < 0) return "price must be a valid non-negative number.";
  return null;
}

// Fields a linked pharmacy product mirrors from its catalogue item.
function productFieldsFrom(cat: CatalogMedicine) {
  return {
    catalogId: cat.id,
    name: cat.name,
    strength: cat.strength,
    category: cat.category,
    description: cat.description,
    genericName: cat.genericName,
    brandNames: cat.brandNames,
    manufacturer: cat.manufacturer,
    numberOfTablets: cat.numberOfTablets,
    price: cat.price,
    requiresPrescription: cat.requiresPrescription,
    imageUrl: cat.imageUrl,
    productSummary: cat.productSummary,
    recommendedFor: cat.recommendedFor,
    benefits: cat.benefits,
    sideEffects: cat.sideEffects,
    howToUse: cat.howToUse,
  };
}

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

// After an admin edits a catalogue item (price above all), every pharmacy row
// linked to it is refreshed so patients never see a stale price. Retiring an
// item takes it out of stock everywhere rather than deleting pharmacy rows.
export async function syncCatalogToProducts(cat: CatalogMedicine): Promise<number> {
  const { resources } = await pharmacyProductsContainer.items
    .query({ query: "SELECT * FROM c WHERE c.catalogId = @id", parameters: [{ name: "@id", value: cat.id }] })
    .fetchAll();
  for (const p of resources as any[]) {
    await pharmacyProductsContainer.items.upsert({
      ...p,
      ...productFieldsFrom(cat),
      ...(cat.status === "retired" ? { inStock: false } : {}),
      updatedAt: new Date().toISOString(),
    });
  }
  return resources.length;
}

// Make the pharmacy's linked stock exactly match `catalogIds`: new ticks get a
// product row, unticked ones lose it. Rows with no catalogId (legacy,
// un-migrated) are never touched. An existing row keeps its own inStock toggle.
export async function setPharmacySelection(
  pharmacyId: string,
  catalogIds: string[]
): Promise<{ added: number; removed: number; unknown: string[] }> {
  const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
  const live = pharmacy?.status === "approved";
  const wanted = [...new Set(catalogIds)];

  const catalog = await listCatalog();
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const unknown = wanted.filter((id) => !byId.has(id));

  const { resources: existing } = await pharmacyProductsContainer.items
    .query(
      { query: "SELECT * FROM c WHERE c.pharmacyId = @p AND IS_DEFINED(c.catalogId)", parameters: [{ name: "@p", value: pharmacyId }] },
      { partitionKey: pharmacyId }
    )
    .fetchAll();
  const existingByCatalog = new Map((existing as any[]).map((p) => [p.catalogId, p]));

  const now = new Date().toISOString();
  let added = 0;
  for (const id of wanted) {
    const cat = byId.get(id);
    if (!cat) continue;
    const prev = existingByCatalog.get(id);
    if (!prev) added++;
    await pharmacyProductsContainer.items.upsert({
      id: linkedProductId(pharmacyId, id),
      pharmacyId,
      batchNumber: null,
      expiryDate: null,
      inStock: prev ? prev.inStock !== false : true,
      flagged: false,
      flaggedAt: null,
      flaggedBy: null,
      flagReason: null,
      rejectedAt: null,
      rejectedReason: null,
      createdAt: prev?.createdAt ?? now,
      ...prev,
      ...productFieldsFrom(cat),
      status: live ? "approved" : "pending_approval",
      approvedAt: live ? prev?.approvedAt ?? now : null,
      approvedBy: null,
      updatedAt: now,
    });
  }

  let removed = 0;
  for (const p of existing as any[]) {
    if (!wanted.includes(p.catalogId)) {
      await pharmacyProductsContainer.item(p.id, pharmacyId).delete();
      removed++;
    }
  }
  return { added, removed, unknown };
}

// ─── Requests for medicines that aren't in the catalogue yet ────────────────

export interface MedicineRequestInput {
  name: string;
  strength?: string | null;
  form?: string | null;
  category?: string | null;
  requiresPrescription?: boolean;
  note?: string | null;
}

export async function createMedicineRequest(pharmacyId: string, input: MedicineRequestInput) {
  const name = (input.name ?? "").trim();
  if (!name) throw new Error("name is required.");
  const key = medicineKey(name, input.strength);

  // Already in the catalogue? Then it's a match, not a request.
  const inCatalog = await findCatalogByKey(key);
  if (inCatalog) return { kind: "already_in_catalogue" as const, catalogId: inCatalog.id };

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
        `SELECT c.id, c.pharmacyId, c.catalogId FROM c WHERE c.status = 'approved' AND c.inStock != false ` +
        `AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${pClause} AND ARRAY_CONTAINS(@catIds, c.catalogId)`,
      parameters: [...pParams, { name: "@catIds", value: catalogIds }],
    } as any)
    .fetchAll();
  for (const r of resources as any[]) {
    if (!stock.has(r.catalogId)) stock.set(r.catalogId, []);
    stock.get(r.catalogId)!.push({ pharmacyId: r.pharmacyId, productId: r.id });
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
  const { resources } = await pharmacyProductsContainer.items
    .query(
      { query: "SELECT c.catalogId FROM c WHERE c.pharmacyId = @p AND IS_DEFINED(c.catalogId)", parameters: [{ name: "@p", value: pharmacyId }] },
      { partitionKey: pharmacyId }
    )
    .fetchAll();
  return (resources as any[]).map((r) => r.catalogId);
}

export async function addPharmacyCatalogItem(pharmacyId: string, catalogId: string) {
  const current = await getPharmacyCatalogIds(pharmacyId);
  return setPharmacySelection(pharmacyId, [...current, catalogId]);
}
