# Central medicine catalogue — hand-off

Branch: `feature/central-medicine-catalogue` (backend repo `Wellness-Backend`, contains backend + admin-portal + pharmacy-portal). The patient app is a separate repo (`Methuselah-Ventures/Wellness`), branch `feature/central-catalogue-nearest-pharmacy`.

## The idea

1. **Admin** keeps one central list of medicines **by composition only**: active ingredient(s) + strength + form (e.g. "Paracetamol 500mg Tablet"). **No brands and no prices** in the catalogue — brands and prices differ between pharmacies.
2. **Pharmacy onboarding:** the pharmacy uploads a stock file (PDF / Excel / CSV). Rows that match a composition are pre-ticked (a brand in the file, e.g. "Panadol 500mg", is matched to its composition "Paracetamol 500mg" — same strength required). For every ticked composition the pharmacy enters **its own brand and its own price** (prefilled from the file when present). Rows that match nothing become **requests** to the admin; a request carries the pharmacy's name for it (usually a brand) and its price; the admin approves it by entering the composition, merges it into an existing composition, or rejects it with a reason.
3. **Patient app:** the patient orders by composition. The system picks the **nearest pharmacy that has it in stock**; if none is near, it widens the search (5 → 15 → 30 → 60 km); if none at all, the item is **out of stock**. The price shown while browsing is that nearest pharmacy's price (an estimate for the cart); after checkout routes the cart, the fulfilling pharmacy's real brand and unit price replace it and totals follow. The patient never sees pharmacy names (already done in the app on `feature/hide-pharmacy-name`).
4. **Everything is mocked for the demo**: patient location comes from preset areas, pharmacies are seeded with fixed coordinates. No real GPS or SMS.

Prescription-only items follow the same routing; the existing flow (prescription upload + pharmacy review) is unchanged. Each composition keeps its `requiresPrescription` flag.

> **Model change (2026-12-02):** an earlier version of this branch had one admin-set price per medicine and pharmacies only ticked. That was replaced by the composition-only catalogue above. Anything in older notes or commits that talks about "admin price" is out of date.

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
| **Admin portal: Medicine Requests** inbox (Pending/Added/Merged/Rejected tabs; add the composition, merge with suggested matches, reject with reason) | `admin-portal/app/dashboard/medicine-requests/page.tsx` |
| Admin sidebar entries + red pending-count badge | `admin-portal/components/Sidebar.tsx` |

New Cosmos containers: `catalogMedicines` (/id), `medicineRequests` (/pharmacyId). A pharmacy's ticked item is a normal `pharmacyProducts` row with a `catalogId` and id `{pharmacyId}_cat_{catalogId}`, so orders, prescription review and the pharmacy order screens keep working untouched. Pharmacy docs get `coordinates: {lat, lng}`.

**Rule enforced server-side:** `PUT /api/pharmacy/products/:id` on a catalogue-linked item only changes `inStock`.

## API reference

All JSON. Roles in brackets.

**Admin** `/api/admin/catalogue` [admin]
- `GET /?includeRetired=true` → `{medicines}`
- `POST /` body `{name (the composition), strength?, form?, category?, requiresPrescription?, description?, productSummary?, ...}` → 201; 409 if same composition+strength exists. No price, no brand.
- `PUT /:id` same fields; composition details sync to every linked pharmacy row (never their brand or price) → `{medicine, pharmaciesUpdated}`. `status: "retired"` marks it out of stock everywhere.
- `POST /import` body `{medicines: [...]}` (max 2000; parse the CSV in the browser) → `{created, skipped, invalid:[{row,error}]}`
- `GET /requests/list?status=pending|approved|merged|rejected` → `{requests}` (each has the pharmacy's `name` for it, `price`, `pharmacyName`)
- `POST /requests/:pharmacyId/:id/approve` body `{name (the composition — required, the request's own name is usually a brand), strength?, form?, category?, requiresPrescription?, adminNote?}` → creates the composition and stocks it for the requesting pharmacy under *its* brand and price. 400 if an older request has no price.
- `POST /requests/:pharmacyId/:id/merge` body `{catalogId}` — stocks the pharmacy under that composition with its brand and price
- `POST /requests/:pharmacyId/:id/reject` body `{reason}` (required)

**Pharmacy** `/api/pharmacy/inventory` [pharmacy]
- `GET /catalogue` → `{medicines:[{id,name (composition),strength,form,category,requiresPrescription,selected,brandName,manufacturer,price}]}` (brand/price/pack size `numberOfTablets` are this pharmacy's own, null if not ticked)
- `PUT /selection` body `{items:[{catalogId, brandName?, price, manufacturer?, numberOfTablets?}]}` — the **complete** ticked set; unticked linked items are removed. A new item needs a price: otherwise nothing is saved and it returns 400 `PRICE_REQUIRED` (or `INVALID_PRICE`) with `catalogIds`. An existing item may omit price/brand to keep them; an empty brand means "sold under the composition name".
- `POST /read-stock-file` multipart `file` (PDF/photo) → `{rows:[{name,strength,form,price}]}` (Gemini; rate limited)
- `POST /match` body `{rows:[{name,strength?,form?,price?}]}` (max 5000) → `{matched:[{row,match:"exact"|"fuzzy",catalogId}], unmatched:[row]}`. Brand names are resolved to compositions via `utils/medicineBrands.ts`; a combination brand or a strength not in the catalogue is never guessed. Saves nothing.
- `POST /requests` body `{items:[{name, price, strength?, form?, category?, requiresPrescription?, note?}]}` → `{created, alreadyRequested, alreadyInCatalogue, invalid}` (`invalid` includes rows with no price)
- `GET /requests` → this pharmacy's requests + outcomes

**Patient** `/api/pharmacy`
- `GET /demo-locations` → `{locations:[{id,label,lat,lng}]}` (marina, deira, jumeirah, sharjah)
- `GET /central-catalogue?search=&category=&demoLocation=marina` (or `lat=&lng=`) → medicines (one per composition) in the existing app `Medicine` shape (no pharmacy fields), `in_stock` = someone in range has it, `price` = the price at the pharmacy that would fulfil it
- `POST /route-cart` [patient] body `{items:[{catalog_id,quantity}], demoLocation|location}` → `{packages:[{package,distanceKm,items:[{catalog_id,quantity,name,unit_price}]}], outOfStock:[catalogId]}` (preview only; `name` = the fulfilling pharmacy's brand, `unit_price` = its price)
- `GET /compositions?search=&limit=&external=true` → catalogue compositions for the doctor's prescribing search (brand names are mapped to their composition; `external=true` adds RxNorm reference-only entries)
- `POST /orders` [patient] — items may now be `{catalog_id, quantity}` plus `demoLocation` or `location:{lat,lng}`. Returns 400 `LOCATION_REQUIRED`, or 409 `OUT_OF_STOCK` with `outOfStock:[...]` (nothing is ordered). Otherwise the normal order, items split per pharmacy.

## Status: everything in the plan is built — it needs testing

All three workstreams are implemented and typecheck, but **none of the UI has been clicked through in a browser or run on a device**, and the database layer has no automated tests. What is left is verification, hardening and a few decisions.

### What exists beyond the backend
- **Admin portal** (`admin-portal/`): Medicine Catalog page — compositions only (table, filters, add/edit/retire, CSV import + template; no brand, no price), Medicine Requests inbox (shows the pharmacy's brand + price; approve by entering the composition / merge into an existing composition / reject with reason), sidebar entries + pending badge.
- **Pharmacy portal** (`pharmacy-portal/`):
  - `app/dashboard/stock/page.tsx` "My Stock": upload Excel/CSV (parsed in the browser by `lib/stockFile.ts`, library `read-excel-file`) or PDF/photo (server-side via `POST /api/pharmacy/inventory/read-stock-file`, Gemini). Compositions found in the file are pre-ticked with the file's name as the pharmacy's **brand** and the file's price (if any); fuzzy matches are flagged "Check this". Each ticked row has editable **brand** and **price** inputs; saving is blocked until every ticked row has a price ("Missing a price" filter). Unmatched rows go to a "Not in our catalogue" list (each with a price box) with a bulk **Request to add**. Shows the pharmacy's requests and outcome. Warns on unsaved changes.
  - Sidebar "Add Product" is now "My Stock" for pharmacies (labs unchanged). Inventory/dashboard "Add Product" links point to My Stock for pharmacies.
  - `components/StockSetupBanner.tsx` on the dashboard: first-run prompt until the pharmacy has ticked something and set a location.
  - `components/LocationPicker.tsx` (preset areas from `GET /demo-locations` + manual lat/lng) in Settings and in registration; backend stores `coordinates` on the pharmacy (register, `PUT /me`, admin create).
  - A catalogue-linked product's edit page now says "managed by the admin" instead of offering price/name editing (backend refuses those edits anyway).
- **Patient app** (`D:\wellness`, branch `feature/central-catalogue-nearest-pharmacy`, built on top of `feature/hide-pharmacy-name`, so it also contains the "no pharmacy name" change):
  - Medicine list/search/details read `GET /central-catalogue` (+ `/:id`); `utils/deliveryLocation.ts` + `context/DeliveryLocationContext.tsx` hold the delivery area (persisted); `components/medicine/DeliveryLocationPicker.tsx` is on the medicine home, search and checkout.
  - Cards show **Out of stock** when nobody in range has it. The list shows compositions; the price is that of the nearest pharmacy that has it.
  - Checkout shows the fulfilling pharmacy's brand next to the composition ("Panadol (Paracetamol 500mg)") and its price; the cart's prices are replaced by the routed ones (`CartContext.applyRoutedMedicines`), so order summary and payment totals match.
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
- **Tests:** `setPharmacySelection`, request create/approve/merge, `syncCatalogToProducts`, and the new routes have no automated tests (need a fake Cosmos; the pure logic — routing, brand/composition matching, stock-row cleanup, catalogue rules and selection validation — is tested, 73 backend tests total).
- **Sample demo files** (`demo-stock.xlsx`, a PDF) are not made yet.
- **Seeded pharmacies have no logins.** To demo the pharmacy portal you need a real pharmacy account; run `migrateToCentralCatalogue.ts --demo-locations` or set its location in Settings.
- **Pharmacy location is required at sign-up** (portal validation) and My Stock shows a red "Patients can't find your pharmacy yet" warning if it is missing (a pharmacy with no coordinates is never routed to). Admin-created pharmacies may still lack one.
- **Existing stock keeps showing until the catalogue is used:** while the central catalogue has no active compositions, the patient app falls back to the old per-pharmacy list (`GET /central-catalogue/status`). Once compositions exist, only catalogue medicines are shown: run `migrateToCentralCatalogue.ts` (dry run first) to bring existing pharmacy products across, or have pharmacies tick their stock.
- **Pharmacies can request a missing medicine by hand** (My Stock → "Can't find a medicine? Request it": name, strength, form, price, pack size, prescription flag, note); pack size carries through admin approval.
- **Onboarding is a prompt, not a gate:** a newly approved pharmacy sees the dashboard banner, but nothing forces the upload. If a hard gate is wanted, redirect to `/dashboard/stock` until `selected` is non-empty.
- **Doctor/consultation orders and chat suggestions are routed too** (done):
  - **Prescribing by composition:** the doctor portal's medicine search (`components/video-call/AddMedicines.tsx`) now calls `GET /api/pharmacy/compositions` and saves `catalogId` on the EMR medicine (no pharmacy product is picked). Older prescriptions with only a `productId` still work (mapped to their composition, else kept as the product the doctor chose).
  - **Exact amount:** `POST /api/appointments/:id/order-medicines/preview` (body `{medicineIds?, demoLocation|location}`) returns per-line brand, packs, pack size, unit price, line total, availability and a subtotal. It and the real order (`POST .../order-medicines`) both call `planConsultOrder` (`services/centralCatalogue.ts`), so the amount shown is the amount charged. The patient app's prescription screen (`diagnostics-medication.tsx`) uses it and re-asks when the selection or delivery area changes; unavailable medicines are flagged and left out. `order-medicines` returns `409 OUT_OF_STOCK` if something became unavailable, and `400 LOCATION_REQUIRED` for composition-prescribed medicines sent without a location.
  - **Pack size:** a pharmacy records the units per pack for each brand it stocks ("10 Tablets"; `numberOfTablets` on `PUT /selection`, a "Pack size" column in My Stock, auto-filled from a "Pack size" column in uploaded files). A prescription of N units becomes `ceil(N / packSize)` packs **of the pharmacy that fulfils it**, so the same prescription needs different pack counts at different pharmacies. No pack size means one pack.
  - **Chat suggestions** (`utils/pharmacyCatalogue.ts`) resolve to catalogue compositions that are orderable near the patient, falling back to the old product search for anything not yet catalogued; the chat request carries `demoLocation`.
  - Remaining small gaps: VAT/consultation fee maths on the post-consultation screens is unchanged; an order placed after prices change between preview and payment is charged at the new price.
- **Pharmacy `POST /api/pharmacy/products`** (add your own product) still exists in the backend, though the portal no longer links to it for pharmacies; decide whether to remove it.
- **Catalogue is global**, not per organisation (pharmacy availability is still scoped to the org's pharmacies).
- **Price shown while browsing is an estimate**: it is the nearest pharmacy's price for one unit. When several items are consolidated into one package the fulfilling pharmacy can differ from each item's nearest one, so the final price is only certain after checkout routes the cart.
- **Manufacturer / image** are not in the catalogue any more (brand-specific); the pharmacy product can still carry a `manufacturer`. Pack size is recorded per pharmacy product (see above).
- **Real GPS** is implemented in the patient app (`expo-location`, "Use my current location" in the delivery-area picker); presets remain as a fallback. The app sends `location: {lat,lng}` in request bodies and `lat`/`lng` in query strings. `expo-location` is a native module: dev/production builds need a rebuild (Expo Go already includes it).
- **Excel `.xls`** (old format) is not read; the portal asks for `.xlsx`/CSV. Admin catalogue import is CSV only.
- The edit page for pharmacies' *legacy* (non-catalogue) products is unchanged.

## Running the demo data

```
cd backend
npx ts-node src/scripts/seedCentralCatalogueDemo.ts            # dry run
npx ts-node src/scripts/seedCentralCatalogueDemo.ts --apply
npx ts-node src/scripts/seedCentralCatalogueDemo.ts --reset    # remove it
```
Do this against a dev/demo database, not production. It makes ~54 compositions, 5 pharmacies (`demo-ph-*`, no logins) and the stock links; each pharmacy sells its own brand of some compositions (e.g. Panadol / Adol / Calpol for Paracetamol 500mg) at its own price (±10% around a reference).

To bring real existing medicines in instead: `migrateToCentralCatalogue.ts` (dry run first, then `--apply`; `--demo-locations` gives coordinate-less pharmacies a demo location).

### Demo script (what the seed is built for)
1. Location **Marina** → Paracetamol 500mg: served by the Marina pharmacy.
2. Switch to **Deira** → same medicine: served by the Deira pharmacy.
3. Marina → **Metformin 500mg**: not stocked nearby, falls back to Deira.
4. Marina → **Insulin Glargine**: only Sharjah has it; far fallback (needs a prescription).
5. **Isotretinoin 20mg**: only the remote pharmacy has it → out of stock for everyone.
6. **Amoxicillin 500mg + Metformin 500mg** in one cart from Marina → two packages.
7. Pharmacy onboarding: upload a sample stock file → matched items pre-ticked, 2 unmatched requested → admin approves one with a price → it appears in that pharmacy's ticks. (Create `demo-stock.xlsx`/`.pdf` sample files for this; not made yet.)

### Consultation demo (prescription ordered from the nearest pharmacy)
1. Seed the catalogue and pharmacies (above), then create a finished consultation for your demo patient (their SuperTokens user id = the `id` of their `patients` document):
   ```
   cd backend
   npx ts-node src/scripts/seedDemoConsultation.ts --patient <patientUserId>            # dry run
   npx ts-node src/scripts/seedDemoConsultation.ts --patient <patientUserId> --apply
   ```
   It creates `demo-consult-<patientId>` with a prescription of Paracetamol 500mg ×21, Metformin 500mg ×60, Amoxicillin 500mg ×21, Isotretinoin 20mg ×30 and a free-text remedy, all by composition. `--reset` removes it.
2. In the patient app open `/diagnostics-medication?appointmentId=demo-consult-<patientId>` (from consultation-complete, or a deep link).
3. With the delivery area **Dubai Marina**: Paracetamol is supplied as Panadol in **3 packs of 10**; Metformin falls back to the Deira pharmacy (not stocked in Marina); Amoxicillin is Marina-only; **Isotretinoin shows "Not available near you right now"** and is left out of the amount.
4. Switch the area to **Deira**: the same Paracetamol prescription becomes Calpol in **2 boxes of 20** at a different price — different brand, price and pack size, same prescription. The amount card updates.
5. Continue/pay: the order is placed with exactly the previewed lines and total (check the pharmacy portal's Orders for each package).
6. In the doctor portal, the in-call "Add Medicines" search now lists compositions ("Paracetamol 500mg", or type a brand like "Panadol") and shows "Prescribe by composition — the patient's nearest pharmacy supplies it".

## Working rules
- Never commit secrets or `.env` values; no real patient data. Ask before pushing, deploying or changing Cloud Run settings.
- Run `npm test` in `backend/` (all must pass). New backend logic gets `node:test` tests next to it.
- The deployed Cloud Run backend is an older build; new routes 404 there until it is redeployed — test locally against a dev database first.
- Branches: backend work on `feature/central-medicine-catalogue`; split further per workstream if helpful (e.g. `feature/catalogue-admin-ui`).
