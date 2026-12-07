import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { DEMO_LOCATIONS } from "../utils/geo";

// planConsultOrder reads products/pharmacies from Cosmos; stub those modules
// (before the service is loaded) with a tiny in-memory store that understands
// just the queries the service makes.

const products: any[] = [];
const pharmacies: any[] = [];

const rows = (spec: any) => {
  const q: string = typeof spec === "string" ? spec : spec.query;
  const params: Record<string, any> = Object.fromEntries((spec.parameters ?? []).map((p: any) => [p.name, p.value]));
  if (q.includes("WHERE ARRAY_CONTAINS(@ids, c.id)") && !q.includes("coordinates")) {
    return products.filter((p) => (params["@ids"] as string[]).includes(p.id));
  }
  if (q.includes("ARRAY_CONTAINS(@catIds, c.catalogId)")) {
    const pharmacyIds = Object.entries(params).filter(([k]) => k.startsWith("@in")).map(([, v]) => v);
    return products.filter(
      (p) => p.status === "approved" && p.inStock !== false && pharmacyIds.includes(p.pharmacyId) && (params["@catIds"] as string[]).includes(p.catalogId)
    );
  }
  if (q.includes("c.coordinates")) return pharmacies.filter((p) => (params["@ids"] as string[]).includes(p.id));
  return [];
};
const container = { items: { query: (spec: any) => ({ fetchAll: async () => ({ resources: rows(spec) }) }) } };

function stub(modulePath: string, exports: any) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] } as any;
}
const src = path.resolve(__dirname, "..");
stub(path.join(src, "config/cosmos"), {
  catalogMedicinesContainer: container,
  medicineRequestsContainer: container,
  pharmacyProductsContainer: container,
  pharmaciesContainer: container,
});
stub(path.join(src, "utils/orgScope"), { getPharmacyIdsForOrg: async () => ["marina", "deira"] });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { planConsultOrder } = require("./centralCatalogue");

const marina = DEMO_LOCATIONS.marina;
const deira = DEMO_LOCATIONS.deira;

function reset() {
  products.length = 0;
  pharmacies.length = 0;
  pharmacies.push(
    { id: "marina", coordinates: { lat: marina.lat + 0.004, lng: marina.lng } },
    { id: "deira", coordinates: { lat: deira.lat + 0.004, lng: deira.lng } }
  );
}
const product = (over: any) => ({ status: "approved", inStock: true, flagged: false, ...over });

test("prescribed by composition: nearest pharmacy, its brand, its price, packs from ITS pack size", async () => {
  reset();
  products.push(
    product({ id: "m-para", pharmacyId: "marina", catalogId: "c-para", name: "Panadol", price: 9, numberOfTablets: "10 Tablets" }),
    product({ id: "d-para", pharmacyId: "deira", catalogId: "c-para", name: "Calpol", price: 8, numberOfTablets: "20 Tablets" })
  );
  await Promise.all([
    planConsultOrder("org", [{ id: "e1", name: "Paracetamol 500mg", catalogId: "c-para", quantity: 20 }], marina).then((plan: any) => {
      assert.deepEqual(plan.lines, [{ medicine_id: "m-para", quantity: 2 }]);
      assert.equal(plan.details[0].name, "Panadol");
      assert.equal(plan.details[0].lineTotal, 18);
      assert.equal(plan.subtotal, 18, "the preview total is exactly what the order will charge");
      assert.deepEqual(plan.outOfStock, []);
    }),
    planConsultOrder("org", [{ id: "e1", name: "Paracetamol 500mg", catalogId: "c-para", quantity: 20 }], deira).then((plan: any) => {
      // A different pharmacy sells a different pack: the same prescription is one pack of 20 here.
      assert.deepEqual(plan.lines, [{ medicine_id: "d-para", quantity: 1 }]);
      assert.equal(plan.details[0].name, "Calpol");
      assert.equal(plan.subtotal, 8);
    }),
  ]);
});

test("a medicine nobody near the patient stocks is reported and not charged", async () => {
  reset();
  products.push(product({ id: "m-para", pharmacyId: "marina", catalogId: "c-para", name: "Panadol", price: 9, numberOfTablets: "10" }));
  const plan = await planConsultOrder(
    "org",
    [
      { id: "e1", name: "Paracetamol 500mg", catalogId: "c-para", quantity: 10 },
      { id: "e2", name: "Isotretinoin 20mg", catalogId: "c-iso", quantity: 30 },
    ],
    marina
  );
  assert.deepEqual(plan.outOfStock, ["Isotretinoin 20mg"]);
  assert.deepEqual(plan.lines, [{ medicine_id: "m-para", quantity: 1 }]);
  assert.equal(plan.subtotal, 9, "only the available line is charged");
  assert.deepEqual(plan.details.map((d: any) => [d.emrId, d.available]), [["e1", true], ["e2", false]], "the doctor's order is kept");
});

test("an older prescription tied to a catalogue-linked product is still routed by composition", async () => {
  reset();
  products.push(
    product({ id: "m-para", pharmacyId: "marina", catalogId: "c-para", name: "Panadol", price: 9, numberOfTablets: "10" }),
    product({ id: "d-para", pharmacyId: "deira", catalogId: "c-para", name: "Calpol", price: 8, numberOfTablets: "10" })
  );
  // The doctor had picked the Deira product; the patient is in Marina.
  const plan = await planConsultOrder("org", [{ id: "e1", name: "Calpol", productId: "d-para", quantity: 10 }], marina);
  assert.deepEqual(plan.lines, [{ medicine_id: "m-para", quantity: 1 }]);
});

test("an older prescription with no composition keeps the product the doctor picked", async () => {
  reset();
  products.push(product({ id: "legacy-1", pharmacyId: "deira", name: "Local Syrup", price: 15, numberOfTablets: null }));
  const plan = await planConsultOrder("org", [{ id: "e1", name: "Local Syrup", productId: "legacy-1", quantity: 5 }], marina);
  assert.deepEqual(plan.lines, [{ medicine_id: "legacy-1", quantity: 1 }]);
  assert.equal(plan.details[0].unitPrice, 15);
  assert.equal(plan.subtotal, 15);
});

test("a stale product id with no composition is reported rather than crashing", async () => {
  reset();
  const plan = await planConsultOrder("org", [{ id: "e1", name: "Gone", productId: "nope", quantity: 5 }], marina);
  assert.deepEqual(plan.outOfStock, ["Gone"]);
  assert.deepEqual(plan.lines, []);
});

test("the same composition listed twice is ordered once, covering the combined quantity", async () => {
  reset();
  products.push(product({ id: "m-para", pharmacyId: "marina", catalogId: "c-para", name: "Panadol", price: 9, numberOfTablets: "10" }));
  const plan = await planConsultOrder(
    "org",
    [
      { id: "e1", name: "Paracetamol 500mg", catalogId: "c-para", quantity: 10 },
      { id: "e2", name: "Paracetamol 500mg", catalogId: "c-para", quantity: 10 },
    ],
    marina
  );
  assert.deepEqual(plan.lines, [{ medicine_id: "m-para", quantity: 2 }]);
  assert.equal(plan.subtotal, 18);
});

test("no pack size recorded means one pack, never zero", async () => {
  reset();
  products.push(product({ id: "m-syr", pharmacyId: "marina", catalogId: "c-syr", name: "Cough Syrup", price: 18, numberOfTablets: null }));
  const plan = await planConsultOrder("org", [{ id: "e1", name: "Cough syrup", catalogId: "c-syr", quantity: 14 }], marina);
  assert.deepEqual(plan.lines, [{ medicine_id: "m-syr", quantity: 1 }]);
});
