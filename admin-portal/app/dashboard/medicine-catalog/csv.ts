// Small, dependency-free CSV reader for the catalogue import. Handles quoted
// fields (with commas, doubled quotes and line breaks) and a BOM.

export const CSV_TEMPLATE =
  "composition,strength,form,category,requiresPrescription\r\n" +
  "Paracetamol,500mg,Tablet,Over the counter,no\r\n" +
  "Amoxicillin,500mg,Capsule,Prescription,yes\r\n";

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

const YES = new Set(["yes", "y", "true", "1", "required", "rx"]);

export function rowsToMedicines(rows: string[][]): { medicines: any[]; problems: string[] } {
  if (rows.length < 2) return { medicines: [], problems: ["The file needs a header row and at least one medicine."] };
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s_-]/g, ""));
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const idx = {
    name: col("composition", "name", "medicine", "medicinename", "genericname", "generic"),
    strength: col("strength", "dose", "dosage"),
    form: col("form", "type"),
    category: col("category"),
    rx: col("requiresprescription", "prescription", "rx", "prescriptionrequired"),
  };
  if (idx.name < 0) {
    return { medicines: [], problems: ['The file needs a "composition" (or "name") column.'] };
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
      requiresPrescription: YES.has(get(idx.rx).toLowerCase()),
    });
  });
  return { medicines, problems };
}
