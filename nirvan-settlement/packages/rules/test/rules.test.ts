import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addDays,
  allocateOrderDelivery,
  calculateCommission,
  computeLineMoney,
  dubaiYearMonth,
  exampleGiftHamper,
  exampleNonVatVendor,
  exampleVatVendor,
  exampleVatVendorDeliveryPaid,
  expectedOwnProductDeliveryAed,
  isPlatformOwn,
  isPlatformOwnProduct,
  isQualified,
  matchShippingLineToVendor,
  mixedVendorOrder,
  parseDeliveryAllowance,
  parseSellerSignal,
  qualifyLine,
  remainingLine,
  resolveSeller,
  returnWindowEndsAt,
  roundMoney,
  sellingAfterDiscount,
  toFils,
} from "../src/index.ts";

const ownConfig = {
  tags: ["nirvan-own", "gift-hamper"],
  vendorNames: ["Nirvan Earth"],
  productIds: ["gid://shopify/Product/123"],
};

describe("locked client entitlement", () => {
  it("VAT vendor: base 100, VAT 5, commission 20, net 85", () => {
    const result = calculateCommission({
      gross: 105,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      vatRegistered: true,
    });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorNet, 85);
  });

  it("non-VAT vendor: base 80, commission 16, net 64, VAT ignored", () => {
    const result = calculateCommission({
      gross: 80,
      discount: 0,
      vendorVat: 5,
      vatRegistered: false,
    });
    assert.equal(result.vendorVat, 0);
    assert.equal(result.commissionBase, 80);
    assert.equal(result.commissionAmount, 16);
    assert.equal(result.vendorNet, 64);
  });

  it("mixed cart keeps both entitlements", () => {
    const vat = calculateCommission({
      gross: 105,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      vatRegistered: true,
    });
    const plain = calculateCommission({
      gross: 80,
      discount: 0,
      vendorVat: 5,
      vatRegistered: false,
    });
    const own = calculateCommission({ gross: 180, discount: 0, isPlatformOwn: true });
    assert.equal(vat.vendorNet, 85);
    assert.equal(plain.vendorNet, 64);
    assert.equal(own.vendorNet, 0);
    assert.equal(roundMoney(vat.commissionAmount + plain.commissionAmount), 36);
  });

  it("excludes a non-zero included delivery allowance from the commission base", () => {
    const result = calculateCommission({
      gross: 115,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      vatRegistered: true,
      deliveryAllowance: 10,
      deliveryAllocation: "unassigned",
    });
    assert.equal(result.productNetExVat, 110);
    assert.equal(result.deliveryAllowance, 10);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.deliveryAllocation, "vendor");
    assert.equal(result.vendorNet, 95);
  });

  it("#9004 style: allowance 10 to the vendor, VAT 5, net 95", () => {
    const result = calculateCommission({
      gross: 115,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      vatRegistered: true,
      deliveryAllowance: 10,
      deliveryAllocation: "platform",
    });
    assert.equal(result.productNetExVat, 110);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.deliveryAllocation, "vendor");
    assert.equal(result.vendorNet, 95);
  });

  it("own product net stays 0 beside a third-party allowance line", () => {
    const own = calculateCommission({ gross: 150, discount: 0, isPlatformOwn: true, deliveryAllowance: 10 });
    const vendor = calculateCommission({
      gross: 115,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      deliveryAllowance: 10,
    });
    assert.equal(own.vendorNet, 0);
    assert.equal(own.commissionAmount, 0);
    assert.equal(vendor.vendorNet, 95);
  });
});

describe("commission", () => {
  it("takes 20% of 100 with no VAT", () => {
    const result = calculateCommission({ gross: 100, discount: 0, vendorVat: 0 });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorNet, 80);
    assert.equal(result.skipped, false);
  });

  it("applies the discount before the 20%", () => {
    const after = sellingAfterDiscount(100, 10);
    assert.equal(after, 90);
    const result = calculateCommission({ gross: 100, discount: 10, vendorVat: 0 });
    assert.equal(result.commissionBase, 90);
    assert.equal(result.commissionAmount, 18);
    assert.equal(result.vendorNet, 72);
  });

  it("keeps VAT out of the base when the price includes it", () => {
    const result = calculateCommission({
      gross: 105,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
    });
    assert.equal(result.productNetExVat, 100);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.vendorNet, 85);
  });

  it("shows exclusive VAT separately and does not subtract it twice", () => {
    const result = calculateCommission({
      gross: 100,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: false,
    });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.vendorNet, 85);
  });

  it("skips platform own products", () => {
    const result = calculateCommission({
      gross: 100,
      discount: 0,
      vendorVat: 5,
      isPlatformOwn: true,
    });
    assert.equal(result.skipped, true);
    assert.equal(result.commissionAmount, 0);
    assert.equal(result.vendorNet, 0);
    assert.equal(result.vendorVat, 0);
  });

  it("stores shipping beside the base and does not pay it", () => {
    const result = calculateCommission({
      gross: 100,
      discount: 0,
      vendorVat: 0,
      shippingAmount: 15,
    });
    assert.equal(result.shippingAmount, 15);
    assert.equal(result.shippingAllocation, "unassigned");
    assert.equal(result.commissionBase, 100);
    assert.equal(result.vendorNet, 80);
  });

  it("rounds to fils", () => {
    assert.equal(toFils(80), 8000);
    assert.equal(roundMoney(10.005), 10.01);
  });

  it("subtracts a resolved adjustment from vendor net", () => {
    const result = calculateCommission({
      gross: 100,
      discount: 0,
      vendorVat: 0,
      resolvedAdjustment: 8,
    });
    assert.equal(result.vendorNet, 72);
  });
});

describe("qualification", () => {
  const fulfilled = new Date("2026-09-01T08:00:00.000Z");
  const ends = addDays(fulfilled, 14);

  it("qualifies after the return window with no open adjustment", () => {
    const result = qualifyLine({
      isPlatformOwn: false,
      vendorId: "v1",
      fulfilledAt: fulfilled,
      returnWindowEndsAt: ends,
      hasOpenAdjustment: false,
      now: new Date(ends.getTime() + 1000),
    });
    assert.equal(result.qualified, true);
    assert.equal(result.status, "qualified");
  });

  it("blocks an open refund", () => {
    const result = qualifyLine({
      isPlatformOwn: false,
      vendorId: "v1",
      fulfilledAt: fulfilled,
      returnWindowEndsAt: ends,
      hasOpenAdjustment: true,
      now: new Date("2026-10-01T00:00:00.000Z"),
    });
    assert.equal(result.qualified, false);
    assert.equal(result.reason, "open_adjustment");
  });

  it("does not qualify on the exact window end", () => {
    const result = qualifyLine({
      isPlatformOwn: false,
      vendorId: "v1",
      fulfilledAt: fulfilled,
      returnWindowEndsAt: ends,
      hasOpenAdjustment: false,
      now: ends,
    });
    assert.equal(result.qualified, false);
    assert.equal(result.reason, "return_window");
  });

  it("blocks own products even when fulfilled", () => {
    const result = qualifyLine({
      isPlatformOwn: true,
      vendorId: null,
      fulfilledAt: fulfilled,
      returnWindowEndsAt: ends,
      hasOpenAdjustment: false,
      now: new Date("2026-10-01T00:00:00.000Z"),
    });
    assert.equal(result.reason, "platform_own");
  });
});

describe("own products and seller signals", () => {
  it("matches tags, vendor name, and product id", () => {
    assert.equal(isPlatformOwnProduct({ tags: ["Gift-Hamper"] }, ownConfig), true);
    assert.equal(isPlatformOwnProduct({ vendorName: "nirvan earth" }, ownConfig), true);
    assert.equal(isPlatformOwnProduct({ productId: 123 }, ownConfig), true);
    assert.equal(isPlatformOwnProduct({ tags: ["honey"], vendorName: "Gulf Honey Co" }, ownConfig), false);
  });

  it("reads a Webkul seller property before the vendor field", () => {
    const signal = parseSellerSignal({
      vendor: "Ignored",
      properties: [{ name: "webkul_seller_id", value: "seller-9" }],
    });
    assert.equal(signal.externalKey, "seller-9");
  });

  it("accepts an extra seller property name from config", () => {
    const signal = parseSellerSignal(
      { properties: [{ name: "wk_seller", value: "rose" }], vendor: "Rose Co" },
      { propertyNames: ["wk_seller"] },
    );
    assert.equal(signal.externalKey, "rose");
    assert.equal(signal.vendorName, "Rose Co");
  });

  it("reads a sku prefix and falls back to vendor name", () => {
    assert.equal(parseSellerSignal({ sku: "honey::SKU-1", vendor: "Gulf Honey Co" }).externalKey, "honey");
    assert.deepEqual(parseSellerSignal({ vendor: "Desert Botanics" }), {
      externalKey: null,
      vendorName: "Desert Botanics",
    });
  });
});

describe("spec line money", () => {
  it("basic", () => {
    const result = computeLineMoney({ gross: 100, discount: 0, vendorVat: 0 });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorNet, 80);
    assert.equal(result.skipVendorSettlement, false);
  });

  it("discount", () => {
    const result = computeLineMoney({ gross: 100, discount: 10, vendorVat: 0 });
    assert.equal(result.productNet, 90);
    assert.equal(result.commissionBase, 90);
    assert.equal(result.commissionAmount, 18);
    assert.equal(result.vendorNet, 72);
  });

  it("vat_excluded", () => {
    const result = computeLineMoney({ gross: 100, discount: 0, vendorVat: 5 });
    assert.equal(result.productNet, 100);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.vendorNet, 85);
  });

  it("own_product", () => {
    const result = computeLineMoney({ gross: 100, discount: 0, vendorVat: 0, isPlatformOwn: true });
    assert.equal(result.skipVendorSettlement, true);
    assert.equal(result.commissionAmount, 0);
    assert.equal(result.vendorNet, 0);
  });

  it("shipping", () => {
    const result = computeLineMoney({ gross: 100, discount: 0, vendorVat: 0, shippingAmount: 15 });
    assert.equal(result.shippingAmount, 15);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.vendorNet, 80);
  });
});

describe("spec qualification", () => {
  const fulfilled = new Date("2026-09-01T08:00:00.000Z");
  const ends = returnWindowEndsAt(fulfilled, 14);

  it("not_fulfilled", () => {
    assert.equal(
      isQualified({
        isPlatformOwn: false,
        vendorId: "v1",
        fulfilledAt: null,
        returnWindowEndsAt: null,
        hasOpenAdjustment: false,
        now: new Date("2026-10-01T00:00:00.000Z"),
      }),
      false,
    );
  });

  it("in_return_window", () => {
    assert.equal(
      isQualified({
        isPlatformOwn: false,
        vendorId: "v1",
        fulfilledAt: fulfilled,
        returnWindowEndsAt: ends,
        hasOpenAdjustment: false,
        now: new Date(ends.getTime() - 1000),
      }),
      false,
    );
  });

  it("open_refund", () => {
    assert.equal(
      isQualified({
        isPlatformOwn: false,
        vendorId: "v1",
        fulfilledAt: fulfilled,
        returnWindowEndsAt: ends,
        hasOpenAdjustment: true,
        now: new Date(ends.getTime() + 1000),
      }),
      false,
    );
  });

  it("qualified", () => {
    assert.equal(
      isQualified({
        isPlatformOwn: false,
        vendorId: "v1",
        fulfilledAt: fulfilled,
        returnWindowEndsAt: ends,
        hasOpenAdjustment: false,
        now: new Date(ends.getTime() + 1000),
      }),
      true,
    );
  });
});

describe("spec sellers", () => {
  it("resolveSeller reads webkul_seller_id", () => {
    assert.deepEqual(
      resolveSeller({ properties: [{ name: "webkul_seller_id", value: "seller-9" }], vendor: "Gulf Honey Co" }),
      { webkulSellerId: "seller-9", sellerName: "Gulf Honey Co" },
    );
    assert.equal(resolveSeller({}), null);
  });

  it("isPlatformOwn matches the configured tag", () => {
    assert.equal(isPlatformOwn({ tags: ["gift-hamper"], id: 1 }, { vendor: "Other" }, ownConfig), true);
    assert.equal(isPlatformOwn({ tags: ["honey"], id: 2 }, { vendor: "Gulf Honey Co" }, ownConfig), false);
  });
});

describe("11 Nov 2026 worked examples", () => {
  it("VAT vendor: commission on ex-VAT product after the included delivery allowance", () => {
    const result = exampleVatVendor.result;
    assert.equal(result.productSellingAfterDiscount, 126);
    assert.equal(result.productNetExVat, 120);
    assert.equal(result.deliveryAllowance, 20);
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 6);
    assert.equal(result.deliveryAllocation, "vendor");
    assert.equal(result.vendorNet, 106);
  });

  it("pays the included delivery allowance to the vendor", () => {
    assert.equal(exampleVatVendorDeliveryPaid.result.commissionBase, 100);
    assert.equal(exampleVatVendorDeliveryPaid.result.commissionAmount, 20);
    assert.equal(exampleVatVendorDeliveryPaid.result.vendorNet, 106);
  });

  it("non-VAT vendor: no VAT line, delivery allowance out of the base and paid to the vendor", () => {
    const result = exampleNonVatVendor.result;
    assert.equal(result.vendorVat, 0);
    assert.equal(result.productSellingAfterDiscount, 150);
    assert.equal(result.commissionBase, 120);
    assert.equal(result.commissionAmount, 24);
    assert.equal(result.deliveryAllocation, "vendor");
    assert.equal(result.vendorNet, 126);
  });

  it("excludes a platform gift hamper from vendor settlement", () => {
    assert.equal(exampleGiftHamper.result.skipped, true);
    assert.equal(exampleGiftHamper.result.commissionAmount, 0);
    assert.equal(exampleGiftHamper.result.vendorNet, 0);
    assert.equal(exampleGiftHamper.result.vendorVat, 0);
  });

  it("mixed-vendor order settles only the two third-party lines", () => {
    const order = mixedVendorOrder();
    assert.equal(order.lines.length, 3);
    assert.equal(order.customerProductTotal, 456);
    assert.equal(order.separateShipping, 15);
    assert.equal(order.commissionTotal, 44);
    assert.equal(order.vendorEntitlementTotal, 232);
    assert.equal(order.lines[2]!.result.skipped, true);
  });

  it("reads an included delivery allowance from line properties", () => {
    assert.deepEqual(
      parseDeliveryAllowance({
        properties: [
          { name: "delivery_allowance", value: "20" },
          { name: "delivery_allocation", value: "vendor" },
        ],
      }),
      { amount: 20, allocation: "vendor", source: "property" },
    );
    assert.deepEqual(parseDeliveryAllowance({}), {
      amount: 0,
      allocation: "unassigned",
      source: "default",
    });
    assert.deepEqual(
      parseDeliveryAllowance({
        properties: [
          { name: "included_delivery_allowance", value: "10" },
          { name: "delivery_allocation", value: "unassigned" },
        ],
      }),
      { amount: 10, allocation: "vendor", source: "property" },
    );
  });
});

describe("own-product checkout delivery", () => {
  it("charges AED 19 once under AED 199 and nothing at the threshold", () => {
    assert.equal(expectedOwnProductDeliveryAed(0), 0);
    assert.equal(expectedOwnProductDeliveryAed(198.99), 19);
    assert.equal(expectedOwnProductDeliveryAed(199), 0);
    assert.equal(expectedOwnProductDeliveryAed(400), 0);
  });
});

describe("cancel and unpaid qualification", () => {
  const fulfilled = new Date("2026-09-01T08:00:00.000Z");
  const ends = addDays(fulfilled, 14);
  const now = new Date(ends.getTime() + 1000);
  const base = {
    isPlatformOwn: false,
    vendorId: "v1",
    fulfilledAt: fulfilled,
    returnWindowEndsAt: ends,
    hasOpenAdjustment: false,
    now,
  };

  it("blocks a cancelled order", () => {
    assert.equal(qualifyLine({ ...base, cancelled: true }).reason, "cancelled");
  });

  it("blocks a fully refunded order", () => {
    assert.equal(qualifyLine({ ...base, financialStatus: "refunded" }).reason, "refunded");
  });

  it("blocks an unpaid order", () => {
    assert.equal(qualifyLine({ ...base, financialStatus: "pending" }).reason, "unpaid");
  });

  it("still qualifies a paid order", () => {
    assert.equal(qualifyLine({ ...base, financialStatus: "paid" }).qualified, true);
  });
});

describe("rule flags", () => {
  it("can leave vendor VAT out of the net", () => {
    const result = calculateCommission({
      gross: 105,
      discount: 0,
      vendorVat: 5,
      taxesIncluded: true,
      includeVendorVatInNet: false,
    });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorVat, 5);
    assert.equal(result.vendorNet, 80);
  });

  it("can keep an included delivery allowance inside the commission base", () => {
    const result = calculateCommission({
      gross: 100,
      discount: 0,
      deliveryAllowance: 20,
      excludeDeliveryAllowanceFromCommissionBase: false,
    });
    assert.equal(result.commissionBase, 100);
    assert.equal(result.commissionAmount, 20);
    assert.equal(result.vendorNet, 80);
  });
});

describe("Dubai month", () => {
  it("rolls the UTC evening of the 30th into the next Dubai month", () => {
    assert.equal(dubaiYearMonth(new Date("2026-09-30T22:00:00.000Z")), "2026-10");
    assert.equal(dubaiYearMonth(new Date("2026-10-01T00:00:00.000Z")), "2026-10");
  });
});

describe("Shopify-sourced delivery allocation", () => {
  it("Single vendor, line allowance only", () => {
    const lines = [
      {
        shopifyLineId: "l1",
        vendorId: "v1",
        vendorName: "Rose Co",
        webkulSellerId: "rose-1",
        gross: 100,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 10,
      },
    ];
    const shipping: Array<{ price: number; title: string }> = [];
    const allocations = allocateOrderDelivery(lines, shipping, {
      deliverySourcePriority: "line_allowance_first",
    });

    assert.equal(allocations.length, 1);
    assert.equal(allocations[0].deliveryAllocated, 10);
    assert.equal(allocations[0].deliverySource, "allowance");
    assert.equal(allocations[0].needsReview, false);

    const money = calculateCommission({
      gross: 100,
      discount: 0,
      deliveryAllocated: allocations[0].deliveryAllocated,
      deliverySource: allocations[0].deliverySource,
      vatRegistered: false,
    });
    // commissionBase = 100 - 10 = 90; commission = 18; vendorNet = 90 - 18 + 10 = 82
    assert.equal(money.commissionBase, 90);
    assert.equal(money.commissionAmount, 18);
    assert.equal(money.vendorNet, 82);
    assert.equal(money.deliveryAllocated, 10);
    assert.equal(money.deliverySource, "allowance");
  });

  it("One brand, multiple products, one shipping_line -> split by by_line_value and by full_to_brand", () => {
    const lines = [
      {
        shopifyLineId: "l1",
        vendorId: "v1",
        vendorName: "Rose Co",
        webkulSellerId: "rose-1",
        gross: 100,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 0,
      },
      {
        shopifyLineId: "l2",
        vendorId: "v1",
        vendorName: "Rose Co",
        webkulSellerId: "rose-1",
        gross: 200,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 0,
      },
    ];
    const shipping = [{ price: 30, title: "Rose Co Shipping", code: "rose-1" }];
    const vendors = [{ id: "v1", name: "Rose Co", webkulSellerId: "rose-1" }];

    // 1) split by by_line_value: 100/(100+200) = 1/3 -> 10 AED, 200/300 = 2/3 -> 20 AED
    const byValueAlloc = allocateOrderDelivery(lines, shipping, {
      vendors,
      deliverySourcePriority: "line_allowance_first",
      brandShippingSplit: "by_line_value",
    });

    assert.equal(byValueAlloc[0].deliveryAllocated, 10);
    assert.equal(byValueAlloc[0].deliverySource, "shipping_line");
    assert.equal(byValueAlloc[1].deliveryAllocated, 20);
    assert.equal(byValueAlloc[1].deliverySource, "shipping_line");

    const m1 = calculateCommission({
      gross: 100,
      discount: 0,
      deliveryAllocated: byValueAlloc[0].deliveryAllocated,
      deliverySource: byValueAlloc[0].deliverySource,
      vatRegistered: false,
    });
    const m2 = calculateCommission({
      gross: 200,
      discount: 0,
      deliveryAllocated: byValueAlloc[1].deliveryAllocated,
      deliverySource: byValueAlloc[1].deliverySource,
      vatRegistered: false,
    });
    // m1: base = 90, comm = 18, net = 72 + 10 = 82
    // m2: base = 180, comm = 36, net = 144 + 20 = 164
    // total net = 82 + 164 = 246
    assert.equal(m1.vendorNet, 82);
    assert.equal(m2.vendorNet, 164);
    assert.equal(m1.vendorNet + m2.vendorNet, 246);

    // 2) split by full_to_brand: line 1 gets full 30, line 2 gets 0
    const byFullAlloc = allocateOrderDelivery(lines, shipping, {
      vendors,
      deliverySourcePriority: "line_allowance_first",
      brandShippingSplit: "full_to_brand",
    });

    assert.equal(byFullAlloc[0].deliveryAllocated, 30);
    assert.equal(byFullAlloc[0].deliverySource, "shipping_line");
    assert.equal(byFullAlloc[1].deliveryAllocated, 0);
    assert.equal(byFullAlloc[1].deliverySource, "none");

    const mFull1 = calculateCommission({
      gross: 100,
      discount: 0,
      deliveryAllocated: byFullAlloc[0].deliveryAllocated,
      deliverySource: byFullAlloc[0].deliverySource,
      vatRegistered: false,
    });
    const mFull2 = calculateCommission({
      gross: 200,
      discount: 0,
      deliveryAllocated: byFullAlloc[1].deliveryAllocated,
      deliverySource: byFullAlloc[1].deliverySource,
      vatRegistered: false,
    });
    // mFull1: base = 70, comm = 14, net = 56 + 30 = 86
    // mFull2: base = 200, comm = 40, net = 160 + 0 = 160
    // total net = 86 + 160 = 246! Identical total vendor net for the brand
    assert.equal(mFull1.vendorNet, 86);
    assert.equal(mFull2.vendorNet, 160);
    assert.equal(mFull1.vendorNet + mFull2.vendorNet, 246);
  });

  it("Two brands mixed cart with per-line allowances", () => {
    const lines = [
      {
        shopifyLineId: "l1",
        vendorId: "v1",
        vendorName: "Rose Co",
        webkulSellerId: "rose-1",
        gross: 100,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 15,
      },
      {
        shopifyLineId: "l2",
        vendorId: "v2",
        vendorName: "Oud Co",
        webkulSellerId: "oud-2",
        gross: 150,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 25,
      },
    ];
    const vendors = [
      { id: "v1", name: "Rose Co", webkulSellerId: "rose-1" },
      { id: "v2", name: "Oud Co", webkulSellerId: "oud-2" },
    ];
    const allocations = allocateOrderDelivery(lines, [], {
      vendors,
      deliverySourcePriority: "line_allowance_first",
    });

    assert.equal(allocations[0].deliveryAllocated, 15);
    assert.equal(allocations[0].deliverySource, "allowance");
    assert.equal(allocations[0].needsReview, false);

    assert.equal(allocations[1].deliveryAllocated, 25);
    assert.equal(allocations[1].deliverySource, "allowance");
    assert.equal(allocations[1].needsReview, false);
  });

  it("Multi-brand + single shipping total -> needs_review", () => {
    const lines = [
      {
        shopifyLineId: "l1",
        vendorId: "v1",
        vendorName: "Rose Co",
        webkulSellerId: "rose-1",
        gross: 100,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 0,
      },
      {
        shopifyLineId: "l2",
        vendorId: "v2",
        vendorName: "Oud Co",
        webkulSellerId: "oud-2",
        gross: 150,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 0,
      },
    ];
    const vendors = [
      { id: "v1", name: "Rose Co", webkulSellerId: "rose-1" },
      { id: "v2", name: "Oud Co", webkulSellerId: "oud-2" },
    ];
    // Order has a single shipping total that doesn't name either vendor
    const shipping = [{ price: 25, title: "Standard Delivery", code: "standard" }];

    const allocations = allocateOrderDelivery(lines, shipping, {
      vendors,
      deliverySourcePriority: "line_allowance_first",
    });

    assert.equal(allocations[0].needsReview, true);
    assert.equal(allocations[0].reviewReason, "unattributable_shipping");
    assert.equal(allocations[1].needsReview, true);
    assert.equal(allocations[1].reviewReason, "unattributable_shipping");

    // Qualification blocks lines that need review
    const q1 = qualifyLine({
      isPlatformOwn: false,
      vendorId: "v1",
      fulfilledAt: new Date("2026-10-01"),
      returnWindowEndsAt: new Date("2026-10-15"),
      hasOpenAdjustment: false,
      now: new Date("2026-10-20"),
      financialStatus: "paid",
      needsReview: allocations[0].needsReview,
    });
    assert.equal(q1.qualified, false);
    assert.equal(q1.status, "blocked");
    assert.equal(q1.reason, "needs_review");
  });

  it("Own product / hamper still net 0 to vendors", () => {
    const lines = [
      {
        shopifyLineId: "l-own",
        vendorId: null,
        vendorName: "Nirvan Earth",
        isPlatformOwn: true,
        gross: 120,
        discount: 0,
        quantity: 1,
        deliveryAllowance: 19,
      },
    ];
    const allocations = allocateOrderDelivery(lines, [{ price: 19, title: "Delivery" }]);
    assert.equal(allocations[0].deliveryAllocated, 0);
    assert.equal(allocations[0].deliverySource, "none");
    assert.equal(allocations[0].needsReview, false);

    const money = calculateCommission({
      gross: 120,
      discount: 0,
      deliveryAllocated: allocations[0].deliveryAllocated,
      isPlatformOwn: true,
    });
    assert.equal(money.skipped, true);
    assert.equal(money.vendorNet, 0);
    assert.equal(money.commissionBase, 0);
    assert.equal(money.commissionAmount, 0);
  });

  it("Missing seller id on non-own line -> needs_review", () => {
    const lines = [
      {
        shopifyLineId: "l-orphan",
        vendorId: null,
        vendorName: null,
        webkulSellerId: null,
        isPlatformOwn: false,
        gross: 80,
        discount: 0,
        quantity: 1,
      },
    ];
    const allocations = allocateOrderDelivery(lines, []);
    assert.equal(allocations[0].needsReview, true);
    assert.equal(allocations[0].reviewReason, "no_seller_id");
  });
});

describe("refund remaining line", () => {
  const original = { gross: 115, discount: 0, quantity: 1, vendorVat: 5, deliveryAllowance: 10 };

  it("clears a full refund", () => {
    const left = remainingLine({ ...original, refunds: [{ quantity: 1, subtotal: 115, totalTax: 5 }] });
    assert.equal(left.fullyRefunded, true);
    assert.equal(left.gross, 0);
    assert.equal(left.vendorVat, 0);
    assert.equal(left.deliveryAllowance, 0);
  });

  it("keeps half the allowance and VAT when one of two units is refunded", () => {
    const left = remainingLine({
      gross: 230,
      discount: 0,
      quantity: 2,
      vendorVat: 10,
      deliveryAllowance: 20,
      refunds: [{ quantity: 1, subtotal: 115, totalTax: 5 }],
    });
    assert.equal(left.fullyRefunded, false);
    assert.equal(left.gross, 115);
    assert.equal(left.vendorVat, 5);
    assert.equal(left.deliveryAllowance, 10);
    const money = calculateCommission({
      gross: left.gross,
      discount: left.discount,
      vendorVat: left.vendorVat,
      deliveryAllowance: left.deliveryAllowance,
      taxesIncluded: true,
    });
    assert.equal(money.commissionBase, 100);
    assert.equal(money.commissionAmount, 20);
    assert.equal(money.vendorNet, 95);
  });
});
