import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeStockRows } from "./stockFileReader";

test("trims, drops blanks and junk, and de-duplicates by name + strength", () => {
  const rows = shapeStockRows({
    medicines: [
      { name: "  Paracetamol ", strength: "500 mg", form: "Tablet" },
      { name: "paracetamol", strength: "500mg" },          // duplicate once case/spacing ignored
      { name: "Paracetamol", strength: "650mg" },          // different strength is kept
      { name: "", strength: "5mg" },
      { name: "X" },
      { name: 42 },
      null,
    ],
  });
  assert.deepEqual(rows.map((r) => `${r.name}|${r.strength}`), ["Paracetamol|500 mg", "Paracetamol|650mg"]);
});

test("garbage input gives no rows instead of throwing", () => {
  assert.deepEqual(shapeStockRows(null), []);
  assert.deepEqual(shapeStockRows({ medicines: "nope" }), []);
});

test("caps the number of rows", () => {
  const medicines = Array.from({ length: 50 }, (_, i) => ({ name: `Drug ${i}` }));
  assert.equal(shapeStockRows({ medicines }, 10).length, 10);
});

test("keeps a valid price and drops nonsense prices", () => {
  const rows = shapeStockRows({
    medicines: [
      { name: "Panadol", strength: "500mg", price: 12.5 },
      { name: "Brufen", price: -3 },
      { name: "Augmentin", price: "12" },
      { name: "Zyrtec" },
    ],
  });
  assert.deepEqual(rows.map((r) => r.price), [12.5, null, null, null]);
});
