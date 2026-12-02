import { pharmaciesContainer, pharmacyProductsContainer } from "../config/cosmos";
import { getPharmacyIdsForOrg } from "./orgScope";
import { buildInClause } from "./clinicScope";
import { expandMedicineSearchTerms, buildMedicineTermClause } from "./medicineBrands";
import { LatLng } from "./geo";
import { matchCatalogByTerms } from "./catalogCore";
import * as central from "../services/centralCatalogue";

// Patient-facing Medicine shape, shared by GET /pharmacy/catalogue(/:id) and
// the AI chat's medicine-suggestion resolver — kept in one place so the two
// call sites can't drift apart on field names/fallbacks.
export interface CatalogueMedicine {
  id: string;
  name: string;
  generic_name: string | null;
  brand_names: string[];
  category: string | null;
  form: string | null;
  strength: string | null;
  manufacturer: string | null;
  description: string | null;
  price: number;
  in_stock: boolean;
  requires_prescription: boolean;
  image_url: string | null;
  is_active: boolean;
  numberOfTablets: string | null;
  productSummary: string | null;
  recommendedFor: string | null;
  benefits: string | null;
  sideEffects: string | null;
  howToUse: string | null;
  pharmacyId: string | null;
  pharmacyName: string | null;
  source: "pharmacy";
}

export function mapProductToMedicine(p: any, pharmacyNameMap: Record<string, string>): CatalogueMedicine {
  return {
    id: p.id,
    name: p.name,
    generic_name: p.genericName ?? p.description ?? null,
    brand_names: Array.isArray(p.brandNames) ? p.brandNames : [],
    category: p.category,
    form: p.category,
    strength: p.strength ?? null,
    manufacturer: p.manufacturer ?? pharmacyNameMap[p.pharmacyId] ?? null,
    description: p.description ?? null,
    price: p.price,
    in_stock: p.inStock !== false,
    requires_prescription: p.requiresPrescription ?? (p.category === "Prescription"),
    image_url: p.imageUrl ?? null,
    is_active: p.inStock !== false,
    numberOfTablets: p.numberOfTablets ?? null,
    productSummary: p.productSummary ?? null,
    recommendedFor: p.recommendedFor ?? null,
    benefits: p.benefits ?? null,
    sideEffects: p.sideEffects ?? null,
    howToUse: p.howToUse ?? null,
    pharmacyId: p.pharmacyId ?? null,
    pharmacyName: pharmacyNameMap[p.pharmacyId] ?? null,
    source: "pharmacy",
  };
}

// Bulk pharmacyId -> pharmacyName lookup — products only store pharmacyId,
// the display name lives on the pharmacy doc itself.
export async function fetchPharmacyNameMap(pharmacyIds: string[]): Promise<Record<string, string>> {
  if (!pharmacyIds.length) return {};
  const { resources } = await pharmaciesContainer.items.query({
    query: "SELECT c.id, c.pharmacyName FROM c WHERE ARRAY_CONTAINS(@ids, c.id)",
    parameters: [{ name: "@ids", value: pharmacyIds }],
  }).fetchAll();
  const map: Record<string, string> = {};
  resources.forEach((d: any) => { map[d.id] = d.pharmacyName; });
  return map;
}

export interface MedicineSuggestionInput {
  drugName: string;
  /** The brand the patient asked for, if they used one ("Panadol"). */
  brandName?: string | null;
  dosageInstructions: string;
  reason: string;
}

export interface ResolvedMedicineSuggestion extends CatalogueMedicine {
  dosageInstructions?: string;
  reason?: string;
}

const MAX_SUGGESTIONS = 4;
const MAX_MATCHES_PER_NAME = 2;

// Resolves AI-suggested drug names against the org's real, approved pharmacy
// catalogue — only real, in-stock, orderable products are ever returned, so
// chat can never offer to "buy" something the pharmacy doesn't actually
// carry. An org with no approved pharmacy of its own naturally resolves to
// an empty list, same scoping as GET /pharmacy/catalogue.
export async function resolveMedicineSuggestions(
  orgId: string,
  suggestions: MedicineSuggestionInput[],
  patient: LatLng | null = null
): Promise<ResolvedMedicineSuggestion[]> {
  const cleaned = suggestions.filter((s) => s?.drugName?.trim()).slice(0, MAX_SUGGESTIONS);
  if (!cleaned.length) return [];

  // Medicines are sold by composition now: suggestions resolve to the central
  // catalogue and the patient's order goes to the nearest pharmacy that has
  // them (same as the shop). Only what some pharmacy within range actually
  // stocks is offered. Anything the catalogue doesn't cover yet falls through
  // to the per-pharmacy product search below, so nothing disappears while the
  // catalogue is still being filled in.
  const fromCatalogue: ResolvedMedicineSuggestion[] = [];
  const unresolved: MedicineSuggestionInput[] = [];
  try {
    const catalog = await central.listCatalog();
    if (catalog.length) {
      const matchesBySuggestion = cleaned.map((s) => ({
        s,
        items: matchCatalogByTerms(catalog, expandMedicineSearchTerms(s.drugName, s.brandName), MAX_MATCHES_PER_NAME),
      }));
      const { stock, pharmacyLocations } = await central.getStockOffers(orgId, [...new Set(matchesBySuggestion.flatMap((m) => m.items.map((i) => i.id)))]);
      const seen = new Set<string>();
      for (const { s, items } of matchesBySuggestion) {
        const orderable = items
          .filter((m) => !seen.has(m.id))
          .map((m) => ({ m, a: central.availability(m.id, stock, pharmacyLocations, patient) }))
          .filter((x) => x.a.inStock);
        if (!orderable.length) { unresolved.push(s); continue; }
        for (const { m, a } of orderable) {
          seen.add(m.id);
          const medicine = central.toPatientMedicine(m, a);
          fromCatalogue.push({
            ...(medicine as any),
            // Same rule as before: model-written dosing is fine for an OTC product, but for
            // prescription-only items the dose must come from the prescriber.
            dosageInstructions: medicine.requires_prescription
              ? "Dosage is set by your prescription — follow your doctor's instructions."
              : s.dosageInstructions,
            reason: s.reason,
          });
        }
      }
    } else {
      unresolved.push(...cleaned);
    }
  } catch (err: any) {
    console.warn("[medicine-suggestions] catalogue resolution failed, using product search:", err?.message);
    fromCatalogue.length = 0;
    unresolved.length = 0;
    unresolved.push(...cleaned);
  }
  if (!unresolved.length) return fromCatalogue;
  const legacy = await resolveFromPharmacyProducts(orgId, unresolved);
  return [...fromCatalogue, ...legacy];
}

// The original resolver: real, in-stock products in the org's approved pharmacies.
async function resolveFromPharmacyProducts(
  orgId: string,
  cleaned: MedicineSuggestionInput[]
): Promise<ResolvedMedicineSuggestion[]> {

  const orgPharmacyIds = await getPharmacyIdsForOrg(orgId);
  if (!orgPharmacyIds.length) return [];

  const { clause: orgClause, parameters: orgParams } = buildInClause("c.pharmacyId", orgPharmacyIds);

  const seenIds = new Set<string>();
  const matched: { product: any; suggestion: MedicineSuggestionInput }[] = [];

  for (const suggestion of cleaned) {
    // Match the generic name, the brand the patient used, and any generic
    // that brand is known to contain — so "Panadol" finds a product listed
    // as "Paracetamol", and a product a pharmacy listed under its brand
    // name (or tagged with brandNames) is found from the generic too.
    const terms = expandMedicineSearchTerms(suggestion.drugName, suggestion.brandName);
    if (!terms.length) continue;
    const { clause: termClause, parameters: termParams } = buildMedicineTermClause(terms);
    const query =
      `SELECT TOP ${MAX_MATCHES_PER_NAME} * FROM c WHERE c.status = 'approved' ` +
      `AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${orgClause} ` +
      `AND ${termClause}`;
    const { resources } = await pharmacyProductsContainer.items.query({
      query,
      parameters: [...orgParams, ...termParams],
    } as any).fetchAll();

    for (const p of resources as any[]) {
      if (seenIds.has(p.id)) continue;
      seenIds.add(p.id);
      matched.push({ product: p, suggestion });
    }
  }

  if (!matched.length) return [];

  const pharmacyIds = [...new Set(matched.map((m) => m.product.pharmacyId).filter(Boolean))];
  const pharmacyNameMap = await fetchPharmacyNameMap(pharmacyIds);

  return matched.map(({ product, suggestion }) => {
    const medicine = mapProductToMedicine(product, pharmacyNameMap);
    return {
      ...medicine,
      // The model's free-text dosing guidance is fine for an OTC product
      // (that's normal label-level advice), but for anything prescription-only
      // it would be the model prescribing a dose on its own — never trust
      // model text here regardless of what the prompt asked for; the actual
      // dose must come from whoever writes the prescription, not the chatbot.
      dosageInstructions: medicine.requires_prescription
        ? "Dosage is set by your prescription — follow your doctor's instructions."
        : suggestion.dosageInstructions,
      reason: suggestion.reason,
    };
  });
}
