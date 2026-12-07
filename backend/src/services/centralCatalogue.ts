import { v4 as uuidv4 } from "uuid";
import {
  catalogMedicinesContainer,
  medicineRequestsContainer,
  pharmacyProductsContainer,
  pharmaciesContainer,
} from "../config/cosmos";
import { getPharmacyIdsForOrg } from "../utils/orgScope";
import { buildInClause } from "../utils/clinicScope";
import { LatLng, isLatLng, haversineKm } from "../utils/geo";
import { routeCart, medicineKey, CartLine, RoutingResult, StockOffer } from "../utils/pharmacyRouting";
import { genericsForBrand } from "../utils/medicineBrands";
import {
  CatalogMedicine,
  StockItemInput,
  SelectionError,
  buildLinkedProduct,
  planSelection,
  parsePrice,
  catalogKeyCandidates,
  packsNeeded,
  cleanPackSize,
  packSizeOf,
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
  newListingId,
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

// Finds a catalogue entry for a composition — by its full key (name+strength
// +form) when the form is known, or by name+strength alone when it isn't, but
// only when that's unambiguous (exactly one catalogue entry shares that
// name+strength regardless of form). A request or uploaded stock row that
// simply doesn't say the form should still be recognised as "already in the
// catalogue" when there's only one form of it — never silently matched to the
// wrong one when there's more than one.
async function findCatalogMatch(name: string, strength?: string | null, form?: string | null): Promise<CatalogMedicine | null> {
  const direct = await findCatalogByKey(medicineKey(name, strength, form));
  if (direct || form) return direct;
  const nsKey = medicineKey(name, strength);
  const candidates = (await listCatalog()).filter((c) => medicineKey(c.name, c.strength) === nsKey);
  return candidates.length === 1 ? candidates[0] : null;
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
      form: cat.form,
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

// A pharmacy's linked rows, grouped by composition — more than one per
// composition now means more than one brand+price listing of it. Rows from
// before listings existed (no `listingId`) are returned too but can't be
// matched to a specific incoming item, so `setPharmacySelection` below leaves
// them alone rather than guessing.
export async function getPharmacySelection(pharmacyId: string): Promise<Map<string, any[]>> {
  const { resources } = await pharmacyProductsContainer.items
    .query(
      { query: "SELECT * FROM c WHERE c.pharmacyId = @p AND IS_DEFINED(c.catalogId)", parameters: [{ name: "@p", value: pharmacyId }] },
      { partitionKey: pharmacyId }
    )
    .fetchAll();
  const byCatalogId = new Map<string, any[]>();
  for (const p of resources as any[]) {
    const arr = byCatalogId.get(p.catalogId) ?? [];
    arr.push(p);
    byCatalogId.set(p.catalogId, arr);
  }
  return byCatalogId;
}

// Make the pharmacy's linked stock exactly match `items`: a new listing (no
// `listingId`) gets its own product row (brand + price required); an existing
// one (`listingId` given) is updated in place; any existing listing whose
// `listingId` isn't in `items` is removed. Several items may share a
// `catalogId` now — that's just several brand listings of one composition.
// Throws SelectionError — before writing anything — if a price is missing or invalid.
export async function setPharmacySelection(
  pharmacyId: string,
  items: StockItemInput[]
): Promise<{ added: number; removed: number; unknown: string[] }> {
  const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
  const live = pharmacy?.status === "approved";

  const catalog = await listCatalog();
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const existingByCatalog = await getPharmacySelection(pharmacyId);
  const existingByListingId = new Map<string, any>();
  for (const rows of existingByCatalog.values()) for (const row of rows) if (row.listingId) existingByListingId.set(row.listingId, row);

  const plan = planSelection(items, byId, existingByListingId);
  if (plan.invalidPrice.length) throw new SelectionError("Prices must be valid non-negative numbers.", "INVALID_PRICE", plan.invalidPrice);
  if (plan.invalidPack.length) throw new SelectionError("Pack size must include a number, e.g. 10 or \"10 Tablets\".", "INVALID_ITEM", plan.invalidPack);
  if (plan.missingPrice.length) throw new SelectionError("Enter your price for every medicine you tick.", "PRICE_REQUIRED", plan.missingPrice);

  const now = new Date().toISOString();
  let added = 0;
  for (const item of plan.wanted) {
    const prev = item.listingId ? existingByListingId.get(item.listingId) : undefined;
    if (!prev) added++;
    const doc = buildLinkedProduct({ pharmacyId, cat: byId.get(item.catalogId)!, prev, item, live, now });
    await pharmacyProductsContainer.items.upsert(doc);
  }

  const keepListingIds = new Set(plan.wanted.map((i) => i.listingId).filter((id): id is string => !!id));
  let removed = 0;
  for (const rows of existingByCatalog.values()) {
    for (const row of rows) {
      if (row.listingId && !keepListingIds.has(row.listingId)) {
        await pharmacyProductsContainer.item(row.id, pharmacyId).delete();
        removed++;
      }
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
  /** Units per pack of its brand ("10 Tablets"), carried over on approval. */
  numberOfTablets?: string | number | null;
}

export async function createMedicineRequest(pharmacyId: string, input: MedicineRequestInput) {
  const name = (input.name ?? "").trim();
  if (!name) throw new Error("name is required.");
  const price = parsePrice(input.price);
  if (price === null || Number.isNaN(price)) throw new Error("price is required (your price for this medicine).");
  const numberOfTablets = cleanPackSize(input.numberOfTablets);
  if (numberOfTablets && packSizeOf(numberOfTablets) === null) throw new Error("pack size must include a number, e.g. 10 or \"10 Tablets\".");
  const key = medicineKey(name, input.strength, input.form);

  // Already in the catalogue — by composition name, or because the name is a
  // known brand of a composition we list? Then it's a match, not a request.
  const direct = await findCatalogMatch(name, input.strength, input.form);
  if (direct) return { kind: "already_in_catalogue" as const, catalogId: direct.id };
  for (const generic of genericsForBrand(name)) {
    const viaBrand = await findCatalogMatch(generic, input.strength, input.form);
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
    numberOfTablets,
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
        `SELECT c.id, c.pharmacyId, c.catalogId, c.price, c.name, c.numberOfTablets FROM c WHERE c.status = 'approved' AND c.inStock != false ` +
        `AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${pClause} AND ARRAY_CONTAINS(@catIds, c.catalogId)`,
      parameters: [...pParams, { name: "@catIds", value: catalogIds }],
    } as any)
    .fetchAll();
  for (const r of resources as any[]) {
    if (!stock.has(r.catalogId)) stock.set(r.catalogId, []);
    stock.get(r.catalogId)!.push({ pharmacyId: r.pharmacyId, productId: r.id, price: r.price, name: r.name, packSize: r.numberOfTablets ?? null });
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

// Stock one composition for a pharmacy with the brand and price it asked for,
// as one more listing alongside whatever it already sells (used when an admin
// approves or merges a pharmacy's request). Existing listings are carried
// forward by their real `listingId` — bare `{catalogId}` stubs would read as
// brand-new listings now that more than one can share a `catalogId`, which
// would collapse a distributor's existing multi-brand compositions down to
// one each on every subsequent approve/merge.
export async function addPharmacyCatalogItem(pharmacyId: string, item: StockItemInput) {
  const current = await getPharmacySelection(pharmacyId);
  const keepers: StockItemInput[] = [...current.values()].flat().map((p) => ({ catalogId: p.catalogId, listingId: p.listingId }));
  return setPharmacySelection(pharmacyId, [...keepers, item]);
}

// The patient-facing medicine list: one row per COMPOSITION (brands differ per
// pharmacy). `in_stock` says whether any pharmacy within range can supply it,
// and `price` is what the pharmacy that would fulfil it charges — pharmacies
// set their own prices. The pharmacy itself is never named.
export function availability(
  catalogId: string,
  stock: Map<string, StockOffer[]>,
  pharmacyLocations: Map<string, LatLng>,
  patient: LatLng | null
): { inStock: boolean; price: number } {
  const offers = stock.get(catalogId) ?? [];
  const cheapest = offers.reduce<number | null>((lo, o) => (typeof o.price === "number" && (lo === null || o.price < lo) ? o.price : lo), null);
  if (!patient) return { inStock: offers.length > 0, price: cheapest ?? 0 };
  const routed = routeCart({ lines: [{ catalogId, quantity: 1 }], stock, pharmacyLocations, patient });
  if (routed.outOfStock.length) return { inStock: false, price: cheapest ?? 0 };
  return { inStock: true, price: routed.packages[0]?.lines[0]?.unitPrice ?? cheapest ?? 0 };
}

// The patient now picks a specific brand+price listing rather than being
// auto-routed to one, so browsing/summary views no longer gate on distance at
// all: "in stock" means any distributor's listing at all, and "price" is the
// cheapest of them ("from AED X"). Used by both the list and detail routes;
// `availability` above stays as the chat medicine-suggestion resolver's own
// nearest-pharmacy check, which still wants a real location gate.
export function catalogueSummary(catalogId: string, stock: Map<string, StockOffer[]>): { inStock: boolean; price: number } {
  const offers = stock.get(catalogId) ?? [];
  const cheapest = offers.reduce<number | null>((lo, o) => (typeof o.price === "number" && (lo === null || o.price < lo) ? o.price : lo), null);
  return { inStock: offers.length > 0, price: cheapest ?? 0 };
}

export interface PatientListing {
  listingId: string;
  brandName: string | null;
  price: number | null;
  packSize: string | null;
}

// Every distinct brand+price a patient can choose for one composition — what
// used to be a single auto-routed line is now the patient's own pick, and the
// order goes straight to whichever distributor listed the one they chose.
// Identical (brand, price) offers from different distributors collapse into
// one shown line; among a tied group, whichever distributor is nearest to the
// patient's (demo) location is the one that actually fulfils it — the same
// mocked distance data "nearest pharmacy" used before patients chose their own
// brand, now only used to break a display tie rather than to auto-route.
export function listingsForCatalogId(
  catalogId: string,
  stock: Map<string, StockOffer[]>,
  pharmacyLocations: Map<string, LatLng>,
  patient: LatLng | null
): PatientListing[] {
  const offers = stock.get(catalogId) ?? [];
  const groups = new Map<string, StockOffer[]>();
  for (const o of offers) {
    const key = `${(o.name ?? "").trim().toLowerCase()}|${o.price ?? ""}`;
    const arr = groups.get(key);
    if (arr) arr.push(o); else groups.set(key, [o]);
  }
  const out: PatientListing[] = [];
  for (const group of groups.values()) {
    let chosen = group[0];
    if (patient && group.length > 1) {
      let bestKm = Infinity;
      for (const o of group) {
        const loc = pharmacyLocations.get(o.pharmacyId);
        if (!loc) continue;
        const km = haversineKm(patient, loc);
        if (km < bestKm) { bestKm = km; chosen = o; }
      }
    }
    out.push({
      listingId: chosen.productId,
      brandName: chosen.name ?? null,
      price: typeof chosen.price === "number" ? chosen.price : null,
      packSize: chosen.packSize ?? null,
    });
  }
  return out.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
}

export function toPatientMedicine(m: any, a: { inStock: boolean; price: number }, listings: PatientListing[] = []) {
  const inStock = a.inStock;
  return {
    id: m.id,
    name: m.name,
    generic_name: m.name,
    brand_names: [] as string[],
    category: m.category,
    form: m.form,
    strength: m.strength,
    manufacturer: null,
    description: m.description,
    price: a.price,
    in_stock: inStock,
    requires_prescription: m.requiresPrescription,
    image_url: null,
    is_active: inStock,
    numberOfTablets: null,
    productSummary: m.productSummary,
    recommendedFor: m.recommendedFor,
    benefits: m.benefits,
    sideEffects: m.sideEffects,
    howToUse: m.howToUse,
    // Every brand/price a patient can pick for this composition — empty for
    // the AI chat's resolveMedicineSuggestions caller, which doesn't pass one.
    listings,
    source: "catalogue" as const,
  };
}

// ─── Linking an existing pharmacy product to its composition ────────────────

/** The catalogue item a pharmacy product is a brand of, or null when it has none.
 *  Used to route orders that start from a specific product (a doctor's
 *  prescription) to the nearest pharmacy by composition instead. */
export async function resolveCatalogIdForProduct(product: any): Promise<string | null> {
  if (typeof product?.catalogId === "string" && product.catalogId) return product.catalogId;
  for (const key of catalogKeyCandidates(product)) {
    const hit = await findCatalogByKey(key);
    if (hit && hit.status === "active") return hit.id;
  }
  return null;
}

// ─── Consultation orders: a doctor's prescription, fulfilled by the nearest pharmacy ───

export interface EmrMedicineLine {
  id: string;
  /** The doctor's name for it. */
  name?: string;
  /** Prescribed by composition: the catalogue entry the doctor picked (preferred). */
  catalogId?: string | null;
  /** The specific distributor listing (a pharmacyProducts row id) the doctor picked for
   *  this composition — the order goes straight to whoever listed it, no auto-routing. */
  listingId?: string | null;
  /** Older prescriptions: the specific product the doctor picked at the clinic's pharmacy. */
  productId?: string | null;
  /** The prescribed total number of units (frequency x duration). */
  quantity?: number;
}

export interface ConsultLineDetail {
  emrId: string;
  /** What it will be supplied as: the fulfilling pharmacy's brand, else the doctor's name. */
  name: string;
  catalogId: string | null;
  productId: string | null;
  /** Whole packs that cover the prescribed quantity, from the chosen pharmacy's pack size. */
  packs: number;
  packSize: string | null;
  unitPrice: number | null;
  lineTotal: number | null;
  available: boolean;
}

export interface ConsultOrderPlan {
  /** Order lines ready for validateOrderItems. */
  lines: { medicine_id: string; quantity: number }[];
  /** One entry per prescribed medicine, available or not — what the patient is shown. */
  details: ConsultLineDetail[];
  /** The prescribed medicines no pharmacy near the patient stocks (the doctor's names for them). */
  outOfStock: string[];
  /** Sum of the available lines at the fulfilling pharmacies' own prices. */
  subtotal: number;
}

/** Turns a prescription into order lines, and is also what the preview shows, so
 *  the amount a patient sees is the amount they are charged. A medicine with an
 *  explicit listingId (the doctor picked a specific brand/price) resolves straight
 *  to that distributor, same as an older per-product prescription. Everything
 *  else is mapped to its composition and routed to the nearest pharmacy that has
 *  it, exactly like the shop, when no explicit listing was chosen. Packs are
 *  sized from the pack size of the product actually chosen. */
export async function planConsultOrder(orgId: string, medicines: EmrMedicineLine[], patient: LatLng): Promise<ConsultOrderPlan> {
  const productIds = [...new Set(medicines.flatMap((m) => [m.productId, m.listingId]).filter((x): x is string => !!x))];
  const productById = new Map<string, any>();
  if (productIds.length) {
    const { resources } = await pharmacyProductsContainer.items
      .query({ query: "SELECT * FROM c WHERE ARRAY_CONTAINS(@ids, c.id)", parameters: [{ name: "@ids", value: productIds }] })
      .fetchAll();
    for (const p of resources as any[]) productById.set(p.id, p);
  }

  const routable: { med: EmrMedicineLine; catalogId: string }[] = [];
  const legacy: EmrMedicineLine[] = [];
  for (const med of medicines) {
    if (med.listingId) { legacy.push({ ...med, productId: med.listingId }); continue; }
    let catalogId: string | null = med.catalogId ?? null;
    if (!catalogId && med.productId) {
      const product = productById.get(med.productId);
      catalogId = product ? await resolveCatalogIdForProduct(product) : null;
    }
    if (catalogId) routable.push({ med, catalogId }); else legacy.push(med);
  }

  const details: ConsultLineDetail[] = [];
  const lines: { medicine_id: string; quantity: number }[] = [];
  const outOfStock: string[] = [];
  const nameOf = (m: EmrMedicineLine) => m.name?.trim() || "A prescribed medicine";

  if (routable.length) {
    // One catalogue line per composition, even if the doctor listed it twice.
    const groups = new Map<string, { meds: EmrMedicineLine[]; total: number }>();
    for (const r of routable) {
      const g = groups.get(r.catalogId) ?? { meds: [], total: 0 };
      g.meds.push(r.med);
      g.total += r.med.quantity ?? 0;
      groups.set(r.catalogId, g);
    }
    const routed = await routeForPatient(orgId, [...groups.keys()].map((catalogId) => ({ catalogId, quantity: 1 })), patient);
    const chosen = new Map(routed.packages.flatMap((p) => p.lines).map((l) => [l.catalogId, l]));
    for (const [catalogId, g] of groups) {
      const line = chosen.get(catalogId);
      g.meds.forEach((med, idx) => {
        if (!line) {
          outOfStock.push(nameOf(med));
          details.push({ emrId: med.id, name: nameOf(med), catalogId, productId: null, packs: 0, packSize: null, unitPrice: null, lineTotal: null, available: false });
          return;
        }
        // The packs cover the combined quantity once; duplicates of the same composition add nothing more.
        const packs = idx === 0 ? packsNeeded(g.total || undefined, line.packSize) : 0;
        const unitPrice = line.unitPrice;
        details.push({
          emrId: med.id, name: line.name ?? nameOf(med), catalogId, productId: line.productId, packs, packSize: line.packSize,
          unitPrice, lineTotal: unitPrice !== null ? unitPrice * packs : null, available: true,
        });
        if (idx === 0) lines.push({ medicine_id: line.productId, quantity: packs });
      });
    }
  }

  for (const med of legacy) {
    const product = med.productId ? productById.get(med.productId) : null;
    if (!product) {
      outOfStock.push(nameOf(med));
      details.push({ emrId: med.id, name: nameOf(med), catalogId: med.catalogId ?? null, productId: med.productId ?? null, packs: 0, packSize: null, unitPrice: null, lineTotal: null, available: false });
      continue;
    }
    const packs = packsNeeded(med.quantity, product.numberOfTablets);
    const unitPrice = typeof product.price === "number" ? product.price : null;
    details.push({
      emrId: med.id, name: product.name ?? nameOf(med), catalogId: med.catalogId ?? null, productId: product.id, packs,
      packSize: product.numberOfTablets ?? null, unitPrice, lineTotal: unitPrice !== null ? unitPrice * packs : null, available: true,
    });
    lines.push({ medicine_id: product.id, quantity: packs });
  }

  const subtotal = details.reduce((sum, d) => sum + (d.available && d.lineTotal !== null ? d.lineTotal : 0), 0);
  // Keep the doctor's order.
  const order = new Map(medicines.map((m, i) => [m.id, i]));
  details.sort((a, b) => (order.get(a.emrId) ?? 0) - (order.get(b.emrId) ?? 0));
  return { lines, details, outOfStock, subtotal };
}
