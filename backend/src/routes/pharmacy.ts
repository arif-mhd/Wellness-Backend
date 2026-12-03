import { Router, Request, Response } from "express";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import UserRoles from "supertokens-node/recipe/userroles";
import RecipeUserId from "supertokens-node/lib/build/recipeUserId";
import { pharmaciesContainer, pharmacyProductsContainer, medicineOrdersContainer, notificationsContainer, feedbackContainer, otpCodesContainer, labServicesContainer, prescriptionsContainer } from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import { SessionRequest } from "supertokens-node/framework/express";
import multer from "multer";
import { uploadBlob, generateSasUrl } from "../config/blob";
import { searchRxnorm } from "../services/rxnormService";
import { resolveClinicName } from "./clinicInsurance";
import { computeAggregateOrderStatus } from "../utils/pharmacyOrders";
import { resolveOrgIdForRegistration, resolveOrgIdFromHeader, getPharmacyIdsForOrg, getCountryConfigForOrgId } from "../utils/orgScope";
import { validateIdentityFieldPatterns } from "../config/countries";
import { buildInClause } from "../utils/clinicScope";
import { mapProductToMedicine, fetchPharmacyNameMap } from "../utils/pharmacyCatalogue";
import { expandMedicineSearchTerms, buildMedicineTermClause, parseBrandNames } from "../utils/medicineBrands";
import { parseCoordinates } from "../utils/geo";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// ─── GET /api/pharmacy/catalogue ─────────────────────────────────────────────
// Public — returns all approved products for the patient app medicine screen.
// Supports ?search=, ?category=, ?limit=, ?skip= query params.
router.get("/catalogue", async (req: Request, res: Response) => {
  try {
    const { search, category, limit = "50", skip = "0", external, clinicId, pharmacyId } = req.query as Record<string, string>;

    let query = "SELECT * FROM c WHERE c.status = 'approved' AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false)";
    const params: { name: string; value: string | number | boolean | null }[] = [];

    // Scope to this brand's own pharmacies — mirrors GET /api/doctors. A brand
    // must never sell another brand's stock, so an org with no approved
    // pharmacy of its own sees no stock at all.
    //
    // Deliberately NOT an early return: the external drug-dictionary lookup
    // further down is a public reference (RxNorm), not anyone's inventory, so
    // a doctor at a brand with no pharmacy yet must still be able to search
    // real drug names when writing a prescription. Only the stock query is
    // suppressed.
    const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
    const orgId = await resolveOrgIdFromHeader(orgSlug);
    const orgPharmacyIds = await getPharmacyIdsForOrg(orgId);

    let hasOrgStock = orgPharmacyIds.length > 0;

    if (hasOrgStock) {
      const { clause: orgClause, parameters: orgParams } = buildInClause("c.pharmacyId", orgPharmacyIds);
      query += ` AND ${orgClause}`;
      params.push(...orgParams);
    }

    // Explicit pharmacy filter — used by the patient app's "browse by pharmacy"
    // screen (tap a pharmacy card, list only its own products). Independent of
    // the clinicId resolution below, which a doctor's own prescribing search uses.
    // Intersected with the org scope above, so passing another brand's
    // pharmacyId yields nothing rather than leaking their stock.
    if (pharmacyId) {
      if (!orgPharmacyIds.includes(pharmacyId)) {
        hasOrgStock = false;
      } else {
        query += " AND c.pharmacyId = @pharmacyId";
        params.push({ name: "@pharmacyId", value: pharmacyId });
      }
    }

    // A doctor only prescribes from their own clinic branch's affiliated
    // pharmacy — never the whole cross-pharmacy catalogue. Doctor.clinicId
    // and each entry in pharmacy.clinicIds share the same id space (both are
    // stamped from resolveClinicScope's scope.scopeId — a real branch id, or
    // the org's own id when it's acting as its main branch), so this is a
    // direct match, no resolving up to the org. A branch can only ever have
    // one affiliated pharmacy (enforced at link/create time), even though
    // that pharmacy may also serve other clinics — so this is guaranteed to
    // resolve to at most one match. If this branch has no approved pharmacy
    // yet (or clinicId is absent, e.g. an independent doctor), this falls
    // straight through to the unrestricted query below unchanged.
    if (clinicId) {
      const { resources: clinicPharmacies } = await pharmaciesContainer.items
        .query({
          query: "SELECT * FROM c WHERE ARRAY_CONTAINS(c.clinicIds, @clinicId) AND c.status = 'approved'",
          parameters: [{ name: "@clinicId", value: clinicId }],
        })
        .fetchAll();
      if (clinicPharmacies.length) {
        query += " AND c.pharmacyId = @clinicPharmacyId";
        params.push({ name: "@clinicPharmacyId", value: clinicPharmacies[0].id });
      }
    }

    if (category) {
      query += " AND c.category = @category";
      params.push({ name: "@category", value: category });
    }
    if (search) {
      // Brand-aware: "Panadol" also matches a product listed as
      // "Paracetamol", plus any brand names the pharmacy tagged it with.
      const terms = expandMedicineSearchTerms(search);
      if (terms.length) {
        const { clause, parameters } = buildMedicineTermClause(terms, "@search");
        query += ` AND ${clause}`;
        params.push(...parameters);
      }
    }
    query += " ORDER BY c.approvedAt DESC";

    const { resources } = hasOrgStock
      ? await pharmacyProductsContainer.items.query({ query, parameters: params } as any).fetchAll()
      : { resources: [] as any[] };

    // Fetch all pharmacy feedback to compute ratings
    const { resources: allFeedback } = await feedbackContainer.items.query(
      "SELECT c.provider.id, c.rating FROM c WHERE c.folder = 'pharmacy'"
    ).fetchAll();

    const ratingsMap: Record<string, { sum: number; count: number }> = {};
    allFeedback.forEach((fb) => {
      if (!fb.id || !fb.rating) return;
      if (!ratingsMap[fb.id]) ratingsMap[fb.id] = { sum: 0, count: 0 };
      ratingsMap[fb.id].sum += fb.rating;
      ratingsMap[fb.id].count += 1;
    });

    const getAverage = (pharmacyId: string) => {
      if (!ratingsMap[pharmacyId]) return 0;
      return ratingsMap[pharmacyId].sum / ratingsMap[pharmacyId].count;
    };

    // Sort resources by average pharmacy rating first, then by approvedAt
    resources.sort((a, b) => {
      const aRating = getAverage(a.pharmacyId);
      const bRating = getAverage(b.pharmacyId);
      if (bRating !== aRating) return bRating - aRating;
      const aDate = a.approvedAt ? new Date(a.approvedAt).getTime() : 0;
      const bDate = b.approvedAt ? new Date(b.approvedAt).getTime() : 0;
      return bDate - aDate;
    });

    // Resolve each product's pharmacy name — products only store pharmacyId,
    // the display name lives on the pharmacy doc itself, so this is a bulk
    // lookup rather than something already denormalized onto the product.
    const pharmacyIds = [...new Set(resources.map((p: any) => p.pharmacyId).filter(Boolean))];
    const pharmacyNameMap = await fetchPharmacyNameMap(pharmacyIds);

    // Adapt to the Medicine shape the patient app expects
    const medicines: any[] = resources
      .slice(parseInt(skip), parseInt(skip) + parseInt(limit))
      .map((p: any) => ({
        ...mapProductToMedicine(p, pharmacyNameMap),
        pharmacyRating: getAverage(p.pharmacyId),
      }));

    // Opt-in widening beyond pharmacy stock — used by the doctor-portal prescription
    // search, which needs real allopathic drug names even when no pharmacy carries them.
    // Never applied by default so the patient buy-medicines flow only ever shows
    // items that are actually orderable.
    if ((external === "true" || external === "1") && search && search.trim().length >= 3) {
      const localNames = new Set(medicines.map((m) => m.name.toLowerCase()));
      const rxNames = new Set<string>();
      const rxCandidates = await searchRxnorm(search.trim(), 10);

      for (const c of rxCandidates) {
        const key = c.name.toLowerCase();
        if (localNames.has(key) || rxNames.has(key)) continue;
        rxNames.add(key);
        medicines.push({
          id: `rxnorm-${c.rxcui}`,
          name: c.name,
          generic_name: null,
          category: null,
          form: null,
          strength: null,
          manufacturer: null,
          description: null,
          price: null,
          stock_quantity: 0,
          requires_prescription: null,
          image_url: null,
          is_active: false,
          numberOfTablets: null,
          productSummary: null,
          recommendedFor: null,
          benefits: null,
          sideEffects: null,
          howToUse: null,
          pharmacyRating: 0,
          source: "external" as const,
          system: "allopathic" as const,
          rxcui: c.rxcui,
        });
      }
    }

    res.json(medicines);
  } catch (err) {
    console.error("Catalogue fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/catalogue/:productId ──────────────────────────────────
// Public — single approved product by id.
router.get("/catalogue/:productId", async (req: Request, res: Response) => {
  try {
    const { productId } = req.params;
    const { resources } = await pharmacyProductsContainer.items.query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.status = 'approved' AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false)",
      parameters: [{ name: "@id", value: productId }],
    }).fetchAll();
    if (!resources.length) { res.status(404).json({ error: "Product not found" }); return; }
    const p = resources[0] as any;

    const pharmacyNameMap = await fetchPharmacyNameMap(p.pharmacyId ? [p.pharmacyId] : []);

    res.json(mapProductToMedicine(p, pharmacyNameMap));
  } catch (err) {
    console.error("Catalogue single fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/pharmacies ────────────────────────────────────────────
// Public — lists approved pharmacies that carry at least one orderable
// product, for the patient app's "browse by pharmacy" screen (replaces the
// old cross-pharmacy "Top Sellers" section on the medicine home screen).
router.get("/pharmacies", async (req: Request, res: Response) => {
  try {
    // Scoped to the calling brand's own pharmacies, same as the catalogue
    // above — the two screens must agree, or a patient could tap a pharmacy
    // card and land on an empty product list.
    const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
    const orgId = await resolveOrgIdFromHeader(orgSlug);

    const { resources: pharmacies } = await pharmaciesContainer.items.query({
      query: "SELECT * FROM c WHERE c.status = 'approved' AND c.tenantId = @orgId",
      parameters: [{ name: "@orgId", value: orgId }],
    }).fetchAll();

    const { resources: allFeedback } = await feedbackContainer.items.query(
      "SELECT c.provider.id, c.rating FROM c WHERE c.folder = 'pharmacy'"
    ).fetchAll();
    const ratingsMap: Record<string, { sum: number; count: number }> = {};
    allFeedback.forEach((fb: any) => {
      if (!fb.id || !fb.rating) return;
      if (!ratingsMap[fb.id]) ratingsMap[fb.id] = { sum: 0, count: 0 };
      ratingsMap[fb.id].sum += fb.rating;
      ratingsMap[fb.id].count += 1;
    });

    const { resources: approvedProducts } = await pharmacyProductsContainer.items.query(
      "SELECT c.pharmacyId FROM c WHERE c.status = 'approved' AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false)"
    ).fetchAll();
    const productCountMap: Record<string, number> = {};
    approvedProducts.forEach((p: any) => {
      if (!p.pharmacyId) return;
      productCountMap[p.pharmacyId] = (productCountMap[p.pharmacyId] ?? 0) + 1;
    });

    const list = pharmacies
      .map((p: any) => ({
        id:           p.id,
        pharmacyName: p.pharmacyName,
        location:     p.location ?? null,
        imageUrl:     p.imageUrl ?? null,
        rating:       ratingsMap[p.id] ? ratingsMap[p.id].sum / ratingsMap[p.id].count : 0,
        productCount: productCountMap[p.id] ?? 0,
      }))
      .filter((p) => p.productCount > 0)
      .sort((a, b) => b.rating - a.rating || b.productCount - a.productCount);

    res.json(list);
  } catch (err) {
    console.error("Pharmacies list error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/register ─────────────────────────────────────────────
// Public — called by pharmacy portal signup.
// Creates a SuperTokens account with "pharmacy_pending" role and saves profile to Cosmos.
router.post("/register", async (req: Request, res: Response) => {
  const { password, ownerName, pharmacyName, licenseNumber, location, emiratesId, phone, identityDocuments } = req.body;
  // Optional at sign-up (can be set later in Settings); a bad value is rejected rather than stored.
  let coordinates: { lat: number; lng: number } | null = null;
  if (req.body.coordinates !== undefined) {
    const parsed = parseCoordinates(req.body.coordinates);
    if (!parsed.ok) {
      res.status(400).json({ error: "coordinates must be { lat, lng } with valid values." });
      return;
    }
    coordinates = parsed.value;
  }
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : req.body.email;

  if (!email || !password || !ownerName || !pharmacyName || !licenseNumber || !phone) {
    res.status(400).json({ error: "email, password, ownerName, pharmacyName, licenseNumber and phone are required." });
    return;
  }

  // Which org this pharmacy is registering under, resolved early since the
  // format check below needs the org's country config — same header the
  // rest of this handler already reads further down.
  const orgSlugForValidation = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
  const tenantIdForValidation = await resolveOrgIdForRegistration(orgSlugForValidation);
  const countryConfig = await getCountryConfigForOrgId(tenantIdForValidation);
  const patternError = validateIdentityFieldPatterns(countryConfig, "pharmacy", { emiratesId }, identityDocuments);
  if (patternError) {
    res.status(400).json({ error: patternError });
    return;
  }

  try {
    const signUpResult = await EmailPassword.signUp("public", email, password);

    if (signUpResult.status === "EMAIL_ALREADY_EXISTS_ERROR") {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }
    if (signUpResult.status !== "OK") {
      res.status(400).json({ error: "Registration failed. Please try again." });
      return;
    }

    const supertokensId = signUpResult.user.id;

    // Assign pending role — blocks dashboard until admin approves
    await UserRoles.addRoleToUser("public", supertokensId, "pharmacy_pending");

    const now = new Date().toISOString();
    const pharmacyDoc = {
      id:             supertokensId,
      supertokens_id: supertokensId,
      status:         "pending_approval" as const,
      email,
      ownerName,
      pharmacyName,
      licenseNumber,
      location:       location  || null,
      coordinates,
      emiratesId:     emiratesId || null,
      identityDocuments: identityDocuments ?? {},
      phone,
      tenantId: tenantIdForValidation,
      registeredAt:   now,
      approvedAt:     null,
      approvedBy:     null,
      rejectedAt:     null,
      rejectedReason: null,
    };

    await pharmaciesContainer.items.upsert(pharmacyDoc);

    res.status(201).json({ status: "OK", message: "Registration submitted. Awaiting admin approval." });
  } catch (err) {
    console.error("Pharmacy register error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/me ─────────────────────────────────────────────────────
// Returns the authenticated pharmacy's own profile
router.get("/me", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { resource } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!resource) { res.status(404).json({ error: "Pharmacy not found" }); return; }
    res.json({ pharmacy: resource });
  } catch (err) {
    console.error("Pharmacy me error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/clinic-affiliations ───────────────────────────────────
// Returns every clinic/branch currently affiliated with this pharmacy (a
// pharmacy can serve several at once), plus any pending invitations still
// awaiting accept/reject. Names are resolved live rather than read from a
// stored field, so a branch rename shows up immediately.
router.get("/clinic-affiliations", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { resource } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!resource) { res.status(404).json({ error: "Pharmacy not found" }); return; }

    const clinicIds: string[] = resource.clinicIds ?? [];
    const affiliations = await Promise.all(
      clinicIds.map(async (id) => ({ clinicId: id, clinicName: (await resolveClinicName(id)) ?? "Unknown clinic" }))
    );

    res.json({ affiliations, linkRequests: resource.linkRequests ?? [] });
  } catch (err) {
    console.error("Pharmacy clinic-affiliations fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/clinic-link-requests/accept ──────────────────────────
// Body: { fromClinicId } — a pharmacy may have several pending invitations
// at once, so the caller specifies which one to accept.
router.post("/clinic-link-requests/accept", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { fromClinicId } = req.body;
    if (!fromClinicId) { res.status(400).json({ error: "fromClinicId is required." }); return; }

    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "Pharmacy not found" }); return; }

    const linkRequests: any[] = pharmacy.linkRequests ?? [];
    if (!linkRequests.some((r) => r.fromClinicId === fromClinicId)) {
      res.status(400).json({ error: "No matching pending link request." });
      return;
    }

    const updated = {
      ...pharmacy,
      clinicIds: [...new Set([...(pharmacy.clinicIds ?? []), fromClinicId])],
      affiliation: pharmacy.affiliation ?? ("linked" as const),
      linkRequests: linkRequests.filter((r) => r.fromClinicId !== fromClinicId),
    };
    await pharmaciesContainer.items.upsert(updated);
    res.json({ status: "OK", pharmacy: updated });
  } catch (err) {
    console.error("Pharmacy clinic-link-requests accept error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/clinic-link-requests/reject ──────────────────────────
// Body: { fromClinicId }
router.post("/clinic-link-requests/reject", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { fromClinicId } = req.body;
    if (!fromClinicId) { res.status(400).json({ error: "fromClinicId is required." }); return; }

    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "Pharmacy not found" }); return; }

    const updated = { ...pharmacy, linkRequests: (pharmacy.linkRequests ?? []).filter((r: any) => r.fromClinicId !== fromClinicId) };
    await pharmaciesContainer.items.upsert(updated);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Pharmacy clinic-link-requests reject error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── PUT /api/pharmacy/me ─────────────────────────────────────────────────────
// Updates the authenticated pharmacy's profile
router.put("/me", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { ownerName, pharmacyName, licenseNumber, phone, location, manager, operatingHours, emiratesId, identityDocuments, bankDetails } = req.body;
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : req.body.email;

    const { resource: existing } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!existing) {
      res.status(404).json({ error: "Pharmacy not found" });
      return;
    }

    // Where the pharmacy is, used to match patients to their nearest pharmacy.
    let coordinates: { lat: number; lng: number } | null | undefined;
    if (req.body.coordinates !== undefined) {
      const parsed = parseCoordinates(req.body.coordinates);
      if (!parsed.ok) {
        res.status(400).json({ error: "coordinates must be { lat, lng } with valid values." });
        return;
      }
      coordinates = parsed.value;
    }

    if (identityDocuments) {
      const countryConfig = await getCountryConfigForOrgId(existing.tenantId);
      const patternError = validateIdentityFieldPatterns(countryConfig, "pharmacy", { emiratesId }, identityDocuments);
      if (patternError) {
        res.status(400).json({ error: patternError });
        return;
      }
    }

    if (email && email !== existing.email) {
      const updateRes = await EmailPassword.updateEmailOrPassword({
        recipeUserId: new RecipeUserId(pharmacyId),
        email,
      });
      if (updateRes.status === "EMAIL_ALREADY_EXISTS_ERROR") {
        res.status(409).json({ error: "An account with this email already exists." });
        return;
      }
      if (updateRes.status !== "OK") {
        res.status(400).json({ error: "Invalid email address." });
        return;
      }
    }

    const updated = {
      ...existing,
      ...(ownerName && { ownerName }),
      ...(pharmacyName && { pharmacyName }),
      ...(licenseNumber && { licenseNumber }),
      ...(email && { email }),
      ...(phone && { phone }),
      ...(location !== undefined && { location }),
      ...(coordinates !== undefined && { coordinates }),
      ...(manager !== undefined && { manager }),
      ...(operatingHours !== undefined && { operatingHours }),
      ...(emiratesId !== undefined && { emiratesId }),
      ...(identityDocuments !== undefined && { identityDocuments: { ...existing.identityDocuments, ...identityDocuments } }),
      ...(bankDetails !== undefined && { bankDetails }),
      updatedAt: new Date().toISOString(),
    };

    await pharmaciesContainer.items.upsert(updated);
    res.json({ status: "OK", pharmacy: updated });
  } catch (err) {
    console.error("Pharmacy update me error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/products ───────────────────────────────────────────────
// Returns all products for the authenticated pharmacy
router.get("/products", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { resources } = await pharmacyProductsContainer.items.query(
      {
        query: "SELECT * FROM c WHERE c.pharmacyId = @pid ORDER BY c.createdAt DESC",
        parameters: [{ name: "@pid", value: pharmacyId }],
      },
      { partitionKey: pharmacyId }
    ).fetchAll();
    // Normalize once here so every consumer (this portal, admin-portal, the
    // toggle itself) sees a definite boolean instead of each having to
    // remember that a legacy doc with no inStock field at all still counts
    // as in-stock.
    const products = resources.map((p: any) => ({ ...p, inStock: p.inStock !== false }));
    res.json({ products });
  } catch (err) {
    console.error("Pharmacy products error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/products/:productId ────────────────────────────────────
// Returns a single product belonging to the authenticated pharmacy
router.get("/products/:productId", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { productId } = req.params;
    const { resource } = await pharmacyProductsContainer.item(productId, pharmacyId).read();
    if (!resource || resource.pharmacyId !== pharmacyId) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    res.json({ product: { ...resource, inStock: resource.inStock !== false } });
  } catch (err) {
    console.error("Pharmacy product fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/products ─────────────────────────────────────────────
// Add a new product. If the pharmacy is approved (onboarded), product goes live
// immediately. Otherwise it enters the pending_approval queue.
router.post(
  "/products",
  requireRole("pharmacy"),
  upload.single("image"),
  async (req: SessionRequest, res: Response) => {
    try {
      const pharmacyId = req.session!.getUserId();
      const {
        name, description, category, price, inStock, requiresPrescription,
        batchNumber, expiryDate, manufacturer, strength, genericName, brandNames,
        numberOfTablets, productSummary, recommendedFor, benefits, sideEffects, howToUse,
      } = req.body;

      if (!name || !category || price === undefined || price === null || price === "") {
        res.status(400).json({ error: "name, category and price are required." });
        return;
      }
      const parsedPrice = parseFloat(price);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
        res.status(400).json({ error: "price must be a valid non-negative number." });
        return;
      }

      // Check pharmacy approval status
      const { resource: pharmacyDoc } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
      const isOnboarded = pharmacyDoc?.status === "approved";

      let imageUrl: string | null = null;
      if (req.file) {
        const ext = req.file.mimetype.split("/")[1] ?? "jpg";
        const blobPath = `pharmacies/${pharmacyId}/products/${Date.now()}.${ext}`;
        await uploadBlob(blobPath, req.file.buffer, req.file.mimetype);
        imageUrl = generateSasUrl(blobPath, 365);
      }

      const now = new Date().toISOString();
      const productId = `${pharmacyId}_${Date.now()}`;
      const product = {
        id:                   productId,
        pharmacyId,
        name,
        description:          description || null,
        category,
        price:                parsedPrice,
        // Pharmacies flag availability with a plain toggle rather than
        // tracking exact counts — defaults to in-stock when not specified.
        inStock:              inStock === "false" || inStock === false ? false : true,
        requiresPrescription: requiresPrescription === "true" || requiresPrescription === true,
        batchNumber:          batchNumber || null,
        expiryDate:           expiryDate || null,
        manufacturer:         manufacturer || null,
        strength:             strength || null,
        genericName:          typeof genericName === "string" && genericName.trim() ? genericName.trim() : null,
        brandNames:           parseBrandNames(brandNames),
        numberOfTablets:      numberOfTablets || null,
        productSummary:       productSummary || null,
        recommendedFor:       recommendedFor || null,
        benefits:             benefits || null,
        sideEffects:          sideEffects || null,
        howToUse:             howToUse || null,
        imageUrl,
        status:               isOnboarded ? "approved" as const : "pending_approval" as const,
        flagged:              false,
        flaggedAt:            null,
        flaggedBy:            null,
        flagReason:           null,
        createdAt:            now,
        approvedAt:           isOnboarded ? now : null,
        approvedBy:           null,
        rejectedAt:           null,
        rejectedReason:       null,
      };

      await pharmacyProductsContainer.items.upsert(product);
      res.status(201).json({ status: "OK", product });
    } catch (err) {
      console.error("Add product error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
);

// ─── PUT /api/pharmacy/products/:productId ────────────────────────────────────
// Edit an existing product. Approved pharmacies keep the product live; others
// reset to pending_approval for re-review.
router.put(
  "/products/:productId",
  requireRole("pharmacy"),
  upload.single("image"),
  async (req: SessionRequest, res: Response) => {
    try {
      const pharmacyId = req.session!.getUserId();
      const { productId } = req.params;
      const {
        name, description, category, price, inStock, requiresPrescription,
        batchNumber, expiryDate, manufacturer, strength, genericName, brandNames,
        numberOfTablets, productSummary, recommendedFor, benefits, sideEffects, howToUse,
      } = req.body;

      const { resource: existing } = await pharmacyProductsContainer.item(productId, pharmacyId).read();
      if (!existing || existing.pharmacyId !== pharmacyId) {
        res.status(404).json({ error: "Product not found" });
        return;
      }

      // Items linked to the central catalogue are owned by the admin: name,
      // price and details come from there. The pharmacy may only flip the
      // in-stock toggle.
      if (existing.catalogId) {
        const onlyStock = { ...existing, ...(inStock !== undefined && { inStock: !(inStock === "false" || inStock === false) }), updatedAt: new Date().toISOString() };
        await pharmacyProductsContainer.items.upsert(onlyStock);
        res.json({ status: "OK", product: onlyStock });
        return;
      }

      // Check pharmacy approval status so edits from onboarded pharmacies stay live
      const { resource: pharmacyDoc } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
      const isOnboarded = pharmacyDoc?.status === "approved";

      let imageUrl = existing.imageUrl;
      if (req.file) {
        const ext = req.file.mimetype.split("/")[1] ?? "jpg";
        const blobPath = `pharmacies/${pharmacyId}/products/${Date.now()}.${ext}`;
        await uploadBlob(blobPath, req.file.buffer, req.file.mimetype);
        imageUrl = generateSasUrl(blobPath, 365);
      }

      let parsedPrice: number | undefined;
      if (price !== undefined && price !== null && price !== "") {
        parsedPrice = parseFloat(price);
        if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
          res.status(400).json({ error: "price must be a valid non-negative number." });
          return;
        }
      }

      const now = new Date().toISOString();
      const updated = {
        ...existing,
        ...(name        && { name }),
        ...(description !== undefined && { description }),
        ...(category    && { category }),
        ...(parsedPrice !== undefined && { price: parsedPrice }),
        ...(inStock     !== undefined && { inStock: !(inStock === "false" || inStock === false) }),
        ...(requiresPrescription !== undefined && {
          requiresPrescription: requiresPrescription === "true" || requiresPrescription === true,
        }),
        ...(batchNumber  !== undefined && { batchNumber: batchNumber || null }),
        ...(expiryDate   !== undefined && { expiryDate: expiryDate || null }),
        ...(manufacturer !== undefined && { manufacturer: manufacturer || null }),
        ...(strength     !== undefined && { strength: strength || null }),
        ...(genericName  !== undefined && { genericName: typeof genericName === "string" && genericName.trim() ? genericName.trim() : null }),
        ...(brandNames   !== undefined && { brandNames: parseBrandNames(brandNames) }),
        ...(numberOfTablets !== undefined && { numberOfTablets: numberOfTablets || null }),
        ...(productSummary  !== undefined && { productSummary: productSummary || null }),
        ...(recommendedFor  !== undefined && { recommendedFor: recommendedFor || null }),
        ...(benefits        !== undefined && { benefits: benefits || null }),
        ...(sideEffects     !== undefined && { sideEffects: sideEffects || null }),
        ...(howToUse        !== undefined && { howToUse: howToUse || null }),
        imageUrl,
        status:        isOnboarded ? "approved" as const : "pending_approval" as const,
        updatedAt:     now,
        approvedAt:    isOnboarded ? (existing.approvedAt ?? now) : null,
        rejectedAt:    null,
        rejectedReason: null,
      };

      await pharmacyProductsContainer.items.upsert(updated);
      res.json({ status: "OK", product: updated });
    } catch (err) {
      console.error("Update product error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
);

// ─── DELETE /api/pharmacy/products/:productId ─────────────────────────────────
router.delete("/products/:productId", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { productId } = req.params;
    await pharmacyProductsContainer.item(productId, pharmacyId).delete();
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Delete product error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/orders ─────────────────────────────────────────────────
// Returns all orders that contain at least one item belonging to this
// pharmacy — but with `items` filtered down to just this pharmacy's own
// items, and `total_amount`/`status` recomputed from that subset. A shared
// order can span several pharmacies at once; each should only ever see and
// act on their own slice of it, never a co-seller's items.
// medicineOrders is partitioned by /patientId so we must enable cross-partition.
router.get("/orders", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { resources } = await medicineOrdersContainer.items.query(
      {
        query: "SELECT * FROM c WHERE EXISTS(SELECT VALUE i FROM i IN c.items WHERE i.pharmacyId = @pid) ORDER BY c.createdAt DESC",
        parameters: [{ name: "@pid", value: pharmacyId }],
      },
      { maxItemCount: 100 }   // cross-partition query — no partitionKey hint
    ).fetchAll();

    // The uploaded prescription is shown only to a pharmacy that has to
    // review it (it holds a prescription-only item in the order) — never to
    // a co-seller of unrelated items.
    const scoped = await Promise.all(resources.map(async (order: any) => {
      const myItems = (order.items ?? []).filter((i: any) => i.pharmacyId === pharmacyId);
      const myReview = order.prescriptionReview?.[pharmacyId] ?? null;
      let prescription: any = null;
      if (myReview && order.prescription_id) {
        const { resource } = await prescriptionsContainer.item(order.prescription_id, order.patientId).read().catch(() => ({ resource: undefined as any }));
        if (resource) {
          prescription = {
            id: resource.id,
            image_url: resource.image_url ?? null,
            pdf_url: resource.pdf_url ?? null,
            uploadedAt: resource.createdAt ?? null,
          };
        }
      }
      return {
        ...order,
        prescriptionReview: undefined,
        items: myItems,
        total_amount: myItems.reduce((sum: number, i: any) => sum + i.unit_price * i.quantity, 0),
        status: computeAggregateOrderStatus(myItems),
        myPrescriptionReview: myReview,
        prescription,
      };
    }));

    res.json({ orders: scoped });
  } catch (err) {
    console.error("Pharmacy orders error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── PATCH /api/pharmacy/orders/:orderId/status ───────────────────────────────
// Updates status on only this pharmacy's own items within the order — a
// co-seller's items in the same shared order are untouched. The order's own
// top-level status is then recomputed from ALL items (not just this
// pharmacy's), so it reflects "partial" the moment sellers diverge.
// Forward-only delivery sequence. "shipped" is deliberately absent as a key's
// value here — no request can move an order INTO it any more — but it's kept
// as a key so an older order already sitting at "shipped" can still reach
// "delivered" through this route.
const NEXT_STATUS: Record<string, string[]> = {
  confirmed: ["accepted"],
  accepted: ["packed", "failed"],
  packed: ["out_for_delivery", "failed"],
  out_for_delivery: ["delivered", "failed"],
  shipped: ["delivered"],
};

router.patch("/orders/:orderId/status", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { orderId } = req.params;
    const { status } = req.body;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    const allowed = [...new Set(Object.values(NEXT_STATUS).flat())];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: `status must be one of: ${allowed.join(", ")}` });
      return;
    }
    if (status === "failed" && !reason) {
      res.status(400).json({ error: "Please give a reason the delivery failed." });
      return;
    }

    // Cross-partition query to find the order by ID
    const { resources } = await medicineOrdersContainer.items.query(
      {
        query: "SELECT * FROM c WHERE c.id = @id",
        parameters: [{ name: "@id", value: orderId }],
      },
      { maxItemCount: 1 }
    ).fetchAll();

    if (!resources.length) {
      res.status(404).json({ error: "Order not found" });
      return;
    }

    const order = resources[0];

    // Verify this pharmacy owns at least one item in the order
    const hasItem = order.items?.some((i: any) => i.pharmacyId === pharmacyId);
    if (!hasItem) {
      res.status(403).json({ error: "Not authorized to update this order" });
      return;
    }

    // Nothing moves before the prescription has been reviewed.
    if (order.items.some((i: any) => i.pharmacyId === pharmacyId && i.status === "prescription_review")) {
      res.status(400).json({ error: "Review the patient's prescription before progressing this order." });
      return;
    }

    const myLiveItems = (order.items ?? []).filter((i: any) => i.pharmacyId === pharmacyId && i.status !== "cancelled");
    if (!myLiveItems.length) {
      res.status(400).json({ error: "This pharmacy has no active items on this order." });
      return;
    }
    const currentStatus = computeAggregateOrderStatus(myLiveItems);
    const nextAllowed = NEXT_STATUS[currentStatus] ?? [];
    if (!nextAllowed.includes(status)) {
      res.status(400).json({ error: `Order is currently "${currentStatus}" — cannot move it to "${status}".` });
      return;
    }

    // Items cancelled (e.g. after a rejected prescription) stay cancelled.
    const updatedItems = (order.items ?? []).map((i: any) =>
      i.pharmacyId === pharmacyId && i.status !== "cancelled"
        ? { ...i, status, ...(status === "failed" ? { failReason: reason } : {}) }
        : i
    );
    const updated = {
      ...order,
      items: updatedItems,
      status: computeAggregateOrderStatus(updatedItems),
      updatedAt: new Date().toISOString(),
    };
    await medicineOrdersContainer.items.upsert(updated);

    // Create notification for the patient
    try {
      const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
      const pName = pharmacy?.pharmacyName ?? "A pharmacy";

      const STATUS_LABELS: Record<string, string> = {
        accepted: "Accepted",
        packed: "Packed",
        out_for_delivery: "Out for Delivery",
        delivered: "Delivered",
        failed: "Delivery Failed",
      };

      await notificationsContainer.items.upsert({
        id: crypto.randomUUID(),
        patientId: order.patientId,
        title: `Medicine Order ${STATUS_LABELS[status] ?? status}`,
        body: status === "failed"
          ? `Your order from ${pName} could not be delivered: ${reason}`
          : `Your order from ${pName} has been marked as ${status}.`,
        type: "system",
        read: false,
        createdAt: new Date().toISOString()
      });
    } catch (notifErr) {
      console.warn("Failed to create notification for order status update:", notifErr);
    }

    // Echo back only this pharmacy's own items, same shape GET /orders uses.
    const myItems = updatedItems.filter((i: any) => i.pharmacyId === pharmacyId);
    res.json({
      status: "OK",
      order: { ...updated, items: myItems, total_amount: myItems.reduce((sum: number, i: any) => sum + i.unit_price * i.quantity, 0), status: computeAggregateOrderStatus(myItems) },
    });
  } catch (err) {
    console.error("Update pharmacy order status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/orders/:orderId/prescription-review ──────────────────
// The pharmacy reviews the prescription the patient uploaded for its
// prescription-only items. Body: { decision: "approve" | "reject", reason? }.
//   approve → this pharmacy's held items move to "confirmed" (ready to ship).
//   reject  → its prescription-only items are cancelled with the reason; any
//             other items it holds in the order proceed as "confirmed".
// The patient is notified either way.
router.post("/orders/:orderId/prescription-review", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  try {
    const pharmacyId = req.session!.getUserId();
    const { orderId } = req.params;
    const { decision } = req.body ?? {};
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (decision !== "approve" && decision !== "reject") {
      res.status(400).json({ error: "decision must be approve or reject" });
      return;
    }
    if (decision === "reject" && !reason) {
      res.status(400).json({ error: "Please give the patient a reason for rejecting the prescription." });
      return;
    }

    const { resources } = await medicineOrdersContainer.items.query(
      { query: "SELECT * FROM c WHERE c.id = @id", parameters: [{ name: "@id", value: orderId }] },
      { maxItemCount: 1 }
    ).fetchAll();
    const order = resources[0];
    if (!order) { res.status(404).json({ error: "Order not found" }); return; }

    const myReview = order.prescriptionReview?.[pharmacyId];
    if (!myReview) {
      res.status(403).json({ error: "This order has no prescription for your pharmacy to review" });
      return;
    }
    if (myReview.status !== "pending") {
      res.status(400).json({ error: `This prescription has already been ${myReview.status}.` });
      return;
    }

    const now = new Date().toISOString();
    const updatedItems = (order.items ?? []).map((i: any) => {
      if (i.pharmacyId !== pharmacyId || i.status !== "prescription_review") return i;
      if (decision === "reject" && i.requires_prescription) {
        return { ...i, status: "cancelled", cancelReason: `Prescription not accepted: ${reason}` };
      }
      return { ...i, status: "confirmed" };
    });

    const { resource: reviewer } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read().catch(() => ({ resource: undefined as any }));
    const pName = reviewer?.pharmacyName ?? "The pharmacy";

    const updated = {
      ...order,
      items: updatedItems,
      prescriptionReview: {
        ...order.prescriptionReview,
        [pharmacyId]: {
          status: decision === "approve" ? "approved" : "rejected",
          reason: decision === "reject" ? reason : null,
          reviewedAt: now,
          reviewedBy: pharmacyId,
          reviewerName: pName,
        },
      },
      status: computeAggregateOrderStatus(updatedItems),
      updatedAt: now,
    };
    await medicineOrdersContainer.items.upsert(updated);

    // Reflect the outcome on the prescription itself so the patient's
    // prescriptions list (and any attempt to reuse it) shows it.
    if (order.prescription_id) {
      try {
        const { resource: rx } = await prescriptionsContainer.item(order.prescription_id, order.patientId).read();
        if (rx) {
          await prescriptionsContainer.items.upsert({
            ...rx,
            verification_status: decision === "approve" ? "verified" : "rejected",
            reviewedAt: now,
            reviewedBy: pharmacyId,
            rejectionReason: decision === "reject" ? reason : null,
          });
        }
      } catch (rxErr) {
        console.warn("Failed to update prescription review status:", rxErr);
      }
    }

    try {
      await notificationsContainer.items.upsert({
        id: crypto.randomUUID(),
        patientId: order.patientId,
        title: decision === "approve" ? "Prescription approved" : "Prescription not accepted",
        body: decision === "approve"
          ? `${pName} approved your prescription. Your order is being prepared.`
          : `${pName} could not accept your prescription: ${reason}. The prescription items were removed from your order. You can upload a new prescription or book a doctor.`,
        type: "system",
        read: false,
        createdAt: now,
      });
    } catch (notifErr) {
      console.warn("Failed to create prescription review notification:", notifErr);
    }

    const myItems = updatedItems.filter((i: any) => i.pharmacyId === pharmacyId);
    res.json({
      status: "OK",
      order: {
        ...updated,
        prescriptionReview: undefined,
        myPrescriptionReview: updated.prescriptionReview[pharmacyId],
        items: myItems,
        total_amount: myItems.reduce((sum: number, i: any) => sum + i.unit_price * i.quantity, 0),
        status: computeAggregateOrderStatus(myItems),
      },
    });
  } catch (err) {
    console.error("Prescription review error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/reset-password ──────────────────────────────────────
// Public — called by the pharmacy portal after OTP verified for password reset.
router.post("/reset-password", async (req: Request, res: Response) => {
  try {
    const { email, newPassword } = req.body;

    if (!email || !newPassword) {
      res.status(400).json({ error: "email and newPassword are required" });
      return;
    }

    if (newPassword.length < 8) {
      res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Require verified OTP for this email
    const { resources: otpDocs } = await otpCodesContainer.items
      .query({
        query:
          "SELECT * FROM c WHERE c.email = @email AND c.verified = true ORDER BY c.createdAt DESC OFFSET 0 LIMIT 1",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    if (!otpDocs.length) {
      res.status(403).json({ error: "OTP_NOT_VERIFIED" });
      return;
    }

    // This portal now serves both pharmacy and lab accounts under one login,
    // so look up the SuperTokens ID in whichever container actually owns
    // this email (id = supertokensId in both).
    const { resources: pharmacyDocs } = await pharmaciesContainer.items
      .query({
        query: "SELECT c.id FROM c WHERE c.email = @email",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    let supertokensId = pharmacyDocs[0]?.id;
    if (!supertokensId) {
      const { resources: labDocs } = await labServicesContainer.items
        .query({
          query: "SELECT c.id FROM c WHERE c.email = @email",
          parameters: [{ name: "@email", value: normalizedEmail }],
        })
        .fetchAll();
      supertokensId = labDocs[0]?.id;
    }

    if (!supertokensId) {
      res.status(404).json({ error: "USER_NOT_FOUND" });
      return;
    }

    const tokenResult = await EmailPassword.createResetPasswordToken(
      "public",
      supertokensId,
      normalizedEmail
    );

    if (tokenResult.status !== "OK") {
      res.status(500).json({ error: "RESET_TOKEN_FAILED" });
      return;
    }

    const resetResult = await EmailPassword.resetPasswordUsingToken(
      "public",
      tokenResult.token,
      newPassword
    );

    if (resetResult.status !== "OK") {
      res.status(500).json({ error: "RESET_FAILED", detail: resetResult.status });
      return;
    }

    try {
      await otpCodesContainer.item(otpDocs[0].id, otpDocs[0].email).delete();
    } catch {
      // ignore — TTL will clean it up
    }

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Pharmacy reset-password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── PATCH /api/pharmacy/notifications ────────────────────────────────────────
// Persists the pharmacy's notification preferences (per-notification-type
// email/sms toggles, shown in Settings > Notifications).
router.patch("/notifications", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  const pharmacyId = req.session!.getUserId();
  const { preferences } = req.body;

  try {
    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "Pharmacy not found." }); return; }

    const updated = {
      ...pharmacy,
      notificationPreferences: {
        ...(pharmacy.notificationPreferences ?? {}),
        ...(preferences ?? {}),
      },
      updatedAt: new Date().toISOString(),
    };

    await pharmaciesContainer.items.upsert(updated);
    res.json({ status: "OK", notificationPreferences: updated.notificationPreferences });
  } catch (err) {
    console.error("Pharmacy notifications update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/pharmacy/change-password ───────────────────────────────────────
router.post("/change-password", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  const pharmacyId = req.session!.getUserId();
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: "currentPassword and newPassword are required" });
    return;
  }
  if (newPassword.length < 8) {
    res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
    return;
  }

  try {
    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "USER_NOT_FOUND" }); return; }

    const signInResult = await EmailPassword.signIn("public", pharmacy.email, currentPassword);
    if (signInResult.status !== "OK") {
      res.status(403).json({ error: "WRONG_PASSWORD" });
      return;
    }

    const tokenResult = await EmailPassword.createResetPasswordToken("public", pharmacyId, pharmacy.email);
    if (tokenResult.status !== "OK") { res.status(500).json({ error: "RESET_TOKEN_FAILED" }); return; }

    const resetResult = await EmailPassword.resetPasswordUsingToken("public", tokenResult.token, newPassword);
    if (resetResult.status !== "OK") { res.status(500).json({ error: "RESET_FAILED" }); return; }

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Pharmacy change-password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/pharmacy/2fa/status ──────────────────────────────────────────────
router.get("/2fa/status", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  const pharmacyId = req.session!.getUserId();
  try {
    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    res.json({ twoFactorEnabled: pharmacy?.twoFactorEnabled === true });
  } catch (err) {
    console.error("Pharmacy 2FA status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/pharmacy/2fa/enable ─────────────────────────────────────────────
router.post("/2fa/enable", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  const pharmacyId = req.session!.getUserId();
  try {
    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "Pharmacy not found." }); return; }
    await pharmaciesContainer.items.upsert({ ...pharmacy, twoFactorEnabled: true, updatedAt: new Date().toISOString() });
    res.json({ status: "OK", twoFactorEnabled: true });
  } catch (err) {
    console.error("Pharmacy 2FA enable error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/pharmacy/2fa/disable ────────────────────────────────────────────
router.post("/2fa/disable", requireRole("pharmacy"), async (req: SessionRequest, res: Response) => {
  const pharmacyId = req.session!.getUserId();
  try {
    const { resource: pharmacy } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    if (!pharmacy) { res.status(404).json({ error: "Pharmacy not found." }); return; }
    await pharmaciesContainer.items.upsert({ ...pharmacy, twoFactorEnabled: false, updatedAt: new Date().toISOString() });
    res.json({ status: "OK", twoFactorEnabled: false });
  } catch (err) {
    console.error("Pharmacy 2FA disable error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;

