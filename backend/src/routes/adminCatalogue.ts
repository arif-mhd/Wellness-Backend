import { Router, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { catalogMedicinesContainer, medicineRequestsContainer, pharmaciesContainer } from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import { logActivity } from "../utils/activityLogger";
import {
  buildCatalogMedicine,
  validateCatalogMedicine,
  listCatalog,
  findCatalogByKey,
  syncCatalogToProducts,
  addPharmacyCatalogItem,
  CatalogMedicine,
  SelectionError,
} from "../services/centralCatalogue";
import { medicineKey } from "../utils/pharmacyRouting";

const router = Router();
router.use(requireRole("admin"));

const fail = (res: Response, err: unknown, label: string) => {
  if (err instanceof SelectionError) { res.status(400).json({ error: err.message, code: err.code }); return; }
  console.error(label, err);
  res.status(500).json({ error: "Internal server error" });
};

// What the requesting pharmacy sells the medicine as, and at what price. The
// brand is the name it asked for unless that is just the composition itself.
function stockItemFromRequest(request: any, cat: { id: string; name: string; strength: string | null; form?: string | null }) {
  const sameAsComposition = medicineKey(request.name, request.strength, request.form) === medicineKey(cat.name, cat.strength, cat.form);
  return {
    catalogId: cat.id,
    brandName: sameAsComposition ? null : request.name,
    price: request.price,
    ...(request.numberOfTablets ? { numberOfTablets: request.numberOfTablets } : {}),
  };
}

// A request created before pharmacies priced their own stock has no price to carry over.
function requireRequestPrice(request: any, res: Response): boolean {
  if (typeof request.price === "number" && request.price >= 0) return true;
  res.status(400).json({ error: "This request has no price from the pharmacy. Ask them to send it again with their price." });
  return false;
}

// GET /api/admin/catalogue
router.get("/", async (req: SessionRequest, res: Response) => {
  try {
    res.json({ medicines: await listCatalog(req.query.includeRetired === "true") });
  } catch (err) { fail(res, err, "Catalogue list error:"); }
});

// POST /api/admin/catalogue
router.post("/", async (req: SessionRequest, res: Response) => {
  try {
    const med = buildCatalogMedicine(req.body);
    const invalid = validateCatalogMedicine(med);
    if (invalid) { res.status(400).json({ error: invalid }); return; }
    if (await findCatalogByKey(med.key)) {
      res.status(409).json({ error: "This medicine (same name and strength) is already in the catalogue." });
      return;
    }
    await catalogMedicinesContainer.items.upsert(med);
    res.status(201).json({ status: "OK", medicine: med });
  } catch (err) { fail(res, err, "Catalogue create error:"); }
});

// POST /api/admin/catalogue/import — body { medicines: [...] }. Rows already
// in the catalogue are skipped, invalid rows are reported, nothing aborts.
router.post("/import", async (req: SessionRequest, res: Response) => {
  try {
    const rows: any[] = Array.isArray(req.body?.medicines) ? req.body.medicines : [];
    if (!rows.length) { res.status(400).json({ error: "medicines must be a non-empty array." }); return; }
    if (rows.length > 2000) { res.status(400).json({ error: "At most 2000 rows per import." }); return; }
    let created = 0;
    let skipped = 0;
    const invalid: { row: number; error: string }[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const med = buildCatalogMedicine(rows[i]);
      const err = validateCatalogMedicine(med);
      if (err) { invalid.push({ row: i + 1, error: err }); continue; }
      if (seen.has(med.key) || (await findCatalogByKey(med.key))) { skipped++; continue; }
      seen.add(med.key);
      await catalogMedicinesContainer.items.upsert(med);
      created++;
    }
    res.json({ status: "OK", created, skipped, invalid });
  } catch (err) { fail(res, err, "Catalogue import error:"); }
});

// ─── Requests from pharmacies (declared before "/:id" so the path is not shadowed)

// GET /api/admin/catalogue/requests/list?status=pending
router.get("/requests/list", async (req: SessionRequest, res: Response) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : "pending";
    const { resources } = await medicineRequestsContainer.items
      .query({ query: "SELECT * FROM c WHERE c.status = @s ORDER BY c.createdAt DESC", parameters: [{ name: "@s", value: status }] })
      .fetchAll();
    const ids = [...new Set((resources as any[]).map((r) => r.pharmacyId))];
    const names: Record<string, string> = {};
    if (ids.length) {
      const { resources: pharmacies } = await pharmaciesContainer.items
        .query({ query: "SELECT c.id, c.pharmacyName FROM c WHERE ARRAY_CONTAINS(@ids, c.id)", parameters: [{ name: "@ids", value: ids }] })
        .fetchAll();
      for (const p of pharmacies as any[]) names[p.id] = p.pharmacyName;
    }
    res.json({ requests: (resources as any[]).map((r) => ({ ...r, pharmacyName: names[r.pharmacyId] ?? null })) });
  } catch (err) { fail(res, err, "Medicine requests list error:"); }
});

async function loadPendingRequest(pharmacyId: string, id: string) {
  const { resource } = await medicineRequestsContainer.item(id, pharmacyId).read();
  return resource && resource.status === "pending" ? resource : null;
}

const finish = async (request: any, patch: object) =>
  medicineRequestsContainer.items.upsert({ ...request, ...patch, resolvedAt: new Date().toISOString() });

// POST .../requests/:pharmacyId/:id/approve — adds the composition to the
// catalogue and stocks it for the requesting pharmacy under the brand and at
// the price that pharmacy gave. Body may correct `name` (the composition: the
// request usually carries a brand), `strength`, `form`, `category`, `requiresPrescription`.
router.post("/requests/:pharmacyId/:id/approve", async (req: SessionRequest, res: Response) => {
  try {
    const request = await loadPendingRequest(req.params.pharmacyId, req.params.id);
    if (!request) { res.status(404).json({ error: "Pending request not found" }); return; }
    const med = buildCatalogMedicine({
      name: request.name,
      strength: request.strength,
      form: request.form,
      category: request.category,
      requiresPrescription: request.requiresPrescription,
      ...req.body, // the admin corrects the composition name and details as needed
    });
    const invalid = validateCatalogMedicine(med);
    if (invalid) { res.status(400).json({ error: invalid }); return; }
    if (await findCatalogByKey(med.key)) {
      res.status(409).json({ error: "Already in the catalogue - use merge instead." });
      return;
    }
    if (!requireRequestPrice(request, res)) return;
    await catalogMedicinesContainer.items.upsert(med);
    await addPharmacyCatalogItem(request.pharmacyId, stockItemFromRequest(request, med));
    await finish(request, { status: "approved", resolvedCatalogId: med.id, adminNote: req.body?.adminNote ?? null });
    logActivity({ source: "admin", action: "Medicine Request Approved", details: med.name, performedBy: "Admin", performedById: req.session!.getUserId(), entityType: "catalogMedicine", entityId: med.id });
    res.json({ status: "OK", medicine: med });
  } catch (err) { fail(res, err, "Medicine request approve error:"); }
});

// POST .../requests/:pharmacyId/:id/merge — body { catalogId }
router.post("/requests/:pharmacyId/:id/merge", async (req: SessionRequest, res: Response) => {
  try {
    const request = await loadPendingRequest(req.params.pharmacyId, req.params.id);
    if (!request) { res.status(404).json({ error: "Pending request not found" }); return; }
    const catalogId = req.body?.catalogId;
    const { resource: cat } = typeof catalogId === "string"
      ? await catalogMedicinesContainer.item(catalogId, catalogId).read()
      : { resource: undefined };
    if (!cat || cat.status !== "active") { res.status(400).json({ error: "catalogId must be an active catalogue item." }); return; }
    if (!requireRequestPrice(request, res)) return;
    await addPharmacyCatalogItem(request.pharmacyId, stockItemFromRequest(request, cat));
    await finish(request, { status: "merged", resolvedCatalogId: catalogId, adminNote: req.body?.adminNote ?? null });
    res.json({ status: "OK", catalogId });
  } catch (err) { fail(res, err, "Medicine request merge error:"); }
});

// POST .../requests/:pharmacyId/:id/reject — body { reason }
router.post("/requests/:pharmacyId/:id/reject", async (req: SessionRequest, res: Response) => {
  try {
    const request = await loadPendingRequest(req.params.pharmacyId, req.params.id);
    if (!request) { res.status(404).json({ error: "Pending request not found" }); return; }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) { res.status(400).json({ error: "A reason is required." }); return; }
    await finish(request, { status: "rejected", adminNote: reason });
    res.json({ status: "OK" });
  } catch (err) { fail(res, err, "Medicine request reject error:"); }
});

// PUT /api/admin/catalogue/:id — composition changes propagate to every linked pharmacy row (never their brand or price).
router.put("/:id", async (req: SessionRequest, res: Response) => {
  try {
    const { resource: existing } = await catalogMedicinesContainer.item(req.params.id, req.params.id).read();
    if (!existing) { res.status(404).json({ error: "Medicine not found" }); return; }
    const med = buildCatalogMedicine(req.body, existing as CatalogMedicine);
    const invalid = validateCatalogMedicine(med);
    if (invalid) { res.status(400).json({ error: invalid }); return; }
    const clash = await findCatalogByKey(med.key);
    if (clash && clash.id !== med.id) {
      res.status(409).json({ error: "Another catalogue item already has this name and strength." });
      return;
    }
    await catalogMedicinesContainer.items.upsert(med);
    const synced = await syncCatalogToProducts(med);
    res.json({ status: "OK", medicine: med, pharmaciesUpdated: synced });
  } catch (err) { fail(res, err, "Catalogue update error:"); }
});

export default router;
