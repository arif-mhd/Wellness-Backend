import type { UploadRow } from "./catalogMatching";

export const STOCK_FILE_MIME = new Set(["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"]);

export class StockReadError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

const STOCK_SCHEMA = {
  type: "OBJECT",
  properties: {
    medicines: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING", description: "Medicine name without the strength" },
          strength: { type: "STRING", description: "e.g. 500mg, 10mg/5ml, 1%. Empty if none." },
          form: { type: "STRING", description: "Tablet, Capsule, Syrup, Cream, Injection... Empty if none." },
          packSize: { type: "STRING", description: "Units per pack as written, e.g. 10 Tablets. Omit if not shown." },
          price: { type: "NUMBER", description: "The pharmacy's selling price for one pack, as a plain number. Omit if not shown." },
        },
        required: ["name"],
      },
    },
  },
  required: ["medicines"],
};

const PROMPT =
  "This document is a pharmacy's stock or price list. List every distinct medicine in it. " +
  "For each give the medicine name (without strength), strength and dosage form when stated. " +
  "Give the selling price for one pack when the list shows one. " +
  "Ignore quantities, batch numbers, headers, totals and anything that is not a medicine. " +
  "Do not invent medicines or strengths that are not written in the document.";

// Cleans whatever the model returned: trims, drops blanks and obvious junk,
// removes duplicates (same name + strength). Pure, so it can be tested.
export function shapeStockRows(parsed: any, max = 5000): UploadRow[] {
  const list = Array.isArray(parsed?.medicines) ? parsed.medicines : [];
  const seen = new Set<string>();
  const rows: UploadRow[] = [];
  for (const m of list) {
    const name = typeof m?.name === "string" ? m.name.replace(/\s+/g, " ").trim() : "";
    if (name.length < 2 || name.length > 120) continue;
    const strength = typeof m?.strength === "string" && m.strength.trim() ? m.strength.trim() : null;
    const form = typeof m?.form === "string" && m.form.trim() ? m.form.trim() : null;
    const packSize = typeof m?.packSize === "string" && m.packSize.trim() ? m.packSize.trim() : null;
    const price = typeof m?.price === "number" && Number.isFinite(m.price) && m.price >= 0 ? m.price : null;
    const key = `${name.toLowerCase()}|${(strength ?? "").toLowerCase().replace(/\s+/g, "")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ name, strength, form, price, packSize });
    if (rows.length >= max) break;
  }
  return rows;
}

/** Reads a stock list (PDF or photo) with Gemini. Spreadsheets are parsed in the browser instead. */
export async function extractStockRows(file: Buffer, mimeType: string): Promise<UploadRow[]> {
  const apiKey = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    console.error("[read-stock-file] GEMINI_API_KEY is not set");
    throw new StockReadError("Reading files is not configured. Please upload an Excel or CSV file instead.", 500);
  }
  const body = JSON.stringify({
    contents: [{ parts: [
      { text: PROMPT },
      { inlineData: { mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType, data: file.toString("base64") } },
    ] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: STOCK_SCHEMA, temperature: 0 },
  });

  let text: string | null = null;
  for (const model of ["gemini-3.5-flash", "gemini-2.5-flash", "gemini-2.0-flash"]) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = (await r.json()) as any;
      text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
      if (!text) throw new Error("empty response");
      break;
    } catch (err: any) {
      console.warn(`[read-stock-file] ${model} failed:`, err?.message);
    }
  }
  if (!text) throw new StockReadError("Couldn't read that file right now. Please try again or upload Excel/CSV.", 502);

  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed: any = null;
  try { parsed = JSON.parse(trimmed); } catch { /* fall through */ }
  if (!parsed) throw new StockReadError("Couldn't make sense of that file. Please try again or upload Excel/CSV.", 502);
  return shapeStockRows(parsed);
}
