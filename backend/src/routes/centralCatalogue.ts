import { Router, Request, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { resolveOrgId, resolveOrgIdFromHeader } from "../utils/orgScope";
import { DEMO_LOCATIONS, LatLng, parseLocation } from "../utils/geo";
import { listCatalog, getStockOffers, catalogueSummary, listingsForCatalogId, toPatientMedicine } from "../services/centralCatalogue";
import { previewCart } from "../utils/pharmacyOrders";
import { medicineKey } from "../utils/pharmacyRouting";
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
    const listings = listingsForCatalogId(resource.id, stock, pharmacyLocations, patient);
    res.json(toPatientMedicine(resource, catalogueSummary(resource.id, stock), listings));
  } catch (err) {
    console.error("Central catalogue item error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/central-catalogue", async (req: Request, res: Response) => {
  try {
    const { search, category } = req.query as Record<string, string>;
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

    const { stock, pharmacyLocations } = await getStockOffers(orgId, catalog.map((m) => m.id));

    // Only compositions at least one distributor has actually listed belong
    // in patient browsing — a catalogue entry nobody has picked a brand/price
    // for yet (e.g. seeded master data, or an admin-added product that was
    // never linked to a distributor listing) isn't orderable, so it shouldn't
    // appear here at all.
    const stocked = catalog.filter((m) => (stock.get(m.id) ?? []).length > 0);

    // The patient picks a brand/price on the detail page (or a quick picker
    // here, when there's more than one), not an algorithm — so browsing no
    // longer needs a location at all: "in stock" means any distributor's
    // listing at all, and "price" is the cheapest of them.
    const medicines = stocked.map((m) =>
      toPatientMedicine(m, catalogueSummary(m.id, stock), listingsForCatalogId(m.id, stock, pharmacyLocations, null))
    );
    res.json(medicines);
  } catch (err) {
    console.error("Central catalogue error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/pharmacy/route-cart — body { items: [{medicine_id, quantity}] }
// Each line already names the specific distributor listing the patient chose
// when adding it to the cart, so this just re-checks it's still real/in stock
// and groups what's left by distributor for the "Package 1/2…" display —
// no distance or auto-picking happens here any more. Places no order.
router.post("/route-cart", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length || items.some((i) => typeof i?.medicine_id !== "string" || !(i.quantity > 0))) {
      res.status(400).json({ error: "items must be [{medicine_id, quantity > 0}]." });
      return;
    }
    const result = await previewCart(
      items.map((i) => ({ medicine_id: i.medicine_id, quantity: i.quantity })),
      await resolveOrgId(req)
    );
    res.json(result);
  } catch (err) {
    console.error("Route cart error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
