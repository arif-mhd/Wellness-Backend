// Moves existing per-pharmacy medicines into the central catalogue.
//
//   npx ts-node src/scripts/migrateToCentralCatalogue.ts            # dry run, changes nothing
//   npx ts-node src/scripts/migrateToCentralCatalogue.ts --apply    # writes
//   ... --apply --demo-locations   # also gives pharmacies with no coordinates a demo location
//
// For every pharmacy product that has no catalogId yet: work out its
// COMPOSITION (the product's generic name, else its own name), find the catalogue
// item with the same composition + strength or create one, then link the product
// to it. The catalogue carries no brand or price: a product keeps its own name as
// its brand (when that differs from the composition) and its own price.
// Prescription-only status is kept as-is. Safe to re-run.
import "dotenv/config";
import { catalogMedicinesContainer, pharmacyProductsContainer, pharmaciesContainer } from "../config/cosmos";
import { buildCatalogMedicine, CatalogMedicine } from "../services/centralCatalogue";
import { medicineKey } from "../utils/pharmacyRouting";
import { genericsForBrand } from "../utils/medicineBrands";
import { DEMO_LOCATIONS } from "../utils/geo";

const APPLY = process.argv.includes("--apply");
const DEMO = process.argv.includes("--demo-locations");

async function main() {
  console.log(APPLY ? "APPLY mode — writing changes" : "DRY RUN — nothing will be written (pass --apply)");

  const { resources: products } = await pharmacyProductsContainer.items.query("SELECT * FROM c").fetchAll();
  const unlinked = (products as any[]).filter((p) => !p.catalogId && p.name);
  const { resources: existingCatalog } = await catalogMedicinesContainer.items.query("SELECT * FROM c").fetchAll();
  const byKey = new Map<string, CatalogMedicine>((existingCatalog as CatalogMedicine[]).map((c) => [c.key, c]));

  // The composition a product stands for: its generic name when it has one,
  // else the single generic a known brand maps to ("Panadol" -> Paracetamol),
  // else its own name. Products are grouped by composition + strength so one
  // catalogue item is made per composition.
  const titleCase = (t: string) => t.replace(/\b\w/g, (c) => c.toUpperCase());
  const compositionOf = (p: any): string => {
    const generic = typeof p.genericName === "string" ? p.genericName.trim() : "";
    if (generic) return generic;
    const viaBrand = genericsForBrand(String(p.name ?? ""));
    return viaBrand.length === 1 ? titleCase(viaBrand[0]) : String(p.name).trim();
  };
  // Strip the strength out of a name ("Panadol 500mg" -> "Panadol") so the brand and composition read cleanly.
  const stripStrength = (t: string) => t.replace(/\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|%)/gi, " ").replace(/\s+/g, " ").trim();

  const groups = new Map<string, { composition: string; products: any[] }>();
  for (const p of unlinked) {
    const composition = stripStrength(compositionOf(p)) || compositionOf(p);
    const key = medicineKey(composition, p.strength);
    if (!groups.has(key)) groups.set(key, { composition, products: [] });
    groups.get(key)!.products.push(p);
  }

  let createdCount = 0;
  let linkedCount = 0;
  for (const [key, { composition, products: group }] of groups) {
    let cat = byKey.get(key);
    if (!cat) {
      const first = group[0];
      cat = buildCatalogMedicine({
        name: composition,
        strength: first.strength,
        category: first.category,
        description: first.description,
        // Any pharmacy flagging it prescription-only makes the catalogue item prescription-only.
        requiresPrescription: group.some((p) => p.requiresPrescription ?? p.category === "Prescription"),
        productSummary: first.productSummary,
        recommendedFor: first.recommendedFor,
        benefits: first.benefits,
        sideEffects: first.sideEffects,
        howToUse: first.howToUse,
      });
      byKey.set(key, cat);
      createdCount++;
      console.log(`  + composition: ${cat.name}${cat.strength ? " " + cat.strength : ""}${cat.requiresPrescription ? "  [Rx]" : ""}   (${group.length} pharmacy product${group.length === 1 ? "" : "s"})`);
      if (APPLY) await catalogMedicinesContainer.items.upsert(cat);
    }
    for (const p of group) {
      linkedCount++;
      // The product's own name becomes its brand when it differs from the composition.
      const brand = medicineKey(stripStrength(String(p.name)), null) !== medicineKey(cat.name, null) ? stripStrength(String(p.name)) : null;
      if (APPLY) {
        await pharmacyProductsContainer.items.upsert({
          ...p,
          catalogId: cat.id,
          genericName: cat.name,
          brandName: p.brandName ?? brand,
          requiresPrescription: cat.requiresPrescription,
          // price stays the pharmacy's own
        });
      }
    }
  }
  console.log(`${createdCount} catalogue items to create, ${linkedCount} pharmacy products to link`);

  if (DEMO) {
    const { resources: pharmacies } = await pharmaciesContainer.items.query("SELECT * FROM c WHERE c.status = 'approved'").fetchAll();
    const spots = Object.values(DEMO_LOCATIONS);
    let i = 0;
    for (const ph of pharmacies as any[]) {
      if (ph.coordinates) continue;
      const spot = spots[i++ % spots.length];
      // Small offset so pharmacies in the same area aren't on top of each other.
      const coordinates = { lat: spot.lat + 0.004 * (i % 3), lng: spot.lng + 0.004 * (i % 2) };
      console.log(`  location: ${ph.pharmacyName} -> ${spot.label}`);
      if (APPLY) await pharmaciesContainer.items.upsert({ ...ph, coordinates });
    }
  }
  console.log(APPLY ? "Done." : "Dry run complete — re-run with --apply to write.");
}

main().catch((e) => { console.error(e); process.exit(1); });
