import { pharmacyProductsContainer, pharmaciesContainer } from "../config/cosmos";
import { getPharmacyIdsForOrg } from "./orgScope";
import { buildInClause } from "./clinicScope";

export interface OrderItemInput {
  medicine_id: string;
  quantity: number;
}

// A shared order can span several pharmacies at once — each line item is
// fulfilled (and its progress tracked) independently by whichever pharmacy
// owns it, so status lives per item rather than once on the whole order.
//
// "prescription_review" — the item's pharmacy still has to review the
// patient's uploaded prescription before anything from it is dispensed.
// Every item a pharmacy holds in a shop order waits together when any one of
// them is prescription-only, so a single delivery never goes out half-reviewed.
//
// Delivery tracking is a plain forward-only sequence once confirmed:
// accepted -> packed -> out_for_delivery -> delivered, or failed at any point
// after being accepted. "shipped" is kept only so an older order already in
// that state still reads sensibly — nothing can be set to it any more.
export type OrderItemStatus =
  | "prescription_review"
  | "confirmed"
  | "accepted"
  | "packed"
  | "out_for_delivery"
  | "shipped"
  | "delivered"
  | "failed"
  | "cancelled";

export interface ValidatedOrderItem {
  medicine_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  pharmacyId: string;
  pharmacyName: string | null;
  image_url: string | null;
  numberOfTablets: string | null;
  requires_prescription: boolean;
  status: OrderItemStatus;
  /** Set when the pharmacy cancels this item after rejecting the prescription. */
  cancelReason?: string | null;
  /** Set when the pharmacy marks delivery as failed — why it couldn't be delivered. */
  failReason?: string | null;
}

export type ValidateItemsResult =
  | { ok: true; items: ValidatedOrderItem[]; total_amount: number }
  | { ok: false; error: string };

// Validates each requested item against live approved availability and
// computes the order total. Shared by the direct patient-initiated shop flow
// (POST /api/pharmacy/orders in medicineOrders.ts) and the EMR-driven
// consultation flow (POST /api/appointments/:id/order-medicines) so both
// enforce identical availability/price rules from one place.
//
// orgId scopes the lookup to the caller's own brand's pharmacies, exactly
// like GET /api/pharmacy/catalogue already does — without it, a patient
// could place a real order against another brand's pharmacy stock just by
// knowing (or guessing) a product id, bypassing the brand-isolation every
// browse/search endpoint already enforces.
//
// Pharmacies flag availability with a plain in-stock/out-of-stock toggle
// (inStock) rather than tracking exact counts, so there's no quantity-vs-
// stock comparison here — an order is only ever rejected for being
// completely out of stock, never for "not enough left."
export async function validateOrderItems(items: OrderItemInput[], orgId: string): Promise<ValidateItemsResult> {
  let total_amount = 0;
  const validatedItems: ValidatedOrderItem[] = [];
  const pharmacyNameCache: Record<string, string | null> = {};

  const orgPharmacyIds = await getPharmacyIdsForOrg(orgId);
  if (!orgPharmacyIds.length) {
    return { ok: false, error: "No pharmacy available for this account." };
  }
  const { clause: orgClause, parameters: orgParams } = buildInClause("c.pharmacyId", orgPharmacyIds);

  for (const item of items) {
    const { resources } = await pharmacyProductsContainer.items.query({
      query: `SELECT * FROM c WHERE c.id = @id AND c.status = 'approved' AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${orgClause}`,
      parameters: [{ name: "@id", value: item.medicine_id }, ...orgParams],
    } as any).fetchAll();

    if (!resources.length) {
      return { ok: false, error: `Product ${item.medicine_id} not found or unavailable` };
    }

    const product = resources[0];
    if (product.inStock === false) {
      return { ok: false, error: `${product.name} is currently out of stock` };
    }

    if (!(product.pharmacyId in pharmacyNameCache)) {
      const { resource: pharmacyDoc } = await pharmaciesContainer.item(product.pharmacyId, product.pharmacyId).read();
      pharmacyNameCache[product.pharmacyId] = pharmacyDoc?.pharmacyName ?? null;
    }

    validatedItems.push({
      medicine_id:  product.id,
      name:         product.name,
      quantity:     item.quantity,
      unit_price:   product.price,
      pharmacyId:   product.pharmacyId,
      pharmacyName: pharmacyNameCache[product.pharmacyId],
      image_url:    product.imageUrl ?? null,
      numberOfTablets: product.numberOfTablets ?? null,
      // Same fallback the catalogue uses for the patient-facing flag.
      requires_prescription: product.requiresPrescription ?? (product.category === "Prescription"),
      status:       "confirmed",
    });
    total_amount += product.price * item.quantity;
  }

  return { ok: true, items: validatedItems, total_amount };
}

export interface CartPreviewItem { medicine_id: string; quantity: number; name: string; unit_price: number }
export interface CartPreviewResult {
  packages: { package: number; items: CartPreviewItem[] }[];
  /** medicine_ids no longer real, approved and in stock. */
  outOfStock: string[];
}

// Checks each already-chosen cart line (a specific distributor's listing,
// picked by the patient when it was added) is still real, approved and in
// stock, and groups what's left by distributor for the checkout "Package
// 1/2…" display. Unlike validateOrderItems this never fails fast — every
// unavailable line is collected so the patient can be shown all of them at
// once — and it places no order.
export async function previewCart(items: OrderItemInput[], orgId: string): Promise<CartPreviewResult> {
  const orgPharmacyIds = await getPharmacyIdsForOrg(orgId);
  const outOfStock: string[] = [];
  const byPharmacy = new Map<string, CartPreviewItem[]>();
  if (orgPharmacyIds.length) {
    const { clause: orgClause, parameters: orgParams } = buildInClause("c.pharmacyId", orgPharmacyIds);
    for (const item of items) {
      const { resources } = await pharmacyProductsContainer.items.query({
        query: `SELECT * FROM c WHERE c.id = @id AND c.status = 'approved' AND c.inStock != false AND (NOT IS_DEFINED(c.flagged) OR c.flagged = false) AND ${orgClause}`,
        parameters: [{ name: "@id", value: item.medicine_id }, ...orgParams],
      } as any).fetchAll();
      const product = resources[0] as any;
      if (!product) { outOfStock.push(item.medicine_id); continue; }
      const arr = byPharmacy.get(product.pharmacyId) ?? [];
      arr.push({ medicine_id: product.id, quantity: item.quantity, name: product.name, unit_price: product.price });
      byPharmacy.set(product.pharmacyId, arr);
    }
  } else {
    outOfStock.push(...items.map((i) => i.medicine_id));
  }
  return {
    packages: [...byPharmacy.values()].map((packageItems, idx) => ({ package: idx + 1, items: packageItems })),
    outOfStock,
  };
}

// A shared order's own top-level `status` becomes a derived summary once
// items can be fulfilled independently — "confirmed"/"shipped"/"delivered"
// when every item agrees, "partial" the moment they diverge (e.g. one
// pharmacy ships while another hasn't). Cancelled items don't count toward
// that agreement unless every item is cancelled — a lone cancellation
// shouldn't mask the real progress of everything else in the order.
//
// Any item still awaiting prescription review holds the whole order at
// "prescription_review" — that's the one thing the patient needs to know
// about, ahead of whatever else is already moving.
export function computeAggregateOrderStatus(items: { status?: string }[]): string {
  const live = items.filter(i => i.status !== "cancelled");
  if (live.some(i => i.status === "prescription_review")) return "prescription_review";
  const pool = live.length ? live : items;
  const distinct = new Set(pool.map(i => i.status ?? "confirmed"));
  return distinct.size === 1 ? [...distinct][0] : "partial";
}

// Converts a prescribed total unit count (e.g. "10 tablets" — frequency x
// duration, from the doctor's EMR entry) into how many of the pharmacy's own
// pack-sized SKUs to order. numberOfTablets is a per-pack descriptor set by
// the pharmacy at listing time ("15 Tablets" per strip), not a running
// count, and stock/order quantity are both tracked in that same pack unit —
// so a doctor's per-tablet regimen has to be divided up into whole packs
// here rather than assuming 1 pack covers it. Falls back to 1 pack when the
// product has no parseable pack size (syrups, creams, etc.) or the doctor
// didn't specify a total (custom/legacy entries).
export async function resolvePackQuantity(productId: string, totalUnits: number | undefined): Promise<number> {
  if (!totalUnits || totalUnits <= 0) return 1;

  const { resources } = await pharmacyProductsContainer.items.query({
    query: "SELECT c.numberOfTablets FROM c WHERE c.id = @id",
    parameters: [{ name: "@id", value: productId }],
  }).fetchAll();

  const packSize = resources[0]?.numberOfTablets ? parseInt(String(resources[0].numberOfTablets), 10) : NaN;
  if (!packSize || isNaN(packSize) || packSize <= 0) return 1;

  return Math.max(1, Math.ceil(totalUnits / packSize));
}
