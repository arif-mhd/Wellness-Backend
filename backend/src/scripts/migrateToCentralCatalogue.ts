// Moves existing per-pharmacy medicines into the central catalogue.
//
//   npx ts-node src/scripts/migrateToCentralCatalogue.ts            # dry run, changes nothing
//   npx ts-node src/scripts/migrateToCentralCatalogue.ts --apply    # writes
//   ... --apply --demo-locations   # also gives pharmacies with no coordinates a demo location
//
// For every pharmacy product that has no catalogId yet: find the catalogue item
// with the same name + strength, or create one (price taken from the lowest
// existing price among pharmacies for that medicine), then link the product to
// it. Prescription-only status is kept as-is. Safe to re-run.
import "dotenv/config";
import { catalogMedicinesContainer, pharmacyProductsContainer, pharmaciesContainer } from "../config/cosmos";
import { buildCatalogMedicine, CatalogMedicine } from "../services/centralCatalogue";
import { medicineKey } from "../utils/pharmacyRouting";
import { DEMO_LOCATIONS } from "../utils/geo";

const APPLY = process.argv.includes("--apply");
const DEMO = process.argv.includes("--demo-locations");

async function main() {
  console.log(APPLY ? "APPLY mode — writing changes" : "DRY RUN — nothing will be written (pass --apply)");

  const { resources: products } = await pharmacyProductsContainer.items.query("SELECT * FROM c").fetchAll();
  const unlinked = (products as any[]).filter((p) => !p.catalogId && p.name);
  const { resources: existingCatalog } = await catalogMedicinesContainer.items.query("SELECT * FROM c").fetchAll();
  const byKey = new Map<string, CatalogMedicine>((existingCatalog as CatalogMedicine[]).map((c) => [c.key, c]));

  // Group unlinked products by key so one catalogue item is made per medicine.
  const groups = new Map<string, any[]>();
  for (const p of unlinked) {
    const key = medicineKey(p.name, p.strength);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(p);
  }

  let createdCount = 0;
  let linkedCount = 0;
  for (const [key, group] of groups) {
    let cat = byKey.get(key);
    if (!cat) {
      const first = group[0];
      const price = Math.min(...group.map((p) => Number(p.price)).filter((n) => Number.isFinite(n) && n >= 0));
      cat = buildCatalogMedicine({
        name: first.name,
        strength: first.strength,
        category: first.category,
        genericName: first.genericName,
        brandNames: first.brandNames,
        manufacturer: first.manufacturer,
        description: first.description,
        numberOfTablets: first.numberOfTablets,
        price: Number.isFinite(price) ? price : 0,
        // Any pharmacy flagging it prescription-only makes the catalogue item prescription-only.
        requiresPrescription: group.some((p) => p.requiresPrescription ?? p.category === "Prescription"),
        imageUrl: group.find((p) => p.imageUrl)?.imageUrl,
        productSummary: first.productSummary,
        recommendedFor: first.recommendedFor,
        benefits: first.benefits,
        sideEffects: first.sideEffects,
        howToUse: first.howToUse,
      });
      byKey.set(key, cat);
      createdCount++;
      console.log(`  + catalogue: ${cat.name}${cat.strength ? " " + cat.strength : ""}  price ${cat.price}${cat.requiresPrescription ? "  [Rx]" : ""}`);
      if (APPLY) await catalogMedicinesContainer.items.upsert(cat);
    }
    for (const p of group) {
      linkedCount++;
      if (APPLY) {
        await pharmacyProductsContainer.items.upsert({
          ...p,
          catalogId: cat.id,
          price: cat.price, // price is centralised from now on
          requiresPrescription: cat.requiresPrescription,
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
