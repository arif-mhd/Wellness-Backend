# Central medicine catalogue — hand-off

Branch: `feature/central-medicine-catalogue` (backend repo `Wellness-Backend`, contains backend + admin-portal + pharmacy-portal). The patient app is a separate repo (`Methuselah-Ventures/Wellness`), branch `feature/central-catalogue-nearest-pharmacy`.

## The idea

1. **Admin** keeps one central medicine list. Each medicine has one price, set by admin. Pharmacies never set prices.
2. **Pharmacy onboarding:** the pharmacy uploads a stock file (PDF / Excel / CSV). Medicines that match the central list are pre-ticked on a checklist; the pharmacy reviews and saves. Medicines in the file that are *not* in the list become **requests** to the admin (approve with price / merge into an existing item / reject with reason).
3. **Patient app:** the patient orders from the central list. The system picks the **nearest pharmacy that has it in stock**; if none is near, it widens the search (5 → 15 → 30 → 60 km); if none at all, the item is **out of stock**. The patient never sees pharmacy names (already done in the app on `feature/hide-pharmacy-name`).
4. **Everything is mocked for the demo**: patient location comes from preset areas, pharmacies are seeded with fixed coordinates. No real GPS or SMS.

Prescription-only items follow the same routing; the existing flow (prescription upload + pharmacy review) is unchanged. Each medicine keeps its `requiresPrescription` flag.

## Backend pieces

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

## Status: everything in the plan is built — it needs testing

All three workstreams are implemented and typecheck, but **none of the UI has been clicked through in a browser or run on a device**, and the database layer has no automated tests. What is left is verification, hardening and a few decisions.

### What exists beyond the backend
- **Admin portal** (`admin-portal/`): Medicine Catalog page (table, filters, add/edit/retire, CSV import + template), Medicine Requests inbox (approve at a price / merge with suggested matches / reject with reason), sidebar entries + pending badge.
- **Pharmacy portal** (`pharmacy-portal/`):
  - `app/dashboard/stock/page.tsx` "My Stock": upload Excel/CSV (parsed in the browser by `lib/stockFile.ts`, library `read-excel-file`) or PDF/photo (server-side via `POST /api/pharmacy/inventory/read-stock-file`, Gemini), matched medicines are pre-ticked ("Matched from your file" / "Check this" for fuzzy matches), unmatched ones go to a "Not in our catalogue" list with a bulk **Request to add**, then **Save stock** (`PUT /selection`). Shows the pharmacy's requests and their outcome. Warns on unsaved changes.
  - Sidebar "Add Product" is now "My Stock" for pharmacies (labs unchanged). Inventory/dashboard "Add Product" links point to My Stock for pharmacies.
  - `components/StockSetupBanner.tsx` on the dashboard: first-run prompt until the pharmacy has ticked something and set a location.
  - `components/LocationPicker.tsx` (preset areas from `GET /demo-locations` + manual lat/lng) in Settings and in registration; backend stores `coordinates` on the pharmacy (register, `PUT /me`, admin create).
  - A catalogue-linked product's edit page now says "managed by the admin" instead of offering price/name editing (backend refuses those edits anyway).
- **Patient app** (`D:\wellness`, branch `feature/central-catalogue-nearest-pharmacy`, built on top of `feature/hide-pharmacy-name`, so it also contains the "no pharmacy name" change):
  - Medicine list/search/details read `GET /central-catalogue` (+ `/:id`); `utils/deliveryLocation.ts` + `context/DeliveryLocationContext.tsx` hold the delivery area (persisted); `components/medicine/DeliveryLocationPicker.tsx` is on the medicine home, search and checkout.
  - Cards show **Out of stock** when nobody in range has it.
  - Checkout calls `POST /route-cart` and groups into Package 1, 2… (no pharmacy names); items nobody stocks are shown in a red box and the Proceed button becomes "Remove unavailable items".
  - Payment sends catalogue items as `{catalog_id}` plus `demoLocation`; a `409 OUT_OF_STOCK` sends the patient back to the cart. Items added from chat/consultation (not catalogue) keep their product id and travel as one extra package (backend accepts mixed carts).
  - i18n added in en/ar/es/fr (`deliveryLocation.*`, new `buymedcheckout.*` keys). Arabic/Spanish/French strings were written by Claude — have a native speaker glance at them.

### First thing to do: run it end to end
1. Backend against a **dev** database, with `GEMINI_API_KEY` set (needed only for PDF/photo reading).
2. `npx ts-node src/scripts/seedCentralCatalogueDemo.ts --apply` (see below).
3. Admin portal: add a medicine, edit its price, import `CSV_TEMPLATE`.
4. Pharmacy portal: log in as a real approved pharmacy, upload a sample file (a CSV is enough), check ticks, request a missing one, save; confirm the admin sees the request and can approve/merge/reject it, and that the pharmacy then has it ticked.
5. Patient app: run the demo script below.

### Known gaps / decisions for the team
- **Tests:** `setPharmacySelection`, request create/approve/merge, `syncCatalogToProducts`, and the new routes have no automated tests (need a fake Cosmos; the pure logic — routing, matching, stock-row cleanup — is tested, 60 tests total).
- **Sample demo files** (`demo-stock.xlsx`, a PDF) are not made yet.
- **Seeded pharmacies have no logins.** To demo the pharmacy portal you need a real pharmacy account; run `migrateToCentralCatalogue.ts --demo-locations` or set its location in Settings.
- **Onboarding is a prompt, not a gate:** a newly approved pharmacy sees the dashboard banner, but nothing forces the upload. If a hard gate is wanted, redirect to `/dashboard/stock` until `selected` is non-empty.
- **Doctor/consultation orders** (`POST /api/appointments/:id/order-medicines`, `utils/pharmacyOrders.ts`) and **chat suggestions** still use per-product ids and are not nearest-pharmacy routed. Suggested follow-up: resolve those to catalogue items and route them too.
- **Pharmacy `POST /api/pharmacy/products`** (add your own product) still exists in the backend, though the portal no longer links to it for pharmacies; decide whether to remove it.
- **Catalogue is global**, not per organisation (price shown in the default currency; pharmacy availability is still scoped to the org's pharmacies).
- **Real GPS** is not implemented: the app sends a preset area id (`demoLocation`). The backend already accepts `location: {lat,lng}`; the app would need location permission + sending coordinates instead.
- **Excel `.xls`** (old format) is not read; the portal asks for `.xlsx`/CSV. Admin catalogue import is CSV only.
- The edit page for pharmacies' *legacy* (non-catalogue) products is unchanged.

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
