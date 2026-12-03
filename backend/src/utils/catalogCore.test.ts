import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCatalogMedicine,
  validateCatalogMedicine,
  parsePrice,
  buildLinkedProduct,
  planSelection,
  linkedProductId,
  CatalogMedicine,
} from "./catalogCore";

const para = buildCatalogMedicine({ name: "Paracetamol", strength: "500mg", form: "Tablet", requiresPrescription: false });
const amox = buildCatalogMedicine({ name: "Amoxicillin", strength: "500mg", requiresPrescription: true });

test("a catalogue entry is a composition: no brand or price is needed or stored", () => {
  assert.equal(validateCatalogMedicine(para), null);
  assert.equal((para as any).price, undefined);
  assert.equal((para as any).brandNames, undefined);
  assert.equal(para.key, "paracetamol 500mg tablet", "form is part of the key — a different form is a different catalogue item");
  assert.equal(para.category, "General");
  assert.equal(amox.category, "Prescription");
  assert.match(validateCatalogMedicine(buildCatalogMedicine({ name: "  " })) ?? "", /composition/);
});

test("parsePrice treats null and blank as 'no price', never zero", () => {
  assert.equal(parsePrice(undefined), null);
  assert.equal(parsePrice(null), null);
  assert.equal(parsePrice(""), null);
  assert.equal(parsePrice("12.5"), 12.5);
  assert.equal(parsePrice(0), 0);
  assert.ok(Number.isNaN(parsePrice("abc") as number));
  assert.ok(Number.isNaN(parsePrice(-1) as number));
});

test("a pharmacy's own brand and price go on its product; composition details come from the catalogue", () => {
  const doc = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, brandName: " Panadol ", price: "9.5", manufacturer: "GSK" }, live: true, now: "T" });
  assert.equal(doc.id, linkedProductId("ph1", para.id, doc.listingId));
  assert.ok(doc.listingId, "a listing gets its own id, generated when none was given");
  assert.equal(doc.name, "Panadol");
  assert.equal(doc.brandName, "Panadol");
  assert.equal(doc.genericName, "Paracetamol");
  assert.equal(doc.strength, "500mg");
  assert.equal(doc.form, "Tablet");
  assert.equal(doc.price, 9.5);
  assert.equal(doc.status, "approved");
  assert.equal(doc.requiresPrescription, false);
});

test("two listings of the same composition from the same pharmacy get distinct ids", () => {
  const a = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, brandName: "Panadol", price: 9.5 }, live: true, now: "T" });
  const b = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, brandName: "Adol", price: 8 }, live: true, now: "T" });
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.listingId, b.listingId);
});

test("no brand means it is sold under the composition name", () => {
  const doc = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, price: 7 }, live: false, now: "T" });
  assert.equal(doc.name, "Paracetamol");
  assert.equal(doc.brandName, null);
  assert.equal(doc.status, "pending_approval");
});

test("re-saving keeps the pharmacy's brand, price and in-stock toggle unless new ones are given", () => {
  const first = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, brandName: "Panadol", price: 9.5 }, live: true, now: "T1" });
  const out = { ...first, inStock: false };
  const again = buildLinkedProduct({ pharmacyId: "ph1", cat: para, prev: out, item: { catalogId: para.id }, live: true, now: "T2" });
  assert.equal(again.brandName, "Panadol");
  assert.equal(again.price, 9.5);
  assert.equal(again.inStock, false);
  assert.equal(again.createdAt, "T1");
  const repriced = buildLinkedProduct({ pharmacyId: "ph1", cat: para, prev: out, item: { catalogId: para.id, price: 11, brandName: "" }, live: true, now: "T3" });
  assert.equal(repriced.price, 11);
  assert.equal(repriced.name, "Paracetamol", "clearing the brand falls back to the composition");
});

test("the admin renaming the composition never overwrites a pharmacy's brand or price", () => {
  const first = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, brandName: "Panadol", price: 9.5 }, live: true, now: "T1" });
  const renamed: CatalogMedicine = { ...para, name: "Acetaminophen" };
  const doc = buildLinkedProduct({ pharmacyId: "ph1", cat: renamed, prev: first, item: { catalogId: para.id }, live: true, now: "T2" });
  assert.equal(doc.name, "Panadol");
  assert.equal(doc.price, 9.5);
  assert.equal(doc.genericName, "Acetaminophen");
});

test("a selection is rejected before anything is saved when a new item has no price", () => {
  const byId = new Map([[para.id, para], [amox.id, amox]]);
  // Keyed by listingId now — an item referencing "lst1" is an existing,
  // already-priced listing; one with no listingId at all is a brand-new one.
  const existing = new Map([["lst1", { listingId: "lst1", catalogId: para.id, price: 8 }]]);
  const plan = planSelection(
    [{ catalogId: para.id, listingId: "lst1" }, { catalogId: amox.id }, { catalogId: "ghost", price: 3 }],
    byId,
    existing
  );
  assert.deepEqual(plan.missingPrice, [amox.id], "an existing, already-priced listing may omit the price; a new one may not");
  assert.deepEqual(plan.unknown, ["ghost"]);
  assert.deepEqual(plan.wanted.map((i) => i.catalogId), [para.id, amox.id]);
});

test("two new listings of the same composition are both kept, not deduped", () => {
  const byId = new Map([[para.id, para]]);
  const plan = planSelection(
    [{ catalogId: para.id, brandName: "Panadol", price: 9.5 }, { catalogId: para.id, brandName: "Adol", price: 8 }],
    byId,
    new Map()
  );
  assert.equal(plan.wanted.length, 2, "same catalogId, two distinct new listings — neither overwrites the other");
  assert.deepEqual(plan.missingPrice, []);
});

test("a listing not referenced by its listingId is dropped from the kept set (the caller deletes it)", () => {
  const byId = new Map([[para.id, para]]);
  const existing = new Map([
    ["lst1", { listingId: "lst1", catalogId: para.id, price: 8 }],
    ["lst2", { listingId: "lst2", catalogId: para.id, price: 9 }],
  ]);
  const plan = planSelection([{ catalogId: para.id, listingId: "lst1" }], byId, existing);
  assert.deepEqual(plan.wanted.map((i) => i.listingId), ["lst1"], "lst2 wasn't sent back, so it's not in the kept set");
});

test("invalid prices are reported, and a zero price is allowed", () => {
  const byId = new Map([[para.id, para], [amox.id, amox]]);
  const plan = planSelection([{ catalogId: para.id, price: "abc" }, { catalogId: amox.id, price: 0 }], byId, new Map());
  assert.deepEqual(plan.invalidPrice, [para.id]);
  assert.deepEqual(plan.missingPrice, []);
});

import { catalogKeyCandidates, matchCatalogByTerms } from "./catalogCore";

test("a product's catalogue keys: its generic name first, then the brand's composition, then its own name", () => {
  assert.deepEqual(catalogKeyCandidates({ name: "Panadol", genericName: "Paracetamol", strength: "500mg" }), ["paracetamol 500mg", "panadol 500mg"]);
  assert.deepEqual(catalogKeyCandidates({ name: "Panadol 500mg" }), ["paracetamol 500mg", "panadol 500mg"]);
  assert.deepEqual(catalogKeyCandidates({ name: "Amoxicillin", strength: "250mg" }), ["amoxicillin 250mg"]);
});

test("a combination brand is not mapped to a composition", () => {
  const keys = catalogKeyCandidates({ name: "Combiflam 400mg" });
  assert.deepEqual(keys, ["combiflam 400mg"]);
});

test("a product with no strength produces strength-less keys, never a guess", () => {
  assert.deepEqual(catalogKeyCandidates({ name: "Zyrtec" }), ["cetirizine", "zyrtec"]);
});

test("suggestion terms match compositions by whole name or leading word, not substrings", () => {
  const cat = [
    buildCatalogMedicine({ name: "Paracetamol", strength: "500mg" }),
    buildCatalogMedicine({ name: "Paracetamol", strength: "650mg" }),
    buildCatalogMedicine({ name: "Amoxicillin + Clavulanate", strength: "625mg" }),
    buildCatalogMedicine({ name: "Acetaminophen", strength: "500mg" }),
  ];
  assert.deepEqual(matchCatalogByTerms(cat, ["paracetamol"]).map((m) => m.key), ["paracetamol 500mg", "paracetamol 650mg"]);
  assert.deepEqual(matchCatalogByTerms(cat, ["paracetamol"], 1).map((m) => m.key), ["paracetamol 500mg"]);
  assert.deepEqual(matchCatalogByTerms(cat, ["amoxicillin"]).map((m) => m.name), ["Amoxicillin + Clavulanate"]);
  assert.deepEqual(matchCatalogByTerms(cat, ["acetamin"]), [], "a fragment of a word is not a match");
  assert.deepEqual(matchCatalogByTerms(cat, ["pa", "  "]), [], "too-short terms are ignored");
});

import { packsNeeded, packSizeOf, cleanPackSize } from "./catalogCore";

test("pack sizes: '10', 10 and '10 Tablets' all mean ten units; blanks and words do not", () => {
  assert.equal(packSizeOf("10"), 10);
  assert.equal(packSizeOf(10), 10);
  assert.equal(packSizeOf("15 Tablets"), 15);
  assert.equal(packSizeOf("Strip"), null);
  assert.equal(packSizeOf(""), null);
  assert.equal(packSizeOf(0), null);
  assert.equal(cleanPackSize("  20 Capsules "), "20 Capsules");
  assert.equal(cleanPackSize(10), "10");
  assert.equal(cleanPackSize("   "), null);
});

test("a prescription becomes whole packs of the chosen brand's pack size", () => {
  assert.equal(packsNeeded(10, "10 Tablets"), 1);
  assert.equal(packsNeeded(11, "10"), 2);
  assert.equal(packsNeeded(30, "15 Tablets"), 2);
  assert.equal(packsNeeded(10, null), 1, "no pack size recorded -> one pack");
  assert.equal(packsNeeded(undefined, "10"), 1);
  assert.equal(packsNeeded(0, "10"), 1);
});

test("a pharmacy's pack size is kept on its product and survives a re-save", () => {
  const first = buildLinkedProduct({ pharmacyId: "ph1", cat: para, item: { catalogId: para.id, price: 9, numberOfTablets: "10 Tablets" }, live: true, now: "T1" });
  assert.equal(first.numberOfTablets, "10 Tablets");
  const again = buildLinkedProduct({ pharmacyId: "ph1", cat: para, prev: first, item: { catalogId: para.id }, live: true, now: "T2" });
  assert.equal(again.numberOfTablets, "10 Tablets");
  const changed = buildLinkedProduct({ pharmacyId: "ph1", cat: para, prev: first, item: { catalogId: para.id, numberOfTablets: 20 }, live: true, now: "T3" });
  assert.equal(changed.numberOfTablets, "20");
});

test("an unreadable pack size is reported before anything is saved", () => {
  const byId = new Map([[para.id, para]]);
  const plan = planSelection([{ catalogId: para.id, price: 5, numberOfTablets: "strip" }], byId, new Map());
  assert.deepEqual(plan.invalidPack, [para.id]);
});
