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

// "AED 12.50", "12,50", "1,200", "1.200,00" -> number; anything else -> null.
// When both "." and "," appear, the one that comes last is the decimal mark and the other groups
// thousands ("1.200,00" and "1,200.00" are both 1200). A lone comma followed by 1-2 digits is a
// decimal comma ("12,50"); otherwise a comma groups thousands ("1,200").
export function parsePriceCell(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const t = v.replace(/[^0-9.,]/g, "");
  if (!t) return null;
  let normalised: string;
  if (t.includes(".") && t.includes(",")) {
    const decimal = t.lastIndexOf(".") > t.lastIndexOf(",") ? "." : ",";
    const group = decimal === "." ? "," : ".";
    normalised = t.split(group).join("").replace(decimal, ".");
  } else if (/^\d+,\d{1,2}$/.test(t)) {
    normalised = t.replace(",", ".");
  } else {
    normalised = t.replace(/,/g, "");
  }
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

// Excel in many regions saves "CSV" with semicolons (or tabs) between columns, because
// the comma is the decimal mark there. The separator is read off the header line:
// whichever of , ; or a tab appears most outside quotes (a comma if none do).
function detectDelimiter(src: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (c === "\n" || c === "\r")) { if (Object.values(counts).some((n) => n > 0)) break; }
    else if (!inQuotes && c in counts) counts[c]++;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ",";
}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(src);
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
    else if (c === delimiter) { row.push(field); field = ""; }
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
// Columns that are definitely not the medicine's name, so a header like "Item No" is never taken for it.
const OTHER_HEADERS = new Set([
  "qty", "quantity", "stock", "batch", "batchno", "batchnumber", "expiry", "expirydate", "sno", "srno", "no", "serial", "code",
  "sku", "barcode", "manufacturer", "category", "total", "amount", "discount", "vat", "tax", "unit", "units", "uom",
]);
// Whole words that mark a name column when the header isn't exactly "name" ("Product Description", "Generic Name").
// Words that make a header a number / code / count column rather than the medicine's name.
const NOT_NAME_WORDS = ["no", "number", "code", "sr", "sl", "id", "qty", "quantity", "sku", "serial", "price", "amount", "total"];
const NAME_WORDS = ["name", "medicine", "medicines", "drug", "item", "product", "description", "brand", "generic", "composition"];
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
  const strengthCol = find(STRENGTH_HEADERS);
  const formCol = find(FORM_HEADERS);
  const priceCol = find(PRICE_HEADERS);
  const packCol = find(PACK_HEADERS);
  const roleCols = new Set([strengthCol, formCol, priceCol, packCol].filter((c) => c >= 0));

  // Find the name column: an exact header first, then a header containing a name word
  // ("Product Description"). Whole words only, so a first data row such as "Brandex 5mg" is
  // never mistaken for a header.
  const headerWords = cells[0].map((h) => h.toLowerCase().split(/[^a-z]+/).filter(Boolean));
  let nameCol = find(NAME_HEADERS);
  if (nameCol < 0) {
    nameCol = headerWords.findIndex(
      (words, i) =>
        !roleCols.has(i) &&
        !OTHER_HEADERS.has(header[i]) &&
        !words.some((w) => NOT_NAME_WORDS.includes(w)) && // "Item No", "Product Code", "Qty"...
        words.some((w) => NAME_WORDS.includes(w))
    );
  }
  // A first row made of known column labels is a header even when none of them is the name.
  const looksLikeHeader = nameCol >= 0 || roleCols.size > 0 || header.some((h) => OTHER_HEADERS.has(h));

  let body: string[][];
  if (looksLikeHeader) {
    body = cells.slice(1);
    // No labelled name column: take the first column that isn't another known kind of column.
    if (nameCol < 0) nameCol = Math.max(0, header.findIndex((h, i) => !roleCols.has(i) && !OTHER_HEADERS.has(h)));
  } else {
    // No header row at all: everything is data, with the name in the first column.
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
