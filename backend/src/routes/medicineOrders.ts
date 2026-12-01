import { Router, Response } from "express";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { medicineOrdersContainer, prescriptionsContainer } from "../config/cosmos";
import { uploadBlob, generateSasUrl } from "../config/blob";
import { SessionRequest } from "supertokens-node/framework/express";
import { logActivity } from "../utils/activityLogger";
import { validateOrderItems, computeAggregateOrderStatus } from "../utils/pharmacyOrders";
import { resolveOrgId } from "../utils/orgScope";
import { routeForPatient } from "../services/centralCatalogue";
import { parseLocation } from "./centralCatalogue";
import { resolveCurrencyForOrgId, formatCurrencyText } from "../utils/currency";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// ─── POST /api/pharmacy/orders ────────────────────────────────────────────────
// Patient places a medicine order. Items are validated against real product stock.
router.post("/orders", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const { items, delivery_address, prescription_id, notes, profileId } = req.body;

    if (!items?.length || !delivery_address) {
      res.status(400).json({ error: "items and delivery_address are required" });
      return;
    }

    // If a prescription is attached, confirm it actually belongs to this patient
    // rather than trusting a client-supplied id outright.
    let prescription: any = null;
    if (prescription_id) {
      const { resources: rxMatches } = await prescriptionsContainer.items.query({
        query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @pid",
        parameters: [{ name: "@id", value: prescription_id }, { name: "@pid", value: patientId }],
      }, { partitionKey: patientId }).fetchAll();
      prescription = rxMatches[0] ?? null;
      if (!prescription) {
        res.status(400).json({ error: "Invalid prescription_id" });
        return;
      }
      if (prescription.verification_status === "rejected") {
        res.status(400).json({ error: "This prescription was not accepted by the pharmacy. Please upload a new one.", code: "PRESCRIPTION_REJECTED" });
        return;
      }
    }

    // Items picked from the central catalogue carry a catalog_id instead of a
    // product id: route each to the nearest pharmacy that has it in stock
    // (widening the search step by step) and turn them into ordinary pharmacy
    // product lines. Anything no pharmacy in range stocks is reported back as
    // out of stock and nothing is ordered.
    const orgId = await resolveOrgId(req);
    let orderLines = items;
    if (items.some((i: any) => i?.catalog_id)) {
      // A cart can mix catalogue items (routed below) with legacy per-product
      // items (e.g. added from the chat or a consultation) — those keep their
      // own product id and pharmacy and pass through untouched.
      const catalogItems = items.filter((i: any) => i?.catalog_id);
      const legacyItems = items.filter((i: any) => !i?.catalog_id);
      const patientLocation = parseLocation(req.body);
      if (!patientLocation) {
        res.status(400).json({ error: "A delivery location is required to find a nearby pharmacy.", code: "LOCATION_REQUIRED" });
        return;
      }
      if (items.some((i: any) => !(i?.quantity > 0))) {
        res.status(400).json({ error: "Every item needs a positive quantity." });
        return;
      }
      const routed = await routeForPatient(orgId, catalogItems.map((i: any) => ({ catalogId: i.catalog_id, quantity: i.quantity })), patientLocation);
      if (routed.outOfStock.length) {
        res.status(409).json({ error: "Some items are out of stock near you.", code: "OUT_OF_STOCK", outOfStock: routed.outOfStock });
        return;
      }
      orderLines = [
        ...routed.packages.flatMap((p) => p.lines.map((l) => ({ medicine_id: l.productId, quantity: l.quantity }))),
        ...legacyItems,
      ];
    }

    // Validate each item and calculate total
    const validation = await validateOrderItems(orderLines, orgId);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error });
      return;
    }
    const { items: validatedItems, total_amount } = validation;

    // Prescription-only items are decided from the real product flag, never
    // the client's cart: they need an uploaded prescription, and the
    // pharmacy that stocks them reviews it before anything is dispensed.
    // Every item that pharmacy holds in this order waits with them, so one
    // delivery never leaves half-reviewed. Other pharmacies' items in the
    // same order proceed as normal.
    const rxPharmacyIds = new Set(validatedItems.filter(i => i.requires_prescription).map(i => i.pharmacyId));
    if (rxPharmacyIds.size && !prescription) {
      res.status(400).json({ error: "A prescription is required for one or more items in this order.", code: "PRESCRIPTION_REQUIRED" });
      return;
    }
    const orderItems = validatedItems.map(i =>
      rxPharmacyIds.has(i.pharmacyId) ? { ...i, status: "prescription_review" as const } : i
    );
    const prescriptionReview: Record<string, { status: "pending"; reason: null; reviewedAt: null }> = {};
    rxPharmacyIds.forEach(pid => { prescriptionReview[pid] = { status: "pending", reason: null, reviewedAt: null }; });

    const now = new Date().toISOString();
    const order = {
      id:               uuidv4(),
      patientId,
      patient_id:       patientId,
      profileId:        profileId ?? patientId,
      items:            orderItems,
      delivery_address,
      prescription_id:  prescription_id ?? null,
      // Per-pharmacy review of the uploaded prescription — only pharmacies
      // holding a prescription-only item appear here.
      prescriptionReview,
      notes:            notes ?? null,
      status:           computeAggregateOrderStatus(orderItems),
      total_amount,
      payment_status:   "paid",   // payment is mocked
      payment_method:   "mock",
      source:           "shop" as const,
      appointmentId:    null,
      clinicId:         null,
      createdAt:        now,
      updatedAt:        now,
    };

    await medicineOrdersContainer.items.upsert(order);

    const itemNames = validatedItems.map(i => i.name).join(", ");
    const orderCurrency = await resolveCurrencyForOrgId(await resolveOrgId(req));
    logActivity({
      source: "patient",
      action: "Medicine Order Placed",
      details: `Order ${formatCurrencyText(total_amount, orderCurrency)} — ${itemNames}`,
      performedBy: "Patient",
      performedById: patientId,
      entityType: "medicineOrder",
      entityId: order.id,
    });

    res.status(201).json({ status: "OK", order });
  } catch (err) {
    console.error("Create order error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/my-orders ──────────────────────────────────────────────
// Named "my-orders" rather than "orders" — pharmacy.ts's staff-only "/orders"
// route (requireRole("pharmacy")) is mounted before this router at the same
// /api/pharmacy base, so a patient-scoped "/orders" here would be permanently
// shadowed and unreachable. See index.ts's mount order for both routers.
router.get("/my-orders", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const profileId = typeof req.query.profileId === "string" ? req.query.profileId : null;

    let query = "SELECT * FROM c WHERE c.patientId = @pid";
    const parameters = [{ name: "@pid", value: patientId }];
    if (profileId) {
      query += " AND c.profileId = @profileId";
      parameters.push({ name: "@profileId", value: profileId });
    }
    query += " ORDER BY c.createdAt DESC";

    const { resources } = await medicineOrdersContainer.items.query({
      query, parameters,
    }, { partitionKey: patientId }).fetchAll();
    res.json(resources);
  } catch (err) {
    console.error("Get orders error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/orders/:orderId ───────────────────────────────────────
router.get("/orders/:orderId", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const { orderId } = req.params;
    const { resources } = await medicineOrdersContainer.items.query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @pid",
      parameters: [{ name: "@id", value: orderId }, { name: "@pid", value: patientId }],
    }, { partitionKey: patientId }).fetchAll();
    if (!resources.length) { res.status(404).json({ error: "Order not found" }); return; }
    res.json(resources[0]);
  } catch (err) {
    console.error("Get order error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── PATCH /api/pharmacy/orders/:orderId/cancel ───────────────────────────────
router.patch("/orders/:orderId/cancel", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const { orderId } = req.params;
    const { resources } = await medicineOrdersContainer.items.query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @pid",
      parameters: [{ name: "@id", value: orderId }, { name: "@pid", value: patientId }],
    }, { partitionKey: patientId }).fetchAll();
    if (!resources.length) { res.status(404).json({ error: "Order not found" }); return; }
    const order = resources[0];
    // Cancellable until anything has shipped — including while a pharmacy is
    // still reviewing the prescription.
    const liveItems = (order.items ?? []).filter((i: any) => i.status !== "cancelled");
    const cancellable = liveItems.length > 0 && liveItems.every((i: any) => i.status === "confirmed" || i.status === "prescription_review");
    if (!cancellable) {
      res.status(400).json({ error: "Only orders that haven't shipped yet can be cancelled" });
      return;
    }
    // Cancelling the whole order cancels every pharmacy's items in it —
    // status lives per item now, so the top-level field has to be recomputed
    // rather than just overwritten (it'll always resolve to "cancelled"
    // here since every item agrees, but goes through the same helper every
    // other write uses rather than assuming that outcome).
    const cancelledItems = (order.items ?? []).map((i: any) => ({ ...i, status: "cancelled" }));
    if (order.prescriptionReview) {
      for (const pid of Object.keys(order.prescriptionReview)) {
        if (order.prescriptionReview[pid]?.status === "pending") order.prescriptionReview[pid] = { ...order.prescriptionReview[pid], status: "cancelled" };
      }
    }
    const updated = { ...order, items: cancelledItems, status: computeAggregateOrderStatus(cancelledItems), updatedAt: new Date().toISOString() };
    await medicineOrdersContainer.items.upsert(updated);
    res.json(updated);
  } catch (err) {
    console.error("Cancel order error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/prescriptions/upload ─────────────────────────────────
// Patient uploads a prescription image (JPG/PNG). Stores it in blob storage
// and returns the URL — a separate step from creating the prescription record
// below, mirroring the pharmacy product-image upload pattern.
router.post(
  "/prescriptions/upload",
  requireRole("patient"),
  upload.single("file"),
  async (req: SessionRequest, res: Response) => {
    try {
      const patientId = req.session!.getUserId();
      if (!req.file) {
        res.status(400).json({ error: "file is required" });
        return;
      }

      const ext = req.file.mimetype.split("/")[1] ?? "jpg";
      const blobPath = `patients/${patientId}/prescriptions/${Date.now()}.${ext}`;
      await uploadBlob(blobPath, req.file.buffer, req.file.mimetype);
      const url = generateSasUrl(blobPath, 365);

      res.status(201).json({ url });
    } catch (err) {
      console.error("Upload prescription file error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
);

// ─── POST /api/pharmacy/prescriptions ────────────────────────────────────────
router.post("/prescriptions", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const { image_url, pdf_url, source, profileId } = req.body;

    if (!source) { res.status(400).json({ error: "source is required" }); return; }

    const now = new Date().toISOString();
    const prescription = {
      id:                  uuidv4(),
      patientId,
      patient_id:          patientId,
      profileId:           profileId ?? patientId,
      image_url:           image_url ?? null,
      pdf_url:             pdf_url ?? null,
      source:              source as "uploaded" | "doctor_issued",
      verification_status: "pending" as const,
      expiry_date:         null,
      createdAt:           now,
    };

    await prescriptionsContainer.items.upsert(prescription);
    res.status(201).json(prescription);
  } catch (err) {
    console.error("Create prescription error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/prescriptions ─────────────────────────────────────────
router.get("/prescriptions", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const profileId = typeof req.query.profileId === "string" ? req.query.profileId : null;

    let query = "SELECT * FROM c WHERE c.patientId = @pid";
    const parameters = [{ name: "@pid", value: patientId }];
    if (profileId) {
      query += " AND c.profileId = @profileId";
      parameters.push({ name: "@profileId", value: profileId });
    }
    query += " ORDER BY c.createdAt DESC";

    const { resources } = await prescriptionsContainer.items.query({
      query, parameters,
    }, { partitionKey: patientId }).fetchAll();
    res.json(resources);
  } catch (err) {
    console.error("Get prescriptions error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── PATCH /api/pharmacy/orders/:orderId/status ───────────────────────────────
router.patch("/orders/:orderId/status", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const patientId = req.session!.getUserId();
    const { orderId } = req.params;
    const { status } = req.body;

    const allowed = ["confirmed", "shipped", "delivered", "cancelled"];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: `status must be one of: ${allowed.join(", ")}` });
      return;
    }

    const { resources } = await medicineOrdersContainer.items.query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @pid",
      parameters: [{ name: "@id", value: orderId }, { name: "@pid", value: patientId }],
    }, { partitionKey: patientId }).fetchAll();

    if (!resources.length) { res.status(404).json({ error: "Order not found" }); return; }
    
    const order = resources[0];
    // A patient can never move their own order past the pharmacy's
    // prescription review.
    if ((order.items ?? []).some((i: any) => i.status === "prescription_review") && status !== "cancelled") {
      res.status(400).json({ error: "This order is waiting for the pharmacy to review your prescription." });
      return;
    }
    const updated = { ...order, status, updatedAt: new Date().toISOString() };
    await medicineOrdersContainer.items.upsert(updated);
    res.json(updated);
  } catch (err) {
    console.error("Update order status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
