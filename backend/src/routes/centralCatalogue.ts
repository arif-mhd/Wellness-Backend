import { Router, Request, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { resolveOrgId, resolveOrgIdFromHeader } from "../utils/orgScope";
import { DEMO_LOCATIONS, LatLng, isLatLng } from "../utils/geo";
import { listCatalog, getStockOffers, routeForPatient } from "../services/centralCatalogue";
import { routeCart, medicineKey } from "../utils/pharmacyRouting";
import { catalogMedicinesContainer } from "../config/cosmos";

const router = Router();

// Preset locations let a demo run without real GPS. Always available as a
// convenience list; the app decides whether to show the picker.
export function parseLocation(body: any): LatLng | null {
  if (isLatLng(body?.location)) return body.location;
  const preset = typeof body?.demoLocation === "string" ? DEMO_LOCATIONS[body.demoLocation] : undefined;
  return preset ? { lat: preset.lat, lng: preset.lng } : null;
}

// GET /api/pharmacy/demo-locations
router.get("/demo-locations", (_req: Request, res: Response) => {
  res.json({
    locations: Object.entries(DEMO_LOCATIONS).map(([id, l]) => ({ id, label: l.label, lat: l.lat, lng: l.lng })),
  });
});

// GET /api/pharmacy/central-catalogue?search=&category=&demoLocation=|lat=&lng=
// The patient-facing medicine list: one row per catalogue medicine at the
// admin's price. `inStock` says whether any pharmacy within range can supply
// it; the pharmacy itself is never named.
function toPatientMedicine(m: any, inStock: boolean) {
  return {
    id: m.id,
    name: m.name,
    generic_name: m.genericName,
    brand_names: m.brandNames,
    category: m.category,
    form: m.form,
    strength: m.strength,
    manufacturer: m.manufacturer,
    description: m.description,
    price: m.price,
    in_stock: inStock,
    requires_prescription: m.requiresPrescription,
    image_url: m.imageUrl,
    is_active: inStock,
    numberOfTablets: m.numberOfTablets,
    productSummary: m.productSummary,
    recommendedFor: m.recommendedFor,
    benefits: m.benefits,
    sideEffects: m.sideEffects,
    howToUse: m.howToUse,
    source: "catalogue" as const,
  };
}

// GET /api/pharmacy/central-catalogue/:id?demoLocation=|lat=&lng=
router.get("/central-catalogue/:id", async (req: Request, res: Response) => {
  try {
    const { demoLocation, lat, lng } = req.query as Record<string, string>;
    const orgId = await resolveOrgIdFromHeader(typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined);
    const { resource } = await catalogMedicinesContainer.item(req.params.id, req.params.id).read();
    if (!resource || resource.status !== "active") { res.status(404).json({ error: "Medicine not found" }); return; }
    const patient = parseLocation({ location: lat && lng ? { lat: Number(lat), lng: Number(lng) } : undefined, demoLocation });
    const { stock, pharmacyLocations } = await getStockOffers(orgId, [resource.id]);
    const inStock = patient
      ? routeCart({ lines: [{ catalogId: resource.id, quantity: 1 }], stock, pharmacyLocations, patient }).outOfStock.length === 0
      : (stock.get(resource.id)?.length ?? 0) > 0;
    res.json(toPatientMedicine(resource, inStock));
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
      const q = medicineKey(search);
      catalog = catalog.filter((m) =>
        [m.key, medicineKey(m.genericName ?? ""), ...m.brandNames.map((b) => medicineKey(b))].some((k) => k.includes(q))
      );
    }

    const patient = parseLocation({
      location: lat && lng ? { lat: Number(lat), lng: Number(lng) } : undefined,
      demoLocation,
    });
    const { stock, pharmacyLocations } = await getStockOffers(orgId, catalog.map((m) => m.id));

    const medicines = catalog.map((m) => {
      // Without a location we can only say whether anyone stocks it at all.
      const inStock = patient
        ? routeCart({ lines: [{ catalogId: m.id, quantity: 1 }], stock, pharmacyLocations, patient }).outOfStock.length === 0
        : (stock.get(m.id)?.length ?? 0) > 0;
      return toPatientMedicine(m, inStock);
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
        items: p.lines.map((l) => ({ catalog_id: l.catalogId, quantity: l.quantity })),
      })),
      outOfStock: result.outOfStock,
    });
  } catch (err) {
    console.error("Route cart error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
