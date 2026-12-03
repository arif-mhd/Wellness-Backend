// Demo data for the central catalogue + nearest-pharmacy flow. Mock only: the
// pharmacies are plain documents with fixed coordinates (no login accounts).
//
// The catalogue holds COMPOSITIONS only. Each demo pharmacy sells its own brand
// of a composition at its own price, so the same medicine differs by pharmacy.
//
//   npx ts-node src/scripts/seedCentralCatalogueDemo.ts            # dry run
//   npx ts-node src/scripts/seedCentralCatalogueDemo.ts --apply    # write
//   npx ts-node src/scripts/seedCentralCatalogueDemo.ts --reset    # delete the demo data again
//
// Everything is created with fixed "demo-" ids, so re-running is safe and
// --reset removes exactly what this script made.
import "dotenv/config";
import { catalogMedicinesContainer, pharmacyProductsContainer, pharmaciesContainer } from "../config/cosmos";
import { getDefaultOrgIdForRegistration } from "../utils/orgScope";
import { buildCatalogMedicine, linkedProductId } from "../services/centralCatalogue";
import { DEMO_LOCATIONS } from "../utils/geo";

const APPLY = process.argv.includes("--apply");
const RESET = process.argv.includes("--reset");

// Pharmacies, placed so a patient in each preset area has a different nearest one.
const PHARMACIES = [
  { id: "demo-ph-marina",   name: "Demo Marina Pharmacy",     coordinates: { lat: DEMO_LOCATIONS.marina.lat + 0.004, lng: DEMO_LOCATIONS.marina.lng } },
  { id: "demo-ph-jumeirah", name: "Demo Jumeirah Pharmacy",   coordinates: { lat: DEMO_LOCATIONS.jumeirah.lat, lng: DEMO_LOCATIONS.jumeirah.lng + 0.004 } },
  { id: "demo-ph-deira",    name: "Demo Deira Pharmacy",      coordinates: { lat: DEMO_LOCATIONS.deira.lat + 0.004, lng: DEMO_LOCATIONS.deira.lng } },
  { id: "demo-ph-sharjah",  name: "Demo Sharjah Pharmacy",    coordinates: { lat: DEMO_LOCATIONS.sharjah.lat, lng: DEMO_LOCATIONS.sharjah.lng + 0.004 } },
  // Far outside every search ring, so anything only it stocks reads as out of stock.
  { id: "demo-ph-remote",   name: "Demo Remote Pharmacy",     coordinates: { lat: 24.2075, lng: 55.7447 } },
];
const [MARINA, JUMEIRAH, DEIRA, SHARJAH, REMOTE] = PHARMACIES.map((p) => p.id);

// [composition, strength, form, category, requiresPrescription, reference price AED]
// The reference price is only the base each pharmacy's own price is derived from.
type Row = [string, string, string, string, boolean, number];
const OTC = "Over the counter";
const RX = "Prescription";
const MEDICINES: Row[] = [
  ["Paracetamol", "500mg", "Tablet", OTC, false, 8], ["Paracetamol", "650mg", "Tablet", OTC, false, 10],
  ["Ibuprofen", "400mg", "Tablet", OTC, false, 12], ["Aspirin", "75mg", "Tablet", OTC, false, 9],
  ["Cetirizine", "10mg", "Tablet", OTC, false, 14], ["Loratadine", "10mg", "Tablet", OTC, false, 16],
  ["Omeprazole", "20mg", "Capsule", OTC, false, 22], ["Loperamide", "2mg", "Capsule", OTC, false, 11],
  ["ORS Sachets", "", "Sachet", OTC, false, 15], ["Vitamin C", "1000mg", "Effervescent", OTC, false, 25],
  ["Vitamin D3", "1000IU", "Softgel", OTC, false, 30], ["Zinc", "50mg", "Tablet", OTC, false, 20],
  ["Multivitamin", "", "Tablet", OTC, false, 35], ["Calcium + D3", "600mg", "Tablet", OTC, false, 28],
  ["Cough Syrup", "100ml", "Syrup", OTC, false, 18], ["Throat Lozenges", "", "Lozenge", OTC, false, 13],
  ["Antacid Gel", "200ml", "Suspension", OTC, false, 17], ["Saline Nasal Spray", "30ml", "Spray", OTC, false, 19],
  ["Hydrocortisone Cream", "1%", "Cream", OTC, false, 21], ["Clotrimazole Cream", "1%", "Cream", OTC, false, 20],
  ["Povidone Iodine", "10%", "Solution", OTC, false, 12], ["Oral Rehydration Drops", "15ml", "Drops", OTC, false, 24],
  ["Amoxicillin", "250mg", "Capsule", RX, true, 24], ["Amoxicillin", "500mg", "Capsule", RX, true, 32],
  ["Amoxicillin + Clavulanate", "625mg", "Tablet", RX, true, 48], ["Azithromycin", "500mg", "Tablet", RX, true, 45],
  ["Ciprofloxacin", "500mg", "Tablet", RX, true, 36], ["Cefuroxime", "500mg", "Tablet", RX, true, 52],
  ["Doxycycline", "100mg", "Capsule", RX, true, 30], ["Metronidazole", "400mg", "Tablet", RX, true, 18],
  ["Metformin", "500mg", "Tablet", RX, true, 22], ["Metformin", "850mg", "Tablet", RX, true, 26],
  ["Gliclazide", "80mg", "Tablet", RX, true, 34], ["Amlodipine", "5mg", "Tablet", RX, true, 28],
  ["Amlodipine", "10mg", "Tablet", RX, true, 36], ["Losartan", "50mg", "Tablet", RX, true, 40],
  ["Atorvastatin", "20mg", "Tablet", RX, true, 55], ["Atorvastatin", "40mg", "Tablet", RX, true, 70],
  ["Bisoprolol", "5mg", "Tablet", RX, true, 33], ["Levothyroxine", "50mcg", "Tablet", RX, true, 29],
  ["Pantoprazole", "40mg", "Tablet", RX, true, 38], ["Salbutamol Inhaler", "100mcg", "Inhaler", RX, true, 27],
  ["Prednisolone", "5mg", "Tablet", RX, true, 19], ["Montelukast", "10mg", "Tablet", RX, true, 58],
  ["Sertraline", "50mg", "Tablet", RX, true, 62], ["Tramadol", "50mg", "Capsule", RX, true, 44],
  ["Insulin Glargine", "100IU/ml", "Injection", RX, true, 180],   // demo: only the far pharmacy
  ["Isotretinoin", "20mg", "Capsule", RX, true, 210],              // demo: nobody in range
  ["Warfarin", "5mg", "Tablet", RX, true, 31], ["Clopidogrel", "75mg", "Tablet", RX, true, 49],
  ["Folic Acid", "5mg", "Tablet", RX, true, 12], ["Ferrous Sulphate", "200mg", "Tablet", RX, true, 14],
  ["Diclofenac Gel", "1%", "Gel", RX, true, 23], ["Mometasone Nasal Spray", "50mcg", "Spray", RX, true, 66],
  ["Ondansetron", "4mg", "Tablet", RX, true, 42], ["Fluconazole", "150mg", "Capsule", RX, true, 37],
];

// Each pharmacy's pricing relative to the reference price.
const PRICE_FACTOR: Record<string, number> = {
  [MARINA]: 1.0, [JUMEIRAH]: 1.1, [DEIRA]: 0.95, [SHARJAH]: 0.9, [REMOTE]: 1.0,
};

// Brands a pharmacy sells a composition under (missing = sold under the composition name).
const BRANDS: Record<string, Partial<Record<string, string>>> = {
  "Paracetamol 500mg":  { [MARINA]: "Panadol", [JUMEIRAH]: "Adol", [DEIRA]: "Calpol", [SHARJAH]: "Fevadol" },
  "Ibuprofen 400mg":    { [MARINA]: "Brufen", [JUMEIRAH]: "Nurofen", [DEIRA]: "Advil" },
  "Cetirizine 10mg":    { [MARINA]: "Zyrtec", [DEIRA]: "Alerid" },
  "Omeprazole 20mg":    { [MARINA]: "Losec", [JUMEIRAH]: "Omez" },
  "Amoxicillin 500mg":  { [MARINA]: "Amoxil" },
  "Metformin 500mg":    { [DEIRA]: "Glucophage", [SHARJAH]: "Cetapin" },
  "Atorvastatin 20mg":  { [MARINA]: "Lipitor", [JUMEIRAH]: "Atorva", [DEIRA]: "Lipitor" },
  "Amlodipine 5mg":     { [MARINA]: "Norvasc", [JUMEIRAH]: "Amlong" },
};

// Units per pack differ by pharmacy too (one sells strips of 10, another boxes of 20),
// so the same prescription needs a different number of packs depending on who fulfils it.
const PACK_UNITS: Record<string, number> = { [MARINA]: 10, [JUMEIRAH]: 10, [DEIRA]: 20, [SHARJAH]: 15, [REMOTE]: 10 };
const packFor = (pharmacyId: string, form: string): string | null =>
  /^(tablet|capsule)$/i.test(form) ? `${PACK_UNITS[pharmacyId] ?? 10} ${form}s` : null;

const priceFor = (pharmacyId: string, reference: number) => Math.round(reference * (PRICE_FACTOR[pharmacyId] ?? 1) * 2) / 2;

// Hand-placed cases for the demo story; everything else is spread by a stable rule.
const PLACED: Record<string, string[]> = {
  "Paracetamol 500mg":  [MARINA, JUMEIRAH, DEIRA, SHARJAH],   // near everyone
  "Metformin 500mg":    [DEIRA, SHARJAH],                     // Marina patient is routed to Deira
  "Insulin Glargine 100IU/ml": [SHARJAH],                     // far fallback from Marina
  "Isotretinoin 20mg":  [REMOTE],                             // out of stock for everyone
  "Amoxicillin 500mg":  [MARINA],                             // only the Marina pharmacy
};

function stockedBy(name: string, strength: string, index: number): string[] {
  const label = `${name}${strength ? " " + strength : ""}`;
  if (PLACED[label]) return PLACED[label];
  const all = [MARINA, JUMEIRAH, DEIRA, SHARJAH];
  // Each medicine is carried by 2-3 of the four main pharmacies.
  return all.filter((_, p) => (index * 5 + p * 3) % 4 !== 0 || (index + p) % 3 === 0).slice(0, 3);
}

async function main() {
  const tenantId = await getDefaultOrgIdForRegistration();
  console.log(RESET ? "RESET — removing demo data" : APPLY ? "APPLY — writing demo data" : "DRY RUN — nothing written (pass --apply)");
  const now = new Date().toISOString();
  let products = 0;

  for (const ph of PHARMACIES) {
    if (RESET) { await pharmaciesContainer.item(ph.id, ph.id).delete().catch(() => {}); continue; }
    console.log(`  pharmacy: ${ph.name}`);
    if (APPLY) {
      await pharmaciesContainer.items.upsert({
        id: ph.id, supertokens_id: ph.id, status: "approved", email: `${ph.id}@demo.invalid`, ownerName: "Demo Owner",
        pharmacyName: ph.name, licenseNumber: "DEMO", location: ph.name.replace("Demo ", ""), coordinates: ph.coordinates,
        phone: "+971000000000", tenantId, registeredAt: now, approvedAt: now, approvedBy: "demo-seed",
        rejectedAt: null, rejectedReason: null, isDemo: true,
      });
    }
  }

  for (let i = 0; i < MEDICINES.length; i++) {
    const [name, strength, form, category, rx, price] = MEDICINES[i];
    const med = buildCatalogMedicine({ name, strength: strength || null, form, category, requiresPrescription: rx });
    med.id = `demo-med-${String(i + 1).padStart(3, "0")}`; // fixed id keeps re-runs idempotent
    // One listing per pharmacy per demo medicine — "demo" is a fixed, stable
    // listingId (not a generated one) so reset/re-apply stays idempotent.
    const DEMO_LISTING_ID = "demo";
    if (RESET) {
      await catalogMedicinesContainer.item(med.id, med.id).delete().catch(() => {});
      for (const ph of PHARMACIES) await pharmacyProductsContainer.item(linkedProductId(ph.id, med.id, DEMO_LISTING_ID), ph.id).delete().catch(() => {});
      continue;
    }
    if (APPLY) await catalogMedicinesContainer.items.upsert({ ...med, isDemo: true });
    for (const pharmacyId of stockedBy(name, strength, i)) {
      products++;
      if (!APPLY) continue;
      const label = `${name}${strength ? " " + strength : ""}`;
      const brand = BRANDS[label]?.[pharmacyId] ?? null;
      await pharmacyProductsContainer.items.upsert({
        id: linkedProductId(pharmacyId, med.id, DEMO_LISTING_ID), pharmacyId, listingId: DEMO_LISTING_ID, catalogId: med.id, name: brand ?? med.name, brandName: brand,
        strength: med.strength, form: med.form, category: med.category, description: null, genericName: med.name, brandNames: [],
        manufacturer: null, numberOfTablets: packFor(pharmacyId, form),
        price: priceFor(pharmacyId, price), requiresPrescription: med.requiresPrescription, imageUrl: null, productSummary: null,
        recommendedFor: null, benefits: null, sideEffects: null, howToUse: null, batchNumber: null, expiryDate: null,
        inStock: true, status: "approved", flagged: false, flaggedAt: null, flaggedBy: null, flagReason: null,
        createdAt: now, approvedAt: now, approvedBy: "demo-seed", rejectedAt: null, rejectedReason: null, isDemo: true,
      });
    }
  }
  if (!RESET) console.log(`${MEDICINES.length} catalogue medicines, ${PHARMACIES.length} pharmacies, ${products} stock links`);
  console.log(RESET || APPLY ? "Done." : "Dry run complete.");
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
