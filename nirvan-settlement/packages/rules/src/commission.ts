import { roundMoney, sellingAfterDiscount } from "./money.ts";

/** Client lock dated 11 Nov 2026. See docs/CALCULATION_RULES.md. */
export const RULES_VERSION = "2026-11-11";

export const DEFAULT_COMMISSION_RATE = 0.2;

export type ShippingAllocation = "unassigned" | "platform" | "vendor";
export type DeliveryAllocation = ShippingAllocation;
export type DeliverySource = "allowance" | "shipping_line" | "none";
export type DeliverySourcePriority = "line_allowance_first" | "brand_shipping_first" | "none";
export type BrandShippingSplit = "full_to_brand" | "by_line_value" | "by_qty";

export interface CommissionInput {
  /** Unit price × quantity, before discount. May include VAT and an included delivery allowance. */
  gross: number;
  discount: number;
  /**
   * Vendor VAT on the line. Subtracted from the selling value only when
   * `taxesIncluded` is true (the VAT sits inside the Shopify price).
   * When VAT is added on top, pass `taxesIncluded: false` so it stays
   * visible and out of the commission base.
   * Ignored when `vatRegistered` is false.
   */
  vendorVat?: number;
  /** Default true matches the locked formula: base starts from selling after discount − vendor VAT. */
  taxesIncluded?: boolean;
  /** Non-VAT vendors have no VAT line. Default true so an explicit VAT amount is kept. */
  vatRegistered?: boolean;
  commissionRate?: number;
  /** When false, vendor VAT is shown but not added to vendor net. Default true. */
  includeVendorVatInNet?: boolean;
  /** When false, the included allowance stays inside the commission base. Default true. */
  excludeDeliveryAllowanceFromCommissionBase?: boolean;
  /**
   * Separate Shopify shipping line. Recorded only.
   * Never part of the commission base. Added to vendor entitlement only when allocation is `vendor`.
   */
  shippingAmount?: number;
  shippingAllocation?: ShippingAllocation;
  /**
   * Agreed delivery allowance already included in the discounted product price.
   * Removed from the commission base. From 11 Nov 2026 a positive allowance is
   * allocated to the vendor. `platform` and `unassigned` are not paid to the platform.
   */
  deliveryAllowance?: number;
  deliveryAllocation?: DeliveryAllocation;
  /** Actual delivery amount allocated to this line (from allowance or shipping_line). */
  deliveryAllocated?: number;
  /** Source of allocated delivery: "allowance" | "shipping_line" | "none". */
  deliverySource?: DeliverySource;
  /** Line marked for manual review (e.g. unattributable shipping or missing seller id). */
  needsReview?: boolean;
  isPlatformOwn?: boolean;
  /** Resolved refunds already allocated to this vendor line. Open items block qualification instead. */
  resolvedAdjustment?: number;
}

export interface CommissionResult {
  rulesVersion: string;
  skipped: boolean;
  gross: number;
  discount: number;
  productSellingAfterDiscount: number;
  productNetExVat: number;
  commissionBase: number;
  commissionAmount: number;
  vendorNet: number;
  vendorVat: number;
  shippingAmount: number;
  /**
   * Separate shipping line. `unassigned` is not added to vendorNet.
   * Only `vendor` is paid to the vendor.
   */
  shippingAllocation: ShippingAllocation;
  deliveryAllowance: number;
  deliveryAllocation: DeliveryAllocation;
  deliveryAllocated: number;
  deliverySource: DeliverySource;
  needsReview: boolean;
}

function allocation(value: ShippingAllocation | undefined): ShippingAllocation {
  if (value === "vendor" || value === "platform" || value === "unassigned") return value;
  return "unassigned";
}

/**
 * 11 Nov 2026 lock: a positive embedded allowance belongs to the vendor.
 * A zero allowance keeps the requested flag and adds nothing to vendor net.
 * Separate checkout shipping is not an embedded allowance and is not passed here.
 */
export function lockDeliveryAllocation(
  amount: number,
  requested: DeliveryAllocation | undefined,
): DeliveryAllocation {
  if (roundMoney(amount) > 0) return "vendor";
  return allocation(requested);
}

export function calculateCommission(input: CommissionInput): CommissionResult {
  const gross = roundMoney(input.gross);
  const discount = roundMoney(input.discount);
  const productSellingAfterDiscount = sellingAfterDiscount(gross, discount);
  const shippingAmount = roundMoney(input.shippingAmount ?? 0);
  const shippingAllocation = allocation(input.shippingAllocation);
  const deliveryAllowance = roundMoney(input.deliveryAllowance ?? 0);
  const deliveryAllocation = lockDeliveryAllocation(deliveryAllowance, input.deliveryAllocation);
  const deliveryAllocated = roundMoney(input.deliveryAllocated ?? (deliveryAllocation === "vendor" ? deliveryAllowance : 0));
  const deliverySource: DeliverySource = input.deliverySource ?? (deliveryAllocated > 0 ? "allowance" : "none");
  const needsReview = Boolean(input.needsReview);
  const vatRegistered = input.vatRegistered !== false;
  const displayedVat = input.isPlatformOwn || !vatRegistered ? 0 : roundMoney(input.vendorVat ?? 0);
  const taxesIncluded = input.taxesIncluded !== false;
  const vatInsidePrice = taxesIncluded ? displayedVat : 0;

  if (input.isPlatformOwn) {
    return {
      rulesVersion: RULES_VERSION,
      skipped: true,
      gross,
      discount,
      productSellingAfterDiscount,
      productNetExVat: 0,
      commissionBase: 0,
      commissionAmount: 0,
      vendorNet: 0,
      vendorVat: 0,
      shippingAmount,
      shippingAllocation,
      deliveryAllowance,
      deliveryAllocation,
      deliveryAllocated: 0,
      deliverySource: "none",
      needsReview: false,
    };
  }

  const productNetExVat = roundMoney(productSellingAfterDiscount - vatInsidePrice);
  const excludeDelivery = input.excludeDeliveryAllowanceFromCommissionBase !== false;
  const includeVat = input.includeVendorVatInNet !== false;
  const allowanceOut = excludeDelivery ? deliveryAllocated : 0;
  const commissionBase = roundMoney(productNetExVat - allowanceOut);
  if (commissionBase < 0) {
    throw new Error("Delivery allowance exceeds the discounted product value excluding VAT.");
  }
  const rate = input.commissionRate ?? DEFAULT_COMMISSION_RATE;
  const commissionAmount = roundMoney(commissionBase * rate);
  const deliveryToVendor = excludeDelivery ? deliveryAllocated : 0;
  const shippingToVendor = shippingAllocation === "vendor" && input.deliveryAllocated == null ? shippingAmount : 0;
  const vendorNet = roundMoney(
    commissionBase -
      commissionAmount -
      roundMoney(input.resolvedAdjustment ?? 0) +
      (includeVat ? displayedVat : 0) +
      deliveryToVendor +
      shippingToVendor,
  );

  return {
    rulesVersion: RULES_VERSION,
    skipped: false,
    gross,
    discount,
    productSellingAfterDiscount,
    productNetExVat,
    commissionBase,
    commissionAmount,
    vendorNet,
    vendorVat: displayedVat,
    shippingAmount,
    shippingAllocation,
    deliveryAllowance,
    deliveryAllocation,
    deliveryAllocated,
    deliverySource,
    needsReview,
  };
}

export interface LineMoneyInput {
  gross: number;
  discount?: number;
  vendorVat?: number;
  vatRegistered?: boolean;
  shippingAmount?: number;
  shippingAllocation?: ShippingAllocation;
  deliveryAllowance?: number;
  deliveryAllocation?: DeliveryAllocation;
  deliveryAllocated?: number;
  deliverySource?: DeliverySource;
  needsReview?: boolean;
  isPlatformOwn?: boolean;
  commissionRate?: number;
  /**
   * True only when vendor VAT is already inside `gross`.
   * Default false: VAT is a separate amount and is not part of the commission base.
   */
  taxesIncluded?: boolean;
}

export interface LineMoney {
  /** Selling value after discount, before commission. */
  productNet: number;
  /** Product net ex-VAT, before the delivery allowance is removed. */
  productNetExVat: number;
  /** Product net with vendor VAT and the included delivery allowance kept out of the 20% base. */
  commissionBase: number;
  commissionAmount: number;
  vendorNet: number;
  vendorVat: number;
  shippingAmount: number;
  deliveryAllowance: number;
  deliveryAllocation: DeliveryAllocation;
  deliveryAllocated: number;
  deliverySource: DeliverySource;
  needsReview: boolean;
  skipVendorSettlement: boolean;
}

/** Spec entry point for line money. Included delivery allowance is removed from the base. */
export function computeLineMoney(input: LineMoneyInput): LineMoney {
  const result = calculateCommission({
    gross: input.gross,
    discount: input.discount ?? 0,
    vendorVat: input.vendorVat,
    vatRegistered: input.vatRegistered,
    taxesIncluded: input.taxesIncluded === true,
    commissionRate: input.commissionRate,
    shippingAmount: input.shippingAmount,
    shippingAllocation: input.shippingAllocation,
    deliveryAllowance: input.deliveryAllowance,
    deliveryAllocation: input.deliveryAllocation,
    deliveryAllocated: input.deliveryAllocated,
    deliverySource: input.deliverySource,
    needsReview: input.needsReview,
    isPlatformOwn: input.isPlatformOwn,
  });
  return {
    productNet: result.productSellingAfterDiscount,
    productNetExVat: result.productNetExVat,
    commissionBase: result.commissionBase,
    commissionAmount: result.commissionAmount,
    vendorNet: result.vendorNet,
    vendorVat: result.vendorVat,
    shippingAmount: result.shippingAmount,
    deliveryAllowance: result.deliveryAllowance,
    deliveryAllocation: result.deliveryAllocation,
    deliveryAllocated: result.deliveryAllocated,
    deliverySource: result.deliverySource,
    needsReview: result.needsReview,
    skipVendorSettlement: result.skipped,
  };
}

export const DEFAULT_DELIVERY_PROPERTY_NAMES = [
  "delivery_allowance",
  "included_delivery",
  "included_delivery_allowance",
  "nirvan_delivery_allowance",
  "delivery_fee",
  "delivery_charge",
  "shipping_allowance",
] as const;

export function deliveryPropertyNameSet(extra?: string[]): Set<string> {
  const names = new Set<string>(DEFAULT_DELIVERY_PROPERTY_NAMES);
  for (const name of extra ?? []) {
    const normalized = name.trim().toLowerCase();
    if (normalized) names.add(normalized);
  }
  return names;
}

const ALLOCATION_PROPERTIES = new Set([
  "delivery_allocation",
  "delivery_allowance_allocation",
]);

export interface DeliverySignal {
  amount: number;
  allocation: DeliveryAllocation;
  /** `default` means no usable property was present. Test mode then uses 0 / unassigned. */
  source: "property" | "default";
}

/**
 * Reads an included delivery allowance from Shopify line properties.
 * The amount is the line total in AED, not a per-unit figure.
 * Missing or non-numeric values fall back to 0 and `unassigned`.
 * A positive amount is allocated to the vendor even if the property still says `unassigned` or `platform`.
 */
export function parseDeliveryAllowance(
  line: {
    properties?: Array<{ name?: string | null; value?: string | number | null }> | null;
  },
  options?: { propertyNames?: string[] },
): DeliverySignal {
  const allowed = deliveryPropertyNameSet(options?.propertyNames);
  const properties = Array.isArray(line.properties) ? line.properties : [];
  let amount: number | null = null;
  let allocation: DeliveryAllocation = "unassigned";
  let sawAllocation = false;

  for (const property of properties) {
    const name = String(property.name ?? "").trim().toLowerCase();
    const raw = property.value == null ? "" : String(property.value).trim().toLowerCase();
    if (allowed.has(name)) {
      const parsed = Number(String(property.value ?? "").replace(/,/g, ""));
      if (Number.isFinite(parsed) && parsed >= 0) amount = roundMoney(parsed);
    }
    if (ALLOCATION_PROPERTIES.has(name)) {
      sawAllocation = true;
      if (raw === "vendor" || raw === "platform" || raw === "unassigned") allocation = raw;
    }
  }

  if (amount == null) {
    return { amount: 0, allocation: "unassigned", source: "default" };
  }
  return {
    amount,
    allocation: lockDeliveryAllocation(amount, sawAllocation ? allocation : "unassigned"),
    source: "property",
  };
}

export interface OrderLineForDelivery {
  shopifyLineId: string;
  vendorId: string | null;
  vendorName?: string | null;
  webkulSellerId?: string | null;
  isPlatformOwn?: boolean;
  gross: number;
  discount: number;
  quantity: number;
  deliveryAllowance?: number;
  deliveryModeOverride?: string | null;
}

export interface ShippingLineForDelivery {
  price: number;
  title?: string | null;
  code?: string | null;
}

export interface DeliveryAllocationOptions {
  deliverySourcePriority?: DeliverySourcePriority;
  brandShippingSplit?: BrandShippingSplit;
  vendors?: Array<{
    id: string;
    name?: string | null;
    webkulSellerId?: string | null;
    externalKey?: string | null;
    deliveryModeOverride?: string | null;
  }>;
}

export interface LineDeliveryAllocation {
  shopifyLineId: string;
  deliveryAllocated: number;
  deliverySource: DeliverySource;
  needsReview: boolean;
  reviewReason?: string;
}

/**
 * Attemps to associate a shipping line to a vendor from its title or code.
 */
export function matchShippingLineToVendor(
  shippingLine: ShippingLineForDelivery,
  vendors: Array<{
    id: string;
    name?: string | null;
    webkulSellerId?: string | null;
    externalKey?: string | null;
  }>,
): string | null {
  const title = (shippingLine.title ?? "").trim().toLowerCase();
  const code = (shippingLine.code ?? "").trim().toLowerCase();
  if (!title && !code) return null;

  const matches: string[] = [];
  for (const v of vendors) {
    const keys = [v.webkulSellerId, v.externalKey].filter((k): k is string => Boolean(k && k.trim()));
    let matched = false;
    for (const key of keys) {
      const lowerKey = key.trim().toLowerCase();
      if (code === lowerKey || code.includes(lowerKey) || title === lowerKey || title.includes(lowerKey)) {
        matched = true;
        break;
      }
    }
    if (!matched && v.name && v.name.trim().length >= 2) {
      const lowerName = v.name.trim().toLowerCase();
      if (title.includes(lowerName) || code.includes(lowerName)) {
        matched = true;
      }
    }
    if (matched) {
      matches.push(v.id);
    }
  }

  if (matches.length === 1) {
    return matches[0];
  }
  return null;
}

/**
 * Allocates delivery amounts for all lines in an order based on rules and priorities.
 * Sourced directly from the Shopify order without recalculating Webkul tables.
 */
export function allocateOrderDelivery(
  lines: OrderLineForDelivery[],
  shippingLines: ShippingLineForDelivery[] = [],
  options?: DeliveryAllocationOptions,
): LineDeliveryAllocation[] {
  const priority: DeliverySourcePriority = options?.deliverySourcePriority ?? "line_allowance_first";
  const split: BrandShippingSplit = options?.brandShippingSplit ?? "by_line_value";

  // Build lookup of vendors
  const vendorMap = new Map<string, { id: string; name?: string | null; webkulSellerId?: string | null; externalKey?: string | null; deliveryModeOverride?: string | null }>();
  for (const v of options?.vendors ?? []) {
    vendorMap.set(v.id, v);
  }

  // Group non-own lines by vendor
  const vendorLinesMap = new Map<string, OrderLineForDelivery[]>();
  const lineNeedsReviewMap = new Map<string, { needsReview: boolean; reason?: string }>();

  for (const line of lines) {
    if (line.isPlatformOwn) {
      lineNeedsReviewMap.set(line.shopifyLineId, { needsReview: false });
      continue;
    }
    if (!line.vendorId && !line.webkulSellerId) {
      lineNeedsReviewMap.set(line.shopifyLineId, { needsReview: true, reason: "no_seller_id" });
      continue;
    }
    const key = line.vendorId ?? `seller_${line.webkulSellerId}`;
    if (!vendorMap.has(key)) {
      vendorMap.set(key, {
        id: key,
        name: line.vendorName,
        webkulSellerId: line.webkulSellerId,
        externalKey: line.webkulSellerId,
        deliveryModeOverride: line.deliveryModeOverride,
      });
    }
    const list = vendorLinesMap.get(key) ?? [];
    list.push(line);
    vendorLinesMap.set(key, list);
    lineNeedsReviewMap.set(line.shopifyLineId, { needsReview: false });
  }

  const uniqueVendorIds = [...vendorLinesMap.keys()];
  const activeVendors = uniqueVendorIds.map((id) => vendorMap.get(id)!);

  // Attribute shipping lines to vendors
  const brandShippingMap = new Map<string, number>();
  for (const id of uniqueVendorIds) brandShippingMap.set(id, 0);

  let hasUnattributableShipping = false;

  for (const s of shippingLines) {
    const price = roundMoney(Number(s.price ?? 0));
    if (price <= 0) continue;

    const matchedVendorId = matchShippingLineToVendor(s, activeVendors);
    if (matchedVendorId && brandShippingMap.has(matchedVendorId)) {
      brandShippingMap.set(matchedVendorId, roundMoney((brandShippingMap.get(matchedVendorId) ?? 0) + price));
    } else {
      if (uniqueVendorIds.length === 1) {
        const singleId = uniqueVendorIds[0];
        const singleMeta = vendorMap.get(singleId);
        if (singleMeta?.deliveryModeOverride === "brand_shipping") {
          brandShippingMap.set(singleId, roundMoney((brandShippingMap.get(singleId) ?? 0) + price));
        }
      } else if (uniqueVendorIds.length > 1) {
        // Multi-brand cart with unattributable shipping total:
        // If any vendor lines do not have per-line allowance, we must flag review
        const anyLacksAllowance = uniqueVendorIds.some((id) => {
          const list = vendorLinesMap.get(id) ?? [];
          return !list.some((l) => (l.deliveryAllowance ?? 0) > 0);
        });
        if (anyLacksAllowance) {
          hasUnattributableShipping = true;
        }
      }
    }
  }

  // Multi-brand cart with unattributable shipping total sets needs_review
  if (hasUnattributableShipping && uniqueVendorIds.length > 1) {
    for (const id of uniqueVendorIds) {
      const list = vendorLinesMap.get(id) ?? [];
      for (const line of list) {
        lineNeedsReviewMap.set(line.shopifyLineId, {
          needsReview: true,
          reason: "unattributable_shipping",
        });
      }
    }
  }

  // Result mapping
  const results: LineDeliveryAllocation[] = [];

  for (const line of lines) {
    if (line.isPlatformOwn) {
      results.push({
        shopifyLineId: line.shopifyLineId,
        deliveryAllocated: 0,
        deliverySource: "none",
        needsReview: false,
      });
      continue;
    }
    const vKey = line.vendorId ?? (line.webkulSellerId ? `seller_${line.webkulSellerId}` : null);
    if (!vKey || !vendorLinesMap.has(vKey)) {
      results.push({
        shopifyLineId: line.shopifyLineId,
        deliveryAllocated: 0,
        deliverySource: "none",
        needsReview: true,
        reviewReason: "no_seller_id",
      });
      continue;
    }
  }

  // For each vendor group, allocate delivery
  for (const [vId, vLines] of vendorLinesMap.entries()) {
    const vMeta = vendorMap.get(vId);
    const effectivePriority: DeliverySourcePriority =
      (vMeta?.deliveryModeOverride as DeliverySourcePriority) ?? priority;
    const brandShipping = brandShippingMap.get(vId) ?? 0;
    const hasLineAllowance = vLines.some((l) => (l.deliveryAllowance ?? 0) > 0);

    if (effectivePriority === "none") {
      for (const line of vLines) {
        const review = lineNeedsReviewMap.get(line.shopifyLineId);
        results.push({
          shopifyLineId: line.shopifyLineId,
          deliveryAllocated: 0,
          deliverySource: "none",
          needsReview: Boolean(review?.needsReview),
          reviewReason: review?.reason,
        });
      }
    } else if (
      effectivePriority === "line_allowance" ||
      (effectivePriority === "line_allowance_first" && hasLineAllowance)
    ) {
      for (const line of vLines) {
        const review = lineNeedsReviewMap.get(line.shopifyLineId);
        const allowance = roundMoney(line.deliveryAllowance ?? 0);
        results.push({
          shopifyLineId: line.shopifyLineId,
          deliveryAllocated: allowance,
          deliverySource: allowance > 0 ? "allowance" : "none",
          needsReview: Boolean(review?.needsReview),
          reviewReason: review?.reason,
        });
      }
    } else if (
      effectivePriority === "brand_shipping" ||
      (effectivePriority === "brand_shipping_first" && brandShipping > 0) ||
      (effectivePriority === "line_allowance_first" && brandShipping > 0)
    ) {
      if (split === "full_to_brand") {
        vLines.forEach((line, idx) => {
          const review = lineNeedsReviewMap.get(line.shopifyLineId);
          const allocated = idx === 0 ? brandShipping : 0;
          results.push({
            shopifyLineId: line.shopifyLineId,
            deliveryAllocated: allocated,
            deliverySource: allocated > 0 ? "shipping_line" : "none",
            needsReview: Boolean(review?.needsReview),
            reviewReason: review?.reason,
          });
        });
      } else if (split === "by_qty") {
        const totalQty = vLines.reduce((s, l) => s + l.quantity, 0);
        let allocatedSoFar = 0;
        vLines.forEach((line, idx) => {
          const review = lineNeedsReviewMap.get(line.shopifyLineId);
          let allocated = 0;
          if (idx === vLines.length - 1) {
            allocated = roundMoney(brandShipping - allocatedSoFar);
          } else {
            allocated = totalQty > 0 ? roundMoney(brandShipping * (line.quantity / totalQty)) : 0;
            allocatedSoFar += allocated;
          }
          results.push({
            shopifyLineId: line.shopifyLineId,
            deliveryAllocated: allocated,
            deliverySource: allocated > 0 ? "shipping_line" : "none",
            needsReview: Boolean(review?.needsReview),
            reviewReason: review?.reason,
          });
        });
      } else {
        // default: by_line_value
        const lineValues = vLines.map((l) => Math.max(0, roundMoney(l.gross - l.discount)));
        const totalValue = lineValues.reduce((s, v) => s + v, 0);
        let allocatedSoFar = 0;
        vLines.forEach((line, idx) => {
          const review = lineNeedsReviewMap.get(line.shopifyLineId);
          let allocated = 0;
          if (idx === vLines.length - 1) {
            allocated = roundMoney(brandShipping - allocatedSoFar);
          } else {
            allocated = totalValue > 0 ? roundMoney(brandShipping * (lineValues[idx] / totalValue)) : 0;
            allocatedSoFar += allocated;
          }
          results.push({
            shopifyLineId: line.shopifyLineId,
            deliveryAllocated: allocated,
            deliverySource: allocated > 0 ? "shipping_line" : "none",
            needsReview: Boolean(review?.needsReview),
            reviewReason: review?.reason,
          });
        });
      }
    } else {
      // Fallback
      for (const line of vLines) {
        const review = lineNeedsReviewMap.get(line.shopifyLineId);
        results.push({
          shopifyLineId: line.shopifyLineId,
          deliveryAllocated: 0,
          deliverySource: "none",
          needsReview: Boolean(review?.needsReview),
          reviewReason: review?.reason,
        });
      }
    }
  }

  // Return in original line order
  const orderMap = new Map(results.map((r) => [r.shopifyLineId, r]));
  return lines.map(
    (l) =>
      orderMap.get(l.shopifyLineId) ?? {
        shopifyLineId: l.shopifyLineId,
        deliveryAllocated: 0,
        deliverySource: "none",
        needsReview: false,
      },
  );
}
