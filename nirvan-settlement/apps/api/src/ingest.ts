import type { Prisma, PrismaClient } from "@prisma/client";
import {
  allocateOrderDelivery,
  calculateCommission,
  expectedOwnProductDeliveryAed,
  isPlatformOwn,
  lockDeliveryAllocation,
  parseDeliveryAllowance,
  qualifyLine,
  resolveSeller,
  returnWindowEndsAt,
  roundMoney,
  type DeliveryAllocation,
  type DeliverySource,
} from "@nirvan/rules";
import { recordAudit } from "./audit.ts";
import type { AppConfig } from "./config.ts";
import { dec, money as moneyOf } from "./money-db.ts";
import { ensureActiveRule, payloadFromConfig, readPayload, type RulePayload } from "./rules-store.ts";
import type { ShopifyLineItem, ShopifyOrder } from "./types.ts";

const PAID_STATUSES = new Set(["paid", "partially_paid", "partially_refunded", "refunded"]);

export async function ingestShopifyOrder(
  db: PrismaClient,
  config: AppConfig,
  order: ShopifyOrder,
  actorEmail = "system",
  now = new Date(),
): Promise<{ shopifyOrderId: string; lineCount: number }> {
  const currency = String(order.currency ?? "").toUpperCase();
  if (currency !== "AED") {
    throw new Error(`Order ${order.id} is ${currency || "missing currency"}. Settlement accepts AED only.`);
  }
  const financialStatus = order.financial_status ?? "";
  const shopifyOrderId = String(order.id);
  if (!PAID_STATUSES.has(financialStatus)) {
    const existing = await db.orderSnapshot.findUnique({ where: { shopifyOrderId } });
    if (!existing) {
      throw new Error(`Order ${order.id} financial_status is ${financialStatus || "missing"}.`);
    }
  }
  const paidAt = new Date(order.processed_at ?? order.created_at ?? now.toISOString());
  const shippingTotal = roundMoney(
    (order.shipping_lines ?? []).reduce((sum, line) => sum + Number(line.price ?? 0), 0),
  );
  const taxesIncluded = Boolean(order.taxes_included);
  const activeRule = await ensureActiveRule(db, config);
  const rules = readPayload(activeRule.payload, payloadFromConfig(config));
  const ruledConfig: AppConfig = {
    ...config,
    commissionRate: rules.commissionRate,
    returnWindowDays: rules.returnWindowDays,
    ownProducts: {
      tags: rules.platformOwnTags,
      vendorNames: rules.platformOwnVendorNames,
      productIds: config.ownProducts.productIds,
    },
  };

  await db.orderSnapshot.upsert({
    where: { shopifyOrderId },
    create: {
      shopifyOrderId,
      orderNumber: String(order.name ?? order.order_number ?? shopifyOrderId),
      currency,
      paidAt,
      financialStatus,
      fulfillmentStatus: order.fulfillment_status ?? null,
      gateway: order.gateway ?? null,
      taxesIncluded,
      shippingTotal: dec(shippingTotal),
      shippingAllocation: "platform",
      ownProductSubtotal: dec(0),
      expectedOwnDelivery: dec(0),
      rawJson: order as unknown as Prisma.InputJsonValue,
    },
    update: {
      orderNumber: String(order.name ?? order.order_number ?? shopifyOrderId),
      paidAt,
      financialStatus,
      fulfillmentStatus: order.fulfillment_status ?? null,
      gateway: order.gateway ?? null,
      taxesIncluded,
      shippingTotal: dec(shippingTotal),
      shippingAllocation: "platform",
      rawJson: order as unknown as Prisma.InputJsonValue,
    },
  });

  const sellerPropertyNames = [...rules.sellerPropertyNames, ...config.webkulPropertyNames];
  const deliveryPropertyNames = [...rules.deliveryPropertyNames, ...config.deliveryPropertyNames];

  interface LinePrep {
    line: ShopifyLineItem;
    shopifyLineId: string;
    own: boolean;
    vendorId: string | null;
    vendor: any | null;
    sellerKey: string | null;
    quantity: number;
    gross: number;
    discount: number;
    taxAmount: number;
    lineAllowance: number;
  }

  const preparedLines: LinePrep[] = [];
  const linesDiscountedGross = (order.line_items ?? []).map((l) =>
    Math.max(0, roundMoney(Number(l.price ?? 0) * Number(l.quantity ?? 1) - lineDiscount(l))),
  );
  const totalOrderGross = linesDiscountedGross.reduce((s, g) => s + g, 0);
  const orderTotalTax = Number(order.total_tax ?? 0);

  for (let i = 0; i < (order.line_items ?? []).length; i++) {
    const line = order.line_items![i];
    const shopifyLineId = String(line.id);
    const own = isPlatformOwn(
      { tags: line.product_tags, id: line.product_id },
      { vendor: line.vendor },
      config.ownProducts,
    );
    const seller = own ? null : resolveSeller(line, undefined, { propertyNames: sellerPropertyNames });
    const sellerKey = seller?.webkulSellerId ?? null;
    const vendorId = own ? null : await resolveVendorId(db, line, sellerPropertyNames);
    const vendor = vendorId ? await db.vendor.findUnique({ where: { id: vendorId } }) : null;

    const quantity = Number(line.quantity ?? 1);
    const gross = roundMoney(Number(line.price ?? 0) * quantity);
    const discount = lineDiscount(line);
    let taxAmount = roundMoney(
      (line.tax_lines ?? []).reduce((sum, tax) => sum + Number(tax.price ?? 0), 0),
    );
    if (taxAmount === 0 && orderTotalTax > 0 && totalOrderGross > 0) {
      taxAmount = roundMoney(orderTotalTax * (linesDiscountedGross[i] / totalOrderGross));
    }

    const shopifyDelivery = parseDeliveryAllowance(line, { propertyNames: deliveryPropertyNames });
    const lineAllowance =
      shopifyDelivery.source === "property"
        ? shopifyDelivery.amount
        : vendor?.defaultDeliveryAllowance != null && Number(vendor.defaultDeliveryAllowance) > 0
          ? roundMoney(Number(vendor.defaultDeliveryAllowance))
          : shopifyDelivery.amount;

    preparedLines.push({
      line,
      shopifyLineId,
      own,
      vendorId,
      vendor,
      sellerKey,
      quantity,
      gross,
      discount,
      taxAmount,
      lineAllowance,
    });
  }

  const effectiveShippingLines =
    (order.shipping_lines ?? []).length > 0
      ? (order.shipping_lines ?? []).map((s) => ({
          price: Number(s.price ?? 0),
          title: s.title,
          code: s.code,
        }))
      : shippingTotal > 0
        ? [{ price: shippingTotal, title: "Standard Delivery", code: "shipping" }]
        : [];

  const knownVendors = preparedLines
    .map((p) => p.vendor)
    .filter((v): v is NonNullable<typeof v> => Boolean(v))
    .map((v) => ({
      id: v.id,
      name: v.name,
      webkulSellerId: v.webkulSellerId,
      externalKey: v.externalKey,
      deliveryModeOverride: v.deliveryModeOverride,
    }));

  const orderLinesForDelivery = preparedLines.map((p) => ({
    shopifyLineId: p.shopifyLineId,
    vendorId: p.vendorId,
    vendorName: p.vendor?.name ?? p.line.vendor,
    webkulSellerId: p.vendor?.webkulSellerId ?? p.sellerKey,
    isPlatformOwn: p.own,
    gross: p.gross,
    discount: p.discount,
    quantity: p.quantity,
    deliveryAllowance: p.lineAllowance,
    deliveryModeOverride: p.vendor?.deliveryModeOverride,
  }));

  const allocations = allocateOrderDelivery(orderLinesForDelivery, effectiveShippingLines, {
    vendors: knownVendors,
    deliverySourcePriority: rules.deliverySourcePriority,
    brandShippingSplit: rules.brandShippingSplit,
  });
  const allocMap = new Map(allocations.map((a) => [a.shopifyLineId, a]));

  const seenLineIds: string[] = [];
  for (const p of preparedLines) {
    seenLineIds.push(p.shopifyLineId);
    const alloc = allocMap.get(p.shopifyLineId) ?? {
      deliveryAllocated: 0,
      deliverySource: "none" as const,
      needsReview: !p.own && !p.vendorId,
    };
    const lineNeedsReview = Boolean(alloc.needsReview || (!p.own && !p.vendorId));
    const vatRegistered = Boolean(p.vendor?.vatRegistered);
    const discountedGross = roundMoney(p.gross - p.discount);
    const vendorVatRate = vatRegistered && p.vendor?.vatRate != null ? Number(p.vendor.vatRate) : null;
    const vendorVat = vatRegistered
      ? (vendorVatRate != null ? roundMoney(discountedGross * vendorVatRate) : p.taxAmount)
      : 0;
    const vendorCommission =
      p.vendor?.commissionRate != null ? Number(p.vendor.commissionRate) : rules.commissionRate;
    const fulfilledAt = fulfillmentTime(order, p.line.id);

    const money = calculateCommission({
      gross: p.gross,
      discount: p.discount,
      vendorVat,
      vatRegistered,
      taxesIncluded,
      commissionRate: vendorCommission,
      includeVendorVatInNet: rules.includeVendorVatInNet,
      excludeDeliveryAllowanceFromCommissionBase: rules.excludeDeliveryAllowanceFromCommissionBase,
      deliveryAllowance: p.lineAllowance,
      deliveryAllocation: lockDeliveryAllocation(p.lineAllowance, "unassigned"),
      deliveryAllocated: alloc.deliveryAllocated,
      deliverySource: alloc.deliverySource,
      needsReview: lineNeedsReview,
      isPlatformOwn: p.own,
    });

    const data = {
      vendorId: p.vendorId,
      isPlatformOwn: p.own,
      title: p.line.title ?? "Item",
      quantity: p.quantity,
      gross: dec(money.gross),
      discount: dec(money.discount),
      productNet: dec(money.productNetExVat),
      vendorVat: dec(money.vendorVat),
      taxAmount: dec(p.taxAmount),
      taxesIncluded,
      shippingAmount: dec(0),
      shippingAllocation: "unassigned",
      deliveryAllowance: dec(money.deliveryAllowance),
      deliveryAllocation: money.deliveryAllocation,
      deliveryAllocated: dec(money.deliveryAllocated),
      deliverySource: money.deliverySource,
      needsReview: money.needsReview,
      commissionBase: dec(money.commissionBase),
      commissionAmount: dec(money.commissionAmount),
      vendorNet: dec(money.vendorNet),
      paidAt,
      fulfilledAt,
      returnWindowEndsAt: fulfilledAt ? returnWindowEndsAt(fulfilledAt, config.returnWindowDays) : null,
    };

    const existing = await db.orderLine.findUnique({
      where: { shopifyOrderId_shopifyLineId: { shopifyOrderId, shopifyLineId: p.shopifyLineId } },
    });

    if (existing?.status === "packed") {
      await db.orderLine.update({
        where: { id: existing.id },
        data: {
          title: data.title,
          fulfilledAt: data.fulfilledAt,
          returnWindowEndsAt: data.returnWindowEndsAt,
        },
      });
    } else if (existing) {
      await db.orderLine.update({ where: { id: existing.id }, data });
    } else {
      await db.orderLine.create({
        data: {
          ...data,
          shopifyOrderId,
          shopifyLineId: p.shopifyLineId,
          status: "open",
        },
      });
    }
  }

  await syncRefunds(db, order, shopifyOrderId);
  await syncSyntheticAdjustments(db, order, shopifyOrderId);
  await refreshLineQualification(db, ruledConfig, shopifyOrderId, now, rules);
  const ownDelivery = await recordOwnProductDelivery(db, shopifyOrderId);

  await recordAudit(db, "order.ingested", actorEmail, {
    shopifyOrderId,
    lines: seenLineIds.length,
    shippingTotal,
    ownProductSubtotal: ownDelivery.ownProductSubtotal,
    expectedOwnDelivery: ownDelivery.expectedOwnDelivery,
    shippingAllocation: "platform",
  });
  if (Math.abs(shippingTotal - ownDelivery.expectedOwnDelivery) > 0.001) {
    await recordAudit(db, "order.shipping.review", actorEmail, {
      shopifyOrderId,
      checkoutShipping: shippingTotal,
      expectedOwnDelivery: ownDelivery.expectedOwnDelivery,
      ownProductSubtotal: ownDelivery.ownProductSubtotal,
      note: "Checkout shipping stays with Nirvan Earth. It is not vendor entitlement. Own products under AED 199 expect AED 19 once. Third-party lines expect no extra delivery charge.",
    });
  }

  return { shopifyOrderId, lineCount: seenLineIds.length };
}

async function recordOwnProductDelivery(
  db: PrismaClient,
  shopifyOrderId: string,
): Promise<{ ownProductSubtotal: number; expectedOwnDelivery: number }> {
  const lines = await db.orderLine.findMany({ where: { shopifyOrderId } });
  const ownProductSubtotal = roundMoney(
    lines
      .filter((line) => line.isPlatformOwn)
      .reduce((sum, line) => sum + Number(line.gross) - Number(line.discount), 0),
  );
  const expectedOwnDelivery = expectedOwnProductDeliveryAed(ownProductSubtotal);
  await db.orderSnapshot.update({
    where: { shopifyOrderId },
    data: {
      shippingAllocation: "platform",
      ownProductSubtotal: dec(ownProductSubtotal),
      expectedOwnDelivery: dec(expectedOwnDelivery),
    },
  });
  return { ownProductSubtotal, expectedOwnDelivery };
}

function lineDiscount(line: ShopifyLineItem): number {
  if (line.discount_allocations && line.discount_allocations.length > 0) {
    return roundMoney(line.discount_allocations.reduce((sum, item) => sum + Number(item.amount ?? 0), 0));
  }
  return roundMoney(Number(line.total_discount ?? 0));
}

function fulfillmentTime(order: ShopifyOrder, lineId: number | string): Date | null {
  for (const fulfillment of order.fulfillments ?? []) {
    const ids = (fulfillment.line_items ?? []).map((item) => String(item.id));
    const matchesLine = ids.length === 0 || ids.includes(String(lineId));
    if (matchesLine && fulfillment.created_at) return new Date(fulfillment.created_at);
  }
  if (order.fulfillment_status === "fulfilled" && (order.updated_at || order.processed_at)) {
    return new Date(order.updated_at ?? order.processed_at ?? Date.now());
  }
  return null;
}

async function resolveVendorId(
  db: PrismaClient,
  line: ShopifyLineItem,
  propertyNames: string[] = [],
): Promise<string | null> {
  const seller = resolveSeller(line, undefined, { propertyNames });
  if (!seller) return null;
  const key = seller.webkulSellerId;

  if (key) {
    const byKey = await db.vendor.findFirst({
      where: { OR: [{ webkulSellerId: key }, { externalKey: key }] },
    });
    if (byKey) {
      if (!byKey.webkulSellerId || !byKey.externalKey) {
        await db.vendor.update({
          where: { id: byKey.id },
          data: {
            webkulSellerId: byKey.webkulSellerId ?? key,
            externalKey: byKey.externalKey ?? key,
          },
        });
      }
      return byKey.id;
    }
  }

  if (seller.sellerName) {
    const byName = await db.vendor.findFirst({
      where: { name: { equals: seller.sellerName, mode: "insensitive" } },
    });
    if (byName) {
      if (key && (!byName.webkulSellerId || !byName.externalKey)) {
        await db.vendor.update({
          where: { id: byName.id },
          data: {
            webkulSellerId: byName.webkulSellerId ?? key,
            externalKey: byName.externalKey ?? key,
          },
        });
      }
      return byName.id;
    }
  }

  if (!key) return null;

  const created = await db.vendor.create({
    data: {
      name: seller.sellerName && seller.sellerName !== key ? seller.sellerName : `Seller ${key}`,
      webkulSellerId: key,
      externalKey: key,
      vatRegistered: false,
      payoutMethod: "stripe_connect",
      active: true,
    },
  });
  return created.id;
}

/** Re-read stored Shopify snapshots and refill vendor, commission, and qualification. */
export async function enrichLines(
  db: PrismaClient,
  config: AppConfig,
  actorEmail = "enrich",
  now = new Date(),
): Promise<{ orders: number; lines: number }> {
  const snapshots = await db.orderSnapshot.findMany();
  let orders = 0;
  let lines = 0;
  for (const snapshot of snapshots) {
    const order = snapshot.rawJson as unknown as ShopifyOrder;
    if (!order || order.id == null) continue;
    const result = await ingestShopifyOrder(db, config, order, actorEmail, now);
    orders += 1;
    lines += result.lineCount;
  }
  return { orders, lines };
}

async function syncRefunds(db: PrismaClient, order: ShopifyOrder, shopifyOrderId: string): Promise<void> {
  for (const refund of order.refunds ?? []) {
    for (const item of refund.refund_line_items ?? []) {
      const externalId = `shopify:refund:${refund.id}:${item.line_item_id}`;
      const line = await db.orderLine.findUnique({
        where: {
          shopifyOrderId_shopifyLineId: {
            shopifyOrderId,
            shopifyLineId: String(item.line_item_id),
          },
        },
      });
      await db.adjustment.upsert({
        where: { externalId },
        create: {
          externalId,
          shopifyOrderId,
          orderLineId: line?.id,
          type: "refund",
          amount: dec(roundMoney(Number(item.subtotal ?? 0))),
          status: "open",
          source: "shopify",
        },
        update: {
          orderLineId: line?.id,
          amount: dec(roundMoney(Number(item.subtotal ?? 0))),
          status: "open",
          resolvedAt: null,
        },
      });
    }
  }
}

async function syncSyntheticAdjustments(
  db: PrismaClient,
  order: ShopifyOrder,
  shopifyOrderId: string,
): Promise<void> {
  for (const adjustment of order.nirvan_adjustments ?? []) {
    const externalId = adjustment.external_id ?? `synthetic:${shopifyOrderId}:${adjustment.line_item_id}:${adjustment.type}`;
    const line = adjustment.line_item_id
      ? await db.orderLine.findUnique({
          where: {
            shopifyOrderId_shopifyLineId: {
              shopifyOrderId,
              shopifyLineId: String(adjustment.line_item_id),
            },
          },
        })
      : null;
    const status = adjustment.status === "resolved" ? "resolved" : "open";
    await db.adjustment.upsert({
      where: { externalId },
      create: {
        externalId,
        shopifyOrderId,
        orderLineId: line?.id,
        type: adjustment.type ?? "other",
        amount: dec(roundMoney(Number(adjustment.amount ?? 0))),
        status,
        source: "manual",
        resolvedAt: status === "resolved" ? new Date() : null,
      },
      update: {
        orderLineId: line?.id,
        type: adjustment.type ?? "other",
        amount: dec(roundMoney(Number(adjustment.amount ?? 0))),
        status,
      },
    });
  }
}

type StoredLine = Prisma.OrderLineGetPayload<{
  include: { adjustments: true; vendor: true; order: true; settlementLine: true };
}>;

function settlementAmountIsFrozen(line: { status: string; stripeTransferId: string | null } | null): boolean {
  if (!line) return false;
  return line.status === "transferred" || line.status === "manual_paid" || Boolean(line.stripeTransferId);
}

function recalculateStoredLine(
  line: StoredLine,
  payload: RulePayload,
  now: Date,
  alloc?: { deliveryAllocated: number; deliverySource: DeliverySource; needsReview: boolean },
) {
  const resolved = roundMoney(
    line.adjustments
      .filter((item) => item.status === "resolved" && item.orderLineId === line.id)
      .reduce((sum, item) => sum + Number(item.amount), 0),
  );
  const raw = line.order.rawJson as unknown as ShopifyOrder;
  const rawLine = (raw.line_items ?? []).find((item) => String(item.id) === line.shopifyLineId);

  // Delivery: prefer Shopify line property; fall back to vendor's default if set.
  const shopifyDelivery = rawLine
    ? parseDeliveryAllowance(rawLine, { propertyNames: payload.deliveryPropertyNames })
    : { amount: Number(line.deliveryAllowance), allocation: line.deliveryAllocation as DeliveryAllocation, source: "default" as const };
  const vendorDefaultDelivery = line.vendor?.defaultDeliveryAllowance != null
    ? Number(line.vendor.defaultDeliveryAllowance)
    : null;
  const delivery =
    shopifyDelivery.source === "property"
      ? shopifyDelivery
      : vendorDefaultDelivery != null && vendorDefaultDelivery > 0
        ? { amount: roundMoney(vendorDefaultDelivery), allocation: "vendor" as DeliveryAllocation, source: "property" as const }
        : shopifyDelivery;

  const effectiveAlloc = alloc ?? {
    deliveryAllocated: Number(line.deliveryAllocated ?? line.deliveryAllowance ?? 0),
    deliverySource: ((line.deliverySource as DeliverySource) || (Number(line.deliveryAllowance) > 0 ? "allowance" : "none")),
    needsReview: Boolean(line.needsReview),
  };

  const vatRegistered = Boolean(line.vendor?.vatRegistered);
  // Use vendor vatRate if configured; fall back to stored taxAmount.
  const vendorVatRate = vatRegistered && line.vendor?.vatRate != null ? Number(line.vendor.vatRate) : null;
  const discountedGross = roundMoney(Number(line.gross) - Number(line.discount));
  const vendorVat = vatRegistered
    ? (vendorVatRate != null ? roundMoney(discountedGross * vendorVatRate) : Number(line.taxAmount))
    : 0;
  const vendorCommission =
    line.vendor?.commissionRate != null ? Number(line.vendor.commissionRate) : payload.commissionRate;
  const money = calculateCommission({
    gross: Number(line.gross),
    discount: Number(line.discount),
    vendorVat,
    vatRegistered,
    taxesIncluded: line.taxesIncluded,
    commissionRate: vendorCommission,
    includeVendorVatInNet: payload.includeVendorVatInNet,
    excludeDeliveryAllowanceFromCommissionBase: payload.excludeDeliveryAllowanceFromCommissionBase,
    isPlatformOwn: line.isPlatformOwn,
    resolvedAdjustment: resolved,
    deliveryAllowance: delivery.amount,
    deliveryAllocation: delivery.allocation,
    deliveryAllocated: effectiveAlloc.deliveryAllocated,
    deliverySource: effectiveAlloc.deliverySource,
    needsReview: effectiveAlloc.needsReview,
  });
  const financialStatus = raw.financial_status ?? line.order.financialStatus;
  const qualification = qualifyLine({
    isPlatformOwn: line.isPlatformOwn,
    vendorId: line.vendorId,
    fulfilledAt: line.fulfilledAt,
    returnWindowEndsAt: line.fulfilledAt
      ? returnWindowEndsAt(line.fulfilledAt, payload.returnWindowDays)
      : line.returnWindowEndsAt,
    hasOpenAdjustment: line.adjustments.some((item) => item.status === "open"),
    now,
    cancelled: Boolean(raw.cancelled_at) || financialStatus === "voided",
    financialStatus,
    needsReview: effectiveAlloc.needsReview,
  });
  return { money, qualification };
}

function computeOrderAllocations(orderLines: StoredLine[], payload: RulePayload) {
  if (orderLines.length === 0) return new Map<string, { deliveryAllocated: number; deliverySource: DeliverySource; needsReview: boolean }>();
  const sample = orderLines[0];
  const raw = sample.order.rawJson as unknown as ShopifyOrder;
  const shippingTotal = moneyOf(sample.order.shippingTotal);
  const effectiveShippingLines =
    (raw.shipping_lines ?? []).length > 0
      ? (raw.shipping_lines ?? []).map((s) => ({
          price: Number(s.price ?? 0),
          title: s.title,
          code: s.code,
        }))
      : shippingTotal > 0
        ? [{ price: shippingTotal, title: "Standard Delivery", code: "shipping" }]
        : [];

  const knownVendors = orderLines
    .map((l) => l.vendor)
    .filter((v): v is NonNullable<typeof v> => Boolean(v))
    .map((v) => ({
      id: v.id,
      name: v.name,
      webkulSellerId: v.webkulSellerId,
      externalKey: v.externalKey,
      deliveryModeOverride: v.deliveryModeOverride,
    }));

  const orderLinesForDelivery = orderLines.map((l) => {
    const rawLine = (raw.line_items ?? []).find((item) => String(item.id) === l.shopifyLineId);
    const deliverySig = rawLine
      ? parseDeliveryAllowance(rawLine, { propertyNames: payload.deliveryPropertyNames })
      : null;
    const allowance =
      deliverySig?.source === "property"
        ? deliverySig.amount
        : l.vendor?.defaultDeliveryAllowance != null && Number(l.vendor.defaultDeliveryAllowance) > 0
          ? roundMoney(Number(l.vendor.defaultDeliveryAllowance))
          : moneyOf(l.deliveryAllowance);
    return {
      shopifyLineId: l.shopifyLineId,
      vendorId: l.vendorId,
      vendorName: l.vendor?.name,
      webkulSellerId: l.vendor?.webkulSellerId,
      isPlatformOwn: l.isPlatformOwn,
      gross: moneyOf(l.gross),
      discount: moneyOf(l.discount),
      quantity: l.quantity,
      deliveryAllowance: allowance,
      deliveryModeOverride: l.vendor?.deliveryModeOverride,
    };
  });

  const allocations = allocateOrderDelivery(orderLinesForDelivery, effectiveShippingLines, {
    vendors: knownVendors,
    deliverySourcePriority: payload.deliverySourcePriority,
    brandShippingSplit: payload.brandShippingSplit,
  });
  return new Map(allocations.map((a) => [a.shopifyLineId, a]));
}

export async function refreshLineQualification(
  db: PrismaClient,
  config: AppConfig,
  shopifyOrderId: string | null,
  now: Date,
  rules?: RulePayload,
): Promise<void> {
  const payload = rules ?? readPayload((await ensureActiveRule(db, config)).payload, payloadFromConfig(config));
  const lines = await db.orderLine.findMany({
    where: shopifyOrderId ? { shopifyOrderId } : undefined,
    include: { adjustments: true, vendor: true, order: true, settlementLine: true },
  });

  const orderGroups = new Map<string, StoredLine[]>();
  for (const line of lines) {
    const list = orderGroups.get(line.shopifyOrderId) ?? [];
    list.push(line);
    orderGroups.set(line.shopifyOrderId, list);
  }

  for (const [, orderLines] of orderGroups) {
    const allocMap = computeOrderAllocations(orderLines, payload);

    for (const line of orderLines) {
      if (line.status === "packed") continue;
      const alloc = allocMap.get(line.shopifyLineId);
      const { money, qualification } = recalculateStoredLine(line, payload, now, alloc);
      await db.orderLine.update({
        where: { id: line.id },
        data: {
          productNet: dec(money.productNetExVat),
          vendorVat: dec(money.vendorVat),
          commissionBase: dec(money.commissionBase),
          commissionAmount: dec(money.commissionAmount),
          vendorNet: dec(money.vendorNet),
          deliveryAllowance: dec(money.deliveryAllowance),
          deliveryAllocation: money.deliveryAllocation,
          deliveryAllocated: dec(money.deliveryAllocated),
          deliverySource: money.deliverySource,
          needsReview: money.needsReview,
          returnWindowEndsAt: line.fulfilledAt
            ? returnWindowEndsAt(line.fulfilledAt, payload.returnWindowDays)
            : line.returnWindowEndsAt,
          status: qualification.status,
          blockReason: qualification.qualified ? null : qualification.reason,
        },
      });
    }
  }
}

export interface RequalifyTransferredNote {
  shopifyOrderId: string;
  shopifyLineId: string;
  title: string;
  paidNet: number;
  ruleNet: number;
  delta: number;
  stripeTransferId: string | null;
  settlementPaidSum: number;
}

/**
 * Recalculates line money under the active rules, including packed lines.
 * A settlement line that already has a transfer keeps its paid amount.
 * The order line still stores the rule net so the orders screen matches the lock.
 */
export async function requalifyLines(
  db: PrismaClient,
  config: AppConfig,
  actorEmail: string,
  now = new Date(),
): Promise<{ updated: number; transferredUnchanged: RequalifyTransferredNote[] }> {
  const payload = readPayload((await ensureActiveRule(db, config)).payload, payloadFromConfig(config));
  const lines = await db.orderLine.findMany({
    include: { adjustments: true, vendor: true, order: true, settlementLine: true },
  });
  const transferredUnchanged: RequalifyTransferredNote[] = [];
  let updated = 0;

  const orderGroups = new Map<string, StoredLine[]>();
  for (const line of lines) {
    const list = orderGroups.get(line.shopifyOrderId) ?? [];
    list.push(line);
    orderGroups.set(line.shopifyOrderId, list);
  }

  for (const [, orderLines] of orderGroups) {
    const allocMap = computeOrderAllocations(orderLines, payload);

    for (const line of orderLines) {
      const alloc = allocMap.get(line.shopifyLineId);
      const { money, qualification } = recalculateStoredLine(line, payload, now, alloc);
      const frozen = settlementAmountIsFrozen(line.settlementLine);
      const previousNet = moneyOf(line.vendorNet);
      const ruleNet = money.vendorNet;
      const settlementPaidSum = line.settlementLine ? moneyOf(line.settlementLine.vendorNetSum) : previousNet;
      const keepPacked = line.status === "packed" || frozen;

      await db.orderLine.update({
        where: { id: line.id },
        data: {
          productNet: dec(money.productNetExVat),
          vendorVat: dec(money.vendorVat),
          commissionBase: dec(money.commissionBase),
          commissionAmount: dec(money.commissionAmount),
          vendorNet: dec(ruleNet),
          deliveryAllowance: dec(money.deliveryAllowance),
          deliveryAllocation: money.deliveryAllocation,
          deliveryAllocated: dec(money.deliveryAllocated),
          deliverySource: money.deliverySource,
          needsReview: money.needsReview,
          returnWindowEndsAt: line.fulfilledAt
            ? returnWindowEndsAt(line.fulfilledAt, payload.returnWindowDays)
            : line.returnWindowEndsAt,
          status: keepPacked ? "packed" : qualification.status,
          blockReason: keepPacked ? null : qualification.qualified ? null : qualification.reason,
        },
      });

      if (Math.abs(previousNet - ruleNet) > 0.001) updated += 1;

      if (frozen && Math.abs(previousNet - ruleNet) > 0.001) {
        const note: RequalifyTransferredNote = {
          shopifyOrderId: line.shopifyOrderId,
          shopifyLineId: line.shopifyLineId,
          title: line.title,
          paidNet: previousNet,
          ruleNet,
          delta: roundMoney(ruleNet - previousNet),
          stripeTransferId: line.settlementLine?.stripeTransferId ?? null,
          settlementPaidSum,
        };
        transferredUnchanged.push(note);
        await recordAudit(db, "line.requalify.transferred_unchanged", actorEmail, note);
      }
    }
  }

  const settlements = await db.settlementLine.findMany({
    where: { stripeTransferId: null, status: { notIn: ["transferred", "manual_paid"] } },
    include: { orderLines: true },
  });
  for (const settlement of settlements) {
    if (settlement.orderLines.length === 0) continue;
    const sources = new Set(settlement.orderLines.filter((l) => moneyOf(l.deliveryAllocated) > 0).map((l) => l.deliverySource));
    const deliverySource = sources.size === 1 ? [...sources][0] : sources.size > 1 ? "allowance" : "none";
    await db.settlementLine.update({
      where: { id: settlement.id },
      data: {
        commissionBaseSum: dec(settlement.orderLines.reduce((sum, item) => sum + moneyOf(item.commissionBase), 0)),
        commissionSum: dec(settlement.orderLines.reduce((sum, item) => sum + moneyOf(item.commissionAmount), 0)),
        vendorNetSum: dec(settlement.orderLines.reduce((sum, item) => sum + moneyOf(item.vendorNet), 0)),
        shippingSum: dec(settlement.orderLines.reduce((sum, item) => sum + moneyOf(item.shippingAmount), 0)),
        deliveryAllocated: dec(settlement.orderLines.reduce((sum, item) => sum + moneyOf(item.deliveryAllocated), 0)),
        deliverySource,
        needsReview: settlement.orderLines.some((l) => l.needsReview),
        orderLineCount: settlement.orderLines.length,
      },
    });
  }

  await recordAudit(db, "lines.requalified", actorEmail, {
    rulesVersion: payload.rulesVersion,
    updated,
    transferredUnchanged: transferredUnchanged.length,
  });
  return { updated, transferredUnchanged };
}

export async function qualifyAll(db: PrismaClient, config: AppConfig, now = new Date()): Promise<number> {
  await refreshLineQualification(db, config, null, now);
  return db.orderLine.count({ where: { status: "qualified" } });
}
