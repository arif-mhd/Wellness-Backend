# Central medicine catalogue — hand-off

Branch: `feature/central-medicine-catalogue` (backend repo `Wellness-Backend`). The patient app is a separate repo (`Methuselah-Ventures/Wellness`), branch from `chatbot/handoff` there.

## The idea

1. **Admin** keeps one central medicine list. Each medicine has one price, set by admin. Pharmacies never set prices.
2. **Pharmacy onboarding:** the pharmacy uploads a stock file (PDF / Excel / CSV). Medicines that match the central list are pre-ticked on a checklist; the pharmacy reviews and saves. Medicines in the file that are *not* in the list become **requests** to the admin (approve with price / merge into an existing item / reject with reason).
3. **Patient app:** the patient orders from the central list. The system picks the **nearest pharmacy that has it in stock**; if none is near, it widens the search (5 → 15 → 30 → 60 km); if none at all, the item is **out of stock**. The patient never sees pharmacy names (already done in the app on `feature/hide-pharmacy-name`).
4. **Everything is mocked for the demo**: patient location comes from preset areas, pharmacies are seeded with fixed coordinates. No real GPS or SMS.

Prescription-only items follow the same routing; the existing flow (prescription upload + pharmacy review) is unchanged. Each medicine keeps its `requiresPrescription` flag.

## Already built (backend, commit `f8e210e` + the demo seed)

| Piece | File |
|---|---|
| Routing logic (pure, tested) | `backend/src/utils/pharmacyRouting.ts` (+ `.test.ts`) |
| Upload-row → catalogue matching (pure, tested) | `backend/src/utils/catalogMatching.ts` (+ `.test.ts`) |
| Distance + demo locations | `backend/src/utils/geo.ts` |
| DB service (select/sync/requests/routing) | `backend/src/services/centralCatalogue.ts` |
| Admin API | `backend/src/routes/adminCatalogue.ts` → `/api/admin/catalogue` |
| Pharmacy API | `backend/src/routes/pharmacyInventory.ts` → `/api/pharmacy/inventory` |
| Patient API | `backend/src/routes/centralCatalogue.ts` → `/api/pharmacy/...` |
| Orders accept `catalog_id` | `backend/src/routes/medicineOrders.ts` (`POST /api/pharmacy/orders`) |
| Migration of existing medicines (dry run by default) | `backend/src/scripts/migrateToCentralCatalogue.ts` |
| Demo seed (dry run by default, `--reset` undoes) | `backend/src/scripts/seedCentralCatalogueDemo.ts` |
| **Admin portal: Medicine Catalog** page (table, search/filters, add/edit, retire, CSV import + template) | `admin-portal/app/dashboard/medicine-catalog/page.tsx`, `csv.ts` |
| **Admin portal: Medicine Requests** inbox (Pending/Added/Merged/Rejected tabs; add at a price, merge with suggested matches, reject with reason) | `admin-portal/app/dashboard/medicine-requests/page.tsx` |
| Admin sidebar entries + red pending-count badge | `admin-portal/components/Sidebar.tsx` |

New Cosmos containers: `catalogMedicines` (/id), `medicineRequests` (/pharmacyId). A pharmacy's ticked item is a normal `pharmacyProducts` row with a `catalogId` and id `{pharmacyId}_cat_{catalogId}`, so orders, prescription review and the pharmacy order screens keep working untouched. Pharmacy docs get `coordinates: {lat, lng}`.

**Rule enforced server-side:** `PUT /api/pharmacy/products/:id` on a catalogue-linked item only changes `inStock`.

## API reference

All JSON. Roles in brackets.

**Admin** `/api/admin/catalogue` [admin]
- `GET /?includeRetired=true` → `{medicines}`
- `POST /` body `{name, strength?, form?, category?, price, requiresPrescription?, genericName?, brandNames?, manufacturer?, description?, numberOfTablets?, imageUrl?, ...}` → 201; 409 if same name+strength exists
- `PUT /:id` same fields; price change syncs to every pharmacy row → `{medicine, pharmaciesUpdated}`. `status: "retired"` marks it out of stock everywhere.
- `POST /import` body `{medicines: [...]}` (max 2000; parse the CSV/Excel in the browser) → `{created, skipped, invalid:[{row,error}]}`
- `GET /requests/list?status=pending|approved|merged|rejected` → `{requests}`
- `POST /requests/:pharmacyId/:id/approve` body `{price (required), ...field overrides, adminNote?}` → creates the item and stocks it for the requesting pharmacy
- `POST /requests/:pharmacyId/:id/merge` body `{catalogId}`
- `POST /requests/:pharmacyId/:id/reject` body `{reason}` (required)

**Pharmacy** `/api/pharmacy/inventory` [pharmacy]
- `GET /catalogue` → `{medicines:[{id,name,strength,form,category,requiresPrescription,price,selected}]}`
- `PUT /selection` body `{catalogIds:[...]}` — the **complete** ticked set; unticked linked items are removed
- `POST /match` body `{rows:[{name,strength?,form?}]}` (max 5000) → `{matched:[{row,match:"exact"|"fuzzy",catalogId}], unmatched:[row]}`. Saves nothing.
- `POST /requests` body `{items:[{name,strength?,form?,category?,requiresPrescription?,note?}]}` → `{created, alreadyRequested, alreadyInCatalogue, invalid}`
- `GET /requests` → this pharmacy's requests + outcomes

**Patient** `/api/pharmacy`
- `GET /demo-locations` → `{locations:[{id,label,lat,lng}]}` (marina, deira, jumeirah, sharjah)
- `GET /central-catalogue?search=&category=&demoLocation=marina` (or `lat=&lng=`) → medicines in the existing app `Medicine` shape (no pharmacy fields), `in_stock` = someone in range has it
- `POST /route-cart` [patient] body `{items:[{catalog_id,quantity}], demoLocation|location}` → `{packages:[{package,distanceKm,items}], outOfStock:[catalogId]}` (preview only)
- `POST /orders` [patient] — items may now be `{catalog_id, quantity}` plus `demoLocation` or `location:{lat,lng}`. Returns 400 `LOCATION_REQUIRED`, or 409 `OUT_OF_STOCK` with `outOfStock:[...]` (nothing is ordered). Otherwise the normal order, items split per pharmacy.

## Still to build

Suggested split so two people don't collide: **Workstream A2** (pharmacy portal, this repo) and **Workstream B** (patient app, other repo). Workstream A1 (admin portal) is finished. They only meet at the API above.

### A1. Admin portal — DONE
Built and typechecked, **not yet browser-tested** (the first person to run it should click through: add a medicine, edit a price, import `CSV_TEMPLATE`, then approve/merge/reject a request created from the pharmacy side or via the API). Notes for whoever touches it next:
- Catalogue import takes **CSV only** (parsed in the browser, `csv.ts`). Excel files must be saved as CSV first; adding real `.xlsx` support there is optional (same library choice as the pharmacy upload, see A2).
- The list prices are shown in the default org currency (the catalogue is global, not per organisation).
- `GET /api/admin/catalogue/requests/list` now also returns `pharmacyName` on each request.
- Not done / optional: pagination (fine up to a few thousand rows), a stock-per-medicine count column, an "undo" for a merged request.

### A2. Pharmacy portal (`pharmacy-portal/`)
- **Onboarding step "Your stock"**: upload PDF/Excel/CSV.
  - CSV/Excel: parse in the browser (add a spreadsheet library — avoid the unmaintained `xlsx` package from npm; `exceljs` or similar). Columns: name, strength (optional), form (optional); let the user map columns if headers differ.
  - PDF: needs a backend endpoint that reads it with Gemini, same pattern as `backend/src/utils/clinicLicense.ts` (`extractLicense`) — returns `rows:[{name,strength,form}]`. Add e.g. `POST /api/pharmacy/inventory/read-stock-file` (multer, rate limited), then feed the rows to `/match`.
  - Show the **whole catalogue as a checklist**: matched rows pre-ticked (badge "auto-matched" / "check this"), everything else untickable-by-default, searchable. Unmatched file rows go in a "Not in our catalogue" section with a **Request to add** button (bulk) → `POST /requests`. Save → `PUT /selection`.
  - Prices shown read-only (admin's).
- Same checklist reachable later from the portal (edit ticks, re-upload).
- Replace the existing "Add product" form with "Request a medicine" (→ `POST /requests`), and show request status from `GET /requests`. Catalogue-linked rows should hide price/name editing and keep only the in-stock toggle (the backend already refuses the rest).
- Add a **location** field to pharmacy profile/registration (coordinates, or a dropdown of the demo areas for now). Backend currently reads `coordinates` off the pharmacy doc; `PUT /api/pharmacy/me` and `POST /api/admin/pharmacy` need to accept and validate it (`isLatLng` in `utils/geo.ts`).

### B. Patient app (`D:\wellness`, branch from `chatbot/handoff`)
- Medicine screens read `GET /central-catalogue` instead of `GET /catalogue` (`services/pharmacyService.ts`, `getMedicines`/`getMedicine`; screens under `app/(buy-medicines)/`). Same `Medicine` shape; `pharmacyName` is no longer sent.
- **Demo location picker** (a small selector on the medicine home/checkout; options from `GET /demo-locations`; persist the choice in context). Pass `demoLocation` on catalogue and order calls. Keep a flag so real GPS can replace it later.
- Cart: store `catalog_id` (= medicine `id`). `checkout.tsx` currently groups by `pharmacyName` — group from `POST /route-cart` packages instead (Package 1, Package 2…; no pharmacy names).
- Place order with `{catalog_id, quantity}` items + location. Handle 409 `OUT_OF_STOCK` (show which items; let the patient remove them) and 400 `LOCATION_REQUIRED`.
- Out-of-stock presentation on cards when `in_stock` is false (already supported by the card component).
- Add i18n keys to all four locale files (en, ar, es, fr). Doctor-prescribed orders (`POST /api/appointments/:id/order-medicines`, `utils/pharmacyOrders.ts`) still use per-product ids — decide with the team whether to route those too (suggested: yes, later).

### C. Backend leftovers (small)
- Admin pharmacy create / pharmacy `PUT /me`: accept `coordinates` (see A2).
- `read-stock-file` PDF endpoint (A2).
- Tests with a fake Cosmos for `setPharmacySelection`, request create/approve/merge, and price sync (the pure logic is tested; the DB layer and routes are **not** yet).
- Decide whether pharmacy-side `POST /products` is closed or kept for non-catalogue items; the plan is to route it through requests.
- Prescription-only edge: admin changing `requiresPrescription` syncs to linked rows (done) but existing open orders keep their own snapshot.

## Running the demo data

```
cd backend
npx ts-node src/scripts/seedCentralCatalogueDemo.ts            # dry run
npx ts-node src/scripts/seedCentralCatalogueDemo.ts --apply
npx ts-node src/scripts/seedCentralCatalogueDemo.ts --reset    # remove it
```
Do this against a dev/demo database, not production. It makes ~54 medicines, 5 pharmacies (`demo-ph-*`, no logins) and the stock links.

To bring real existing medicines in instead: `migrateToCentralCatalogue.ts` (dry run first, then `--apply`; `--demo-locations` gives coordinate-less pharmacies a demo location).

### Demo script (what the seed is built for)
1. Location **Marina** → Paracetamol 500mg: served by the Marina pharmacy.
2. Switch to **Deira** → same medicine: served by the Deira pharmacy.
3. Marina → **Metformin 500mg**: not stocked nearby, falls back to Deira.
4. Marina → **Insulin Glargine**: only Sharjah has it; far fallback (needs a prescription).
5. **Isotretinoin 20mg**: only the remote pharmacy has it → out of stock for everyone.
6. **Amoxicillin 500mg + Metformin 500mg** in one cart from Marina → two packages.
7. Pharmacy onboarding: upload a sample stock file → matched items pre-ticked, 2 unmatched requested → admin approves one with a price → it appears in that pharmacy's ticks. (Create `demo-stock.xlsx`/`.pdf` sample files for this; not made yet.)

## Working rules
- Never commit secrets or `.env` values; no real patient data. Ask before pushing, deploying or changing Cloud Run settings.
- Run `npm test` in `backend/` (all must pass). New backend logic gets `node:test` tests next to it.
- The deployed Cloud Run backend is an older build; new routes 404 there until it is redeployed — test locally against a dev database first.
- Branches: backend work on `feature/central-medicine-catalogue`; split further per workstream if helpful (e.g. `feature/catalogue-admin-ui`).
