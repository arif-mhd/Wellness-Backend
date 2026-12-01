// Small, dependency-free CSV reader for the catalogue import. Handles quoted
// fields (with commas, doubled quotes and line breaks) and a BOM.

export const CSV_TEMPLATE =
  "name,strength,form,category,price,requiresPrescription\r\n" +
  "Paracetamol,500mg,Tablet,Over the counter,8,no\r\n" +
  "Amoxicillin,500mg,Capsule,Prescription,32,yes\r\n";

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

const YES = new Set(["yes", "y", "true", "1", "required", "rx"]);

export function rowsToMedicines(rows: string[][]): { medicines: any[]; problems: string[] } {
  if (rows.length < 2) return { medicines: [], problems: ["The file needs a header row and at least one medicine."] };
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s_-]/g, ""));
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const idx = {
    name: col("name", "medicine", "medicinename"),
    strength: col("strength", "dose", "dosage"),
    form: col("form", "type"),
    category: col("category"),
    price: col("price", "priceaed", "unitprice"),
    rx: col("requiresprescription", "prescription", "rx", "prescriptionrequired"),
  };
  if (idx.name < 0 || idx.price < 0) {
    return { medicines: [], problems: ['The file needs at least "name" and "price" columns.'] };
  }
  const medicines: any[] = [];
  const problems: string[] = [];
  rows.slice(1).forEach((r, i) => {
    const get = (k: number) => (k >= 0 ? (r[k] ?? "").trim() : "");
    const name = get(idx.name);
    if (!name) { problems.push(`row ${i + 2}: no name`); return; }
    medicines.push({
      name,
      strength: get(idx.strength) || null,
      form: get(idx.form) || null,
      category: get(idx.category) || undefined,
      // A non-numeric price must stay undefined: JSON turns NaN into null and
      // the backend would read that as 0.
      price: Number.isFinite(Number(get(idx.price))) && get(idx.price) !== "" ? Number(get(idx.price)) : undefined,
      requiresPrescription: YES.has(get(idx.rx).toLowerCase()),
    });
  });
  return { medicines, problems };
}
