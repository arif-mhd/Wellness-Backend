import { test } from "node:test";
import assert from "node:assert/strict";
import { matchRowsToCatalog, CatalogRef } from "./catalogMatching";
import { medicineKey } from "./pharmacyRouting";

const ref = (id: string, name: string, strength: string | null): CatalogRef => ({ id, name, strength, key: medicineKey(name, strength) });
const catalog = [
  ref("c1", "Paracetamol", "500mg"),
  ref("c2", "Paracetamol", "650mg"),
  ref("c3", "Amoxicillin Capsules", "250mg"),
];

test("exact match ignores case and spacing", () => {
  const [r] = matchRowsToCatalog([{ name: "PARACETAMOL  500 mg" }], catalog);
  assert.deepEqual([r.match, (r as any).catalogId], ["exact", "c1"]);
});

test("never ties a row to a different strength", () => {
  const [r] = matchRowsToCatalog([{ name: "Paracetamol", strength: "1000mg" }], catalog);
  assert.equal(r.match, "none");
});

test("fuzzy match accepts a near-identical name with the same strength", () => {
  const [r] = matchRowsToCatalog([{ name: "Amoxicillin Capsule", strength: "250mg" }], [ref("c3", "Amoxicillin Capsule", "250mg"), ref("c9", "Amoxicillin Capsules Forte", "250mg")]);
  assert.equal(r.match, "exact");
  const [f] = matchRowsToCatalog([{ name: "Amoxicillin Caps", strength: "250mg" }], catalog);
  assert.equal(f.match, "none", "different words are not guessed at");
});

test("unknown medicine and blank rows are unmatched", () => {
  const res = matchRowsToCatalog([{ name: "Zzzquil 5mg" }, { name: "  " }], catalog);
  assert.deepEqual(res.map((r) => r.match), ["none", "none"]);
});

import { genericsForBrand } from "./medicineBrands";

test("a brand the pharmacy sells matches the composition with the same strength", () => {
  const [r] = matchRowsToCatalog([{ name: "Panadol 500mg" }], catalog, genericsForBrand);
  assert.deepEqual([r.match, (r as any).catalogId], ["exact", "c1"]);
  const [s] = matchRowsToCatalog([{ name: "Adol", strength: "650 mg" }], catalog, genericsForBrand);
  assert.deepEqual([s.match, (s as any).catalogId], ["exact", "c2"]);
});

test("a brand never matches a strength the catalogue doesn't list", () => {
  const [r] = matchRowsToCatalog([{ name: "Panadol 1000mg" }], catalog, genericsForBrand);
  assert.equal(r.match, "none");
});

test("a brand with no strength is only ticked, and flagged, when there is a single strength", () => {
  const [multi] = matchRowsToCatalog([{ name: "Panadol" }], catalog, genericsForBrand);
  assert.equal(multi.match, "none", "Paracetamol has two strengths in the catalogue - ambiguous");
  const [single] = matchRowsToCatalog([{ name: "Augmentin" }], [ref("c9", "Amoxicillin", "250mg")], (n) => (n === "Augmentin" ? ["amoxicillin"] : []));
  assert.deepEqual([single.match, (single as any).catalogId], ["fuzzy", "c9"]);
});

test("a combination brand is ambiguous and is not guessed", () => {
  const [r] = matchRowsToCatalog([{ name: "Combiflam 400mg" }], catalog, genericsForBrand);
  assert.equal(r.match, "none");
});
