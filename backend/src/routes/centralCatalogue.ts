import { Router, Request, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { resolveOrgId, resolveOrgIdFromHeader } from "../utils/orgScope";
import { DEMO_LOCATIONS, LatLng, isLatLng } from "../utils/geo";
import { listCatalog, getStockOffers, routeForPatient } from "../services/centralCatalogue";
import { routeCart, medicineKey, StockOffer } from "../utils/pharmacyRouting";
import { genericsForBrand } from "../utils/medicineBrands";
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

// The patient-facing medicine list: one row per COMPOSITION (brands differ per
// pharmacy). `in_stock` says whether any pharmacy within range can supply it,
// and `price` is what the pharmacy that would fulfil it charges — pharmacies
// set their own prices. The pharmacy itself is never named.
function availability(
  catalogId: string,
  stock: Map<string, StockOffer[]>,
  pharmacyLocations: Map<string, LatLng>,
  patient: LatLng | null
): { inStock: boolean; price: number } {
  const offers = stock.get(catalogId) ?? [];
  const cheapest = offers.reduce<number | null>((lo, o) => (typeof o.price === "number" && (lo === null || o.price < lo) ? o.price : lo), null);
  if (!patient) return { inStock: offers.length > 0, price: cheapest ?? 0 };
  const routed = routeCart({ lines: [{ catalogId, quantity: 1 }], stock, pharmacyLocations, patient });
  if (routed.outOfStock.length) return { inStock: false, price: cheapest ?? 0 };
  return { inStock: true, price: routed.packages[0]?.lines[0]?.unitPrice ?? cheapest ?? 0 };
}

function toPatientMedicine(m: any, a: { inStock: boolean; price: number }) {
  const inStock = a.inStock;
  return {
    id: m.id,
    name: m.name,
    generic_name: m.name,
    brand_names: [] as string[],
    category: m.category,
    form: m.form,
    strength: m.strength,
    manufacturer: null,
    description: m.description,
    price: a.price,
    in_stock: inStock,
    requires_prescription: m.requiresPrescription,
    image_url: null,
    is_active: inStock,
    numberOfTablets: null,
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
        items: p.lines.map((l) => ({ catalog_id: l.catalogId, quantity: l.quantity, name: l.name, unit_price: l.unitPrice })),
      })),
      outOfStock: result.outOfStock,
    });
  } catch (err) {
    console.error("Route cart error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
