// Reads a pharmacy's stock file in the browser. CSV and Excel are parsed here;
// PDFs and photos go to the server (POST /api/pharmacy/inventory/read-stock-file).

export interface StockRow {
  name: string;
  strength?: string | null;
  form?: string | null;
  /** The pharmacy's own price, when the file has a price column. */
  price?: number | null;
  /** Units in one pack ("10 Tablets"), when the file says. */
  packSize?: string | null;
}

const STRENGTH_RE = /\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|%)/gi;

// What a pharmacy's file calls a medicine is the brand it sells it under —
// unless that is just the composition name itself, in which case there is no
// separate brand. "Panadol 500mg" for composition "Paracetamol" -> "Panadol".
export function brandFromRowName(rowName: string, compositionName: string): string {
  const clean = (t: string) => t.replace(STRENGTH_RE, " ").replace(/\s+/g, " ").trim();
  const brand = clean(rowName);
  return brand.toLowerCase() === clean(compositionName).toLowerCase() ? "" : brand;
}

// "AED 12.50", "12,50", "1,200" -> number; anything else -> null.
export function parsePriceCell(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const t = v.replace(/[^0-9.,]/g, "");
  if (!t) return null;
  // A lone comma followed by 1-2 digits is a decimal comma; otherwise commas group thousands.
  const normalised = /^\d+,\d{1,2}$/.test(t) ? t.replace(",", ".") : t.replace(/,/g, "");
  const n = Number(normalised);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export type FileKind = "spreadsheet" | "document" | "unsupported";

export function fileKind(file: { name: string; type: string }): FileKind {
  const n = file.name.toLowerCase();
  if (n.endsWith(".csv") || n.endsWith(".xlsx") || file.type === "text/csv") return "spreadsheet";
  if (n.endsWith(".pdf") || /\.(png|jpe?g|webp)$/.test(n) || file.type === "application/pdf" || file.type.startsWith("image/")) return "document";
  return "unsupported";
}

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

const NAME_HEADERS = ["name", "medicine", "medicinename", "drug", "drugname", "item", "itemname", "product", "productname", "description"];
const STRENGTH_HEADERS = ["strength", "dose", "dosage", "power"];
const FORM_HEADERS = ["form", "dosageform", "type", "presentation"];
const PACK_HEADERS = ["packsize", "pack", "unitsperpack", "tabletsperpack", "qtyperpack", "numberoftablets"];
const PRICE_HEADERS = ["price", "sellingprice", "unitprice", "rate", "mrp", "priceaed", "retailprice"];

// Turns a grid of cells (first row = headers) into medicine rows. Columns are
// found by header name; if no header looks like a name column, the first column
// is used and the header row is treated as data only when it looks like one.
export function gridToStockRows(grid: unknown[][]): StockRow[] {
  const cells = grid
    .map((r) => (r ?? []).map((c) => (c === null || c === undefined ? "" : String(c).trim())))
    .filter((r) => r.some((c) => c !== ""));
  if (cells.length === 0) return [];

  const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
  const header = cells[0].map(norm);
  const find = (names: string[]) => header.findIndex((h) => names.includes(h));
  let nameCol = find(NAME_HEADERS);
  const strengthCol = find(STRENGTH_HEADERS);
  const formCol = find(FORM_HEADERS);
  const priceCol = find(PRICE_HEADERS);
  const packCol = find(PACK_HEADERS);

  let body = cells.slice(1);
  if (nameCol < 0) {
    // No recognisable header: treat everything as data, name in the first column.
    nameCol = 0;
    body = cells;
  }

  const seen = new Set<string>();
  const rows: StockRow[] = [];
  for (const r of body) {
    const name = (r[nameCol] ?? "").replace(/\s+/g, " ").trim();
    if (name.length < 2) continue;
    const strength = strengthCol >= 0 ? r[strengthCol] || null : null;
    const form = formCol >= 0 ? r[formCol] || null : null;
    const price = priceCol >= 0 ? parsePriceCell(r[priceCol]) : null;
    const packSize = packCol >= 0 ? r[packCol] || null : null;
    const key = `${name.toLowerCase()}|${(strength ?? "").toLowerCase().replace(/\s+/g, "")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ name, strength, form, price, packSize });
  }
  return rows;
}

export async function readSpreadsheet(file: File): Promise<StockRow[]> {
  if (file.name.toLowerCase().endsWith(".xlsx")) {
    const { readSheet } = await import("read-excel-file/browser");
    return gridToStockRows((await readSheet(file)) as unknown[][]);
  }
  return gridToStockRows(parseCsv(await file.text()));
}
