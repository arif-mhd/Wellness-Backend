import { Router, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { medicineRequestsContainer } from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import {
  listCatalog,
  setPharmacySelection,
  getPharmacySelection,
  createMedicineRequest,
  SelectionError,
} from "../services/centralCatalogue";
import { genericsForBrand } from "../utils/medicineBrands";
import { matchRowsToCatalog, UploadRow } from "../utils/catalogMatching";
import { extractStockRows, StockReadError, STOCK_FILE_MIME } from "../utils/stockFileReader";
import multer from "multer";
import rateLimit from "express-rate-limit";

const router = Router();
router.use(requireRole("pharmacy"));

const fail = (res: Response, err: unknown, label: string) => {
  if (err instanceof SelectionError) {
    res.status(400).json({ error: err.message, code: err.code, catalogIds: err.catalogIds });
    return;
  }
  console.error(label, err);
  res.status(500).json({ error: "Internal server error" });
};

// GET /api/pharmacy/inventory/catalogue — the whole central list (compositions,
// no brands) with this pharmacy's own listings of each. A composition can now
// have more than one listing (several brands/prices from this same pharmacy).
router.get("/catalogue", async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const [catalog, selection] = await Promise.all([listCatalog(), getPharmacySelection(pharmacyId)]);
    res.json({
      medicines: catalog.map((m) => {
        const mine = selection.get(m.id) ?? [];
        return {
          id: m.id, name: m.name, strength: m.strength, form: m.form, category: m.category,
          requiresPrescription: m.requiresPrescription, selected: mine.length > 0,
          listings: mine.map((p) => ({
            listingId: p.listingId ?? null,
            brandName: p.brandName ?? null,
            manufacturer: p.manufacturer ?? null,
            numberOfTablets: p.numberOfTablets ?? null,
            price: typeof p.price === "number" ? p.price : null,
            inStock: p.inStock !== false,
          })),
        };
      }),
    });
  } catch (err) { fail(res, err, "Inventory catalogue error:"); }
});

// PUT /api/pharmacy/inventory/selection — body { items: [{ catalogId, listingId?, brandName?, price, manufacturer?, numberOfTablets? }] }.
// `numberOfTablets` is the pack size ("10 Tablets" or 10); prescriptions are converted into whole packs from it.
// The list is the complete set of listings: several items may share a
// `catalogId` now (several brand listings of one composition) — one without a
// `listingId` is a new listing, one with it updates that specific row, and any
// existing listing whose `listingId` isn't sent is removed. Each listing needs
// the pharmacy's own price (brand is optional: empty means sold under the
// composition name). Nothing is saved if any price is missing -> 400 PRICE_REQUIRED
// with the offending rows (by `listingId`, or by `catalogId` for a new, unsaved one).
router.put("/selection", async (req: SessionRequest, res: Response) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.some((i) => !i || typeof i.catalogId !== "string")) {
      res.status(400).json({ error: "items must be an array of { catalogId, brandName?, price }." });
      return;
    }
    const result = await setPharmacySelection(req.session!.getUserId(), items);
    res.json({ status: "OK", ...result });
  } catch (err) { fail(res, err, "Inventory selection error:"); }
});

// POST /api/pharmacy/inventory/read-stock-file — multipart "file" (PDF or photo).
// Reads the medicines out of a document with Gemini; spreadsheets (Excel/CSV)
// are parsed in the browser and go straight to /match. Returns rows only —
// nothing is saved.
const stockUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const readLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `stock-read:${req.session?.getUserId?.() ?? req.ip}`,
  message: { error: "Too many uploads. Please try again later." },
});
router.post("/read-stock-file", readLimiter, stockUpload.single("file"), async (req: SessionRequest, res: Response) => {
  try {
    const file = (req as any).file as { buffer: Buffer; mimetype: string } | undefined;
    if (!file) { res.status(400).json({ error: "Attach a file." }); return; }
    if (!STOCK_FILE_MIME.has(file.mimetype)) {
      res.status(400).json({ error: "Upload a PDF or a photo here; Excel and CSV files are read directly." });
      return;
    }
    const rows = await extractStockRows(file.buffer, file.mimetype);
    if (!rows.length) { res.status(422).json({ error: "No medicines found in that file." }); return; }
    res.json({ rows });
  } catch (err) {
    if (err instanceof StockReadError) { res.status(err.status).json({ error: err.message }); return; }
    fail(res, err, "Read stock file error:");
  }
});

// POST /api/pharmacy/inventory/match — body { rows: [{name, strength?, form?}] }
// Takes rows already read from the uploaded file and says which catalogue
// items they correspond to. Nothing is saved: the pharmacy reviews the ticks
// first, then saves with PUT /selection.
router.post("/match", async (req: SessionRequest, res: Response) => {
  try {
    const rows: UploadRow[] = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!rows.length) { res.status(400).json({ error: "rows must be a non-empty array." }); return; }
    if (rows.length > 5000) { res.status(400).json({ error: "At most 5000 rows per upload." }); return; }
    const catalog = await listCatalog();
    const results = matchRowsToCatalog(rows, catalog, genericsForBrand);
    res.json({
      matched: results.filter((r) => r.match !== "none"),
      unmatched: results.filter((r) => r.match === "none").map((r) => r.row),
    });
  } catch (err) { fail(res, err, "Inventory match error:"); }
});

// POST /api/pharmacy/inventory/requests — body { items: [{name, price, strength?, form?, category?, requiresPrescription?, note?}] }
// `name` is the medicine as the pharmacy sells it (usually the brand) and
// `price` is its own price — both carry over when the admin approves.
router.post("/requests", async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) { res.status(400).json({ error: "items must be a non-empty array." }); return; }
    if (items.length > 200) { res.status(400).json({ error: "At most 200 requests at once." }); return; }
    const outcome = { created: 0, alreadyRequested: 0, alreadyInCatalogue: [] as string[], invalid: 0 };
    for (const item of items) {
      if (!item?.name || typeof item.name !== "string" || !item.name.trim()) { outcome.invalid++; continue; }
      let r;
      try {
        r = await createMedicineRequest(pharmacyId, item);
      } catch {
        outcome.invalid++; // e.g. no price
        continue;
      }
      if (r.kind === "created") outcome.created++;
      else if (r.kind === "already_requested") outcome.alreadyRequested++;
      else outcome.alreadyInCatalogue.push(r.catalogId);
    }
    res.status(201).json({ status: "OK", ...outcome });
  } catch (err) { fail(res, err, "Inventory requests error:"); }
});

// GET /api/pharmacy/inventory/requests — this pharmacy's own requests and their outcome.
router.get("/requests", async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { resources } = await medicineRequestsContainer.items
      .query(
        { query: "SELECT * FROM c WHERE c.pharmacyId = @p ORDER BY c.createdAt DESC", parameters: [{ name: "@p", value: pharmacyId }] },
        { partitionKey: pharmacyId }
      )
      .fetchAll();
    res.json({ requests: resources });
  } catch (err) { fail(res, err, "Inventory requests list error:"); }
});

export default router;
