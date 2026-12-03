import { test } from "node:test";
import assert from "node:assert/strict";
import { routeCart, medicineKey, StockOffer } from "./pharmacyRouting";
import { DEMO_LOCATIONS, haversineKm } from "./geo";
import type { LatLng } from "./geo";

const marina = DEMO_LOCATIONS.marina;
const deira = DEMO_LOCATIONS.deira;

// Pharmacies placed at known spots relative to Marina: near ~1 km, mid =
// Jumeirah (inside the 30 km ring), far = Deira (~27 km), faraway = well
// outside the widest ring.
const locations = new Map<string, LatLng>([
  ["near", { lat: marina.lat + 0.008, lng: marina.lng }],
  ["mid", DEMO_LOCATIONS.jumeirah],
  ["far", deira],
  ["faraway", { lat: 26.5, lng: 56.5 }],
]);

const offer = (pharmacyId: string, productId = `${pharmacyId}-p`): StockOffer => ({ pharmacyId, productId });

test("haversine sanity check: Marina to Deira is roughly 27 km", () => {
  const d = haversineKm(marina, deira);
  assert.ok(d > 25 && d < 29, `got ${d}`);
});

test("picks the nearest pharmacy that stocks the item", () => {
  const r = routeCart({
    lines: [{ catalogId: "m1", quantity: 2 }],
    stock: new Map([["m1", [offer("far"), offer("near"), offer("mid")]]]),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.equal(r.outOfStock.length, 0);
  assert.equal(r.packages.length, 1);
  assert.equal(r.packages[0].pharmacyId, "near");
  assert.equal(r.packages[0].lines[0].productId, "near-p");
  assert.equal(r.packages[0].lines[0].quantity, 2);
});

test("falls back to a farther pharmacy when the near one has no stock", () => {
  const r = routeCart({
    lines: [{ catalogId: "m1", quantity: 1 }],
    stock: new Map([["m1", [offer("far"), offer("mid")]]]),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.equal(r.packages[0].pharmacyId, "mid");
});

test("reports out of stock when no pharmacy within range holds it", () => {
  const r = routeCart({
    lines: [{ catalogId: "m1", quantity: 1 }],
    stock: new Map([["m1", [offer("faraway")]]]),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.deepEqual(r.outOfStock, ["m1"]);
  assert.equal(r.packages.length, 0);
});

test("reports out of stock when nobody stocks the item at all", () => {
  const r = routeCart({
    lines: [{ catalogId: "ghost", quantity: 1 }],
    stock: new Map(),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.deepEqual(r.outOfStock, ["ghost"]);
});

test("a pharmacy with no coordinates is never treated as nearby", () => {
  const r = routeCart({
    lines: [{ catalogId: "m1", quantity: 1 }],
    stock: new Map([["m1", [offer("nowhere")]]]),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.deepEqual(r.outOfStock, ["m1"]);
});

test("same medicine routes to different pharmacies for different patients", () => {
  const stock = new Map([["m1", [offer("near"), offer("far")]]]);
  const fromMarina = routeCart({ lines: [{ catalogId: "m1", quantity: 1 }], stock, pharmacyLocations: locations, patient: marina });
  const fromDeira = routeCart({ lines: [{ catalogId: "m1", quantity: 1 }], stock, pharmacyLocations: locations, patient: deira });
  assert.equal(fromMarina.packages[0].pharmacyId, "near");
  assert.equal(fromDeira.packages[0].pharmacyId, "far");
});

test("keeps the whole cart in one package when one pharmacy holds everything and is no farther than a split needs", () => {
  const r = routeCart({
    lines: [{ catalogId: "a", quantity: 1 }, { catalogId: "b", quantity: 1 }],
    stock: new Map([
      ["a", [offer("near", "near-a"), offer("mid", "mid-a")]],
      ["b", [offer("mid", "mid-b")]],
    ]),
    pharmacyLocations: locations,
    patient: marina,
  });
  // Splitting would need "mid" anyway, so one package from "mid" wins.
  assert.equal(r.packages.length, 1);
  assert.equal(r.packages[0].pharmacyId, "mid");
  assert.equal(r.packages[0].lines.length, 2);
});

test("splits the cart when the only single-pharmacy option is farther than the split", () => {
  const r = routeCart({
    lines: [{ catalogId: "a", quantity: 1 }, { catalogId: "b", quantity: 1 }],
    stock: new Map([
      ["a", [offer("near", "near-a"), offer("far", "far-a")]],
      ["b", [offer("mid", "mid-b"), offer("far", "far-b")]],
    ]),
    pharmacyLocations: locations,
    patient: marina,
  });
  // "far" holds both but is farther than the split's worst leg ("mid").
  assert.deepEqual(r.packages.map((p) => p.pharmacyId), ["near", "mid"]);
});

test("a cart with one orderable and one unavailable item returns both outcomes", () => {
  const r = routeCart({
    lines: [{ catalogId: "a", quantity: 1 }, { catalogId: "gone", quantity: 1 }],
    stock: new Map([["a", [offer("near")]]]),
    pharmacyLocations: locations,
    patient: marina,
  });
  assert.equal(r.packages.length, 1);
  assert.deepEqual(r.outOfStock, ["gone"]);
});

test("medicineKey ignores case, spacing and punctuation but respects strength", () => {
  assert.equal(medicineKey("Paracetamol", "500 mg"), medicineKey("PARACETAMOL  500mg"));
  assert.notEqual(medicineKey("Paracetamol", "500mg"), medicineKey("Paracetamol", "650mg"));
  assert.equal(medicineKey("Amoxicillin 250mg", "250mg"), medicineKey("amoxicillin", "250mg"));
});

test("medicineKey respects form when given, and stays backward-compatible when it's omitted", () => {
  assert.notEqual(
    medicineKey("Paracetamol", "500mg", "Tablet"),
    medicineKey("Paracetamol", "500mg", "Sustained-Release Tablet"),
    "two forms of the same composition+strength are different catalogue items"
  );
  assert.equal(medicineKey("Paracetamol", "500mg"), medicineKey("Paracetamol", "500mg", undefined));
  assert.equal(medicineKey("Paracetamol", "500mg", "Tablet"), medicineKey("PARACETAMOL", "500 MG", "tablet"));
});
