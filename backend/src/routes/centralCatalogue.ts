import { Router, Request, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { resolveOrgId, resolveOrgIdFromHeader } from "../utils/orgScope";
import { DEMO_LOCATIONS, LatLng, parseLocation } from "../utils/geo";
import { listCatalog, getStockOffers, routeForPatient, availability, toPatientMedicine } from "../services/centralCatalogue";
import { routeCart, medicineKey, StockOffer } from "../utils/pharmacyRouting";
import { genericsForBrand } from "../utils/medicineBrands";
import { searchRxnorm } from "../services/rxnormService";
import { catalogMedicinesContainer } from "../config/cosmos";

const router = Router();

// Re-exported so existing imports keep working; the implementation lives in utils/geo.
export { parseLocation };

// GET /api/pharmacy/demo-locations
router.get("/demo-locations", (_req: Request, res: Response) => {
  res.json({
    locations: Object.entries(DEMO_LOCATIONS).map(([id, l]) => ({ id, label: l.label, lat: l.lat, lng: l.lng })),
  });
});

// GET /api/pharmacy/central-catalogue/status
// Whether the central catalogue has any active compositions yet. Until it does the
// patient app keeps showing the old per-pharmacy list, so existing stock doesn't
// disappear from the app before the catalogue is filled in.
router.get("/central-catalogue/status", async (_req: Request, res: Response) => {
  try {
    const { resources } = await catalogMedicinesContainer.items
      .query("SELECT TOP 1 c.id FROM c WHERE c.status = 'active'")
      .fetchAll();
    res.json({ populated: resources.length > 0 });
  } catch (err) {
    console.error("Catalogue status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/pharmacy/compositions?search=&limit=&external=true
// What a doctor searches when prescribing: catalogue COMPOSITIONS (not a
// pharmacy's brands), so a prescription is not tied to one pharmacy's stock —
// the patient's order is fulfilled by whichever nearby pharmacy has it. A brand
// typed in the search ("Panadol") finds its composition. With external=true the
// RxNorm drug dictionary is added as reference-only entries (not orderable),
// same as the prescribing search always offered.
router.get("/compositions", async (req: Request, res: Response) => {
  try {
    const { search, limit = "8", external } = req.query as Record<string, string>;
    const max = Math.min(Math.max(parseInt(limit, 10) || 8, 1), 50);
    const q = search?.trim() ?? "";
    let catalog = await listCatalog();
    if (q) {
      const key = medicineKey(q);
      const generics = genericsForBrand(q).map((g) => medicineKey(g));
      catalog = catalog.filter((m) => m.key.includes(key) || generics.some((g) => m.key.startsWith(g)));
    }
    const out: any[] = catalog.slice(0, max).map((m) => ({
      id: m.id,
      name: m.name,
      strength: m.strength,
      form: m.form,
      category: m.category,
      requires_prescription: m.requiresPrescription,
      source: "catalogue" as const,
    }));
    if ((external === "true" || external === "1") && q.length >= 3 && out.length < max) {
      const have = new Set(out.map((m) => medicineKey(m.name)));
      for (const c of await searchRxnorm(q, 10)) {
        const k = medicineKey(c.name);
        if (have.has(k)) continue;
        have.add(k);
        out.push({ id: `rxnorm-${c.rxcui}`, name: c.name, strength: null, form: null, category: null, requires_prescription: null, source: "external" as const, rxcui: c.rxcui });
        if (out.length >= max) break;
      }
    }
    res.json(out);
  } catch (err) {
    console.error("Compositions search error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/pharmacy/central-catalogue/:id?demoLocation=|lat=&lng=
router.get("/central-catalogue/:id", async (req: Request, res: Response) => {
  try {
    const { demoLocation, lat, lng } = req.query as Record<string, string>;
    const orgId = await resolveOrgIdFromHeader(typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined);
    const { resource } = await catalogMedicinesContainer.item(req.params.id, req.params.id).read();
    if (!resource || resource.status !== "active") { res.status(404).json({ error: "Medicine not found" }); return; }
    const patient = parseLocation({ location: lat && lng ? { lat: Number(lat), lng: Number(lng) } : undefined, demoLocation });
    const { stock, pharmacyLocations } = await getStockOffers(orgId, [resource.id]);
    res.json(toPatientMedicine(resource, availability(resource.id, stock, pharmacyLocations, patient)));
  } catch (err) {
    console.error("Central catalogue item error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/central-catalogue", async (req: Request, res: Response) => {
  try {
    const { search, category, demoLocation, lat, lng } = req.query as Record<string, string>;
    const orgId = await resolveOrgIdFromHeader(typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined);

    let catalog = await listCatalog();
    if (category) catalog = catalog.filter((m) => m.category === category);
    if (search?.trim()) {
      // Patients often search by the brand on the box ("Panadol"): map known
      // brands to their composition so it still finds "Paracetamol".
      const q = medicineKey(search);
      const generics = genericsForBrand(search).map((g) => medicineKey(g));
      catalog = catalog.filter((m) => m.key.includes(q) || generics.some((g) => m.key.startsWith(g)));
    }

    const patient = parseLocation({
      location: lat && lng ? { lat: Number(lat), lng: Number(lng) } : undefined,
      demoLocation,
    });
    const { stock, pharmacyLocations } = await getStockOffers(orgId, catalog.map((m) => m.id));

    const medicines = catalog.map((m) => {
      // Without a location we can only say whether anyone stocks it at all.
      return toPatientMedicine(m, availability(m.id, stock, pharmacyLocations, patient));
    });
    res.json(medicines);
  } catch (err) {
    console.error("Central catalogue error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/pharmacy/route-cart — body { items: [{catalog_id, quantity}], demoLocation | location }
// Previews how the cart would be fulfilled, without placing an order.
router.post("/route-cart", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const patient = parseLocation(req.body);
    if (!patient) { res.status(400).json({ error: "A location is required.", code: "LOCATION_REQUIRED" }); return; }
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length || items.some((i) => typeof i?.catalog_id !== "string" || !(i.quantity > 0))) {
      res.status(400).json({ error: "items must be [{catalog_id, quantity > 0}]." });
      return;
    }
    const result = await routeForPatient(
      await resolveOrgId(req),
      items.map((i) => ({ catalogId: i.catalog_id, quantity: i.quantity })),
      patient
    );
    // Pharmacy ids stay server-side; the patient sees packages, not pharmacies.
    res.json({
      packages: result.packages.map((p, idx) => ({
        package: idx + 1,
        distanceKm: p.distanceKm,
        // `name` is what the fulfilling pharmacy sells it as (its brand) and
        // `unit_price` is that pharmacy's price — shown once the cart is routed.
        items: p.lines.map((l) => ({ catalog_id: l.catalogId, quantity: l.quantity, name: l.name, unit_price: l.unitPrice, pack_size: l.packSize })),
      })),
      outOfStock: result.outOfStock,
    });
  } catch (err) {
    console.error("Route cart error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
