import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { disconnectDb, getDb, resetDatabase } from "../src/db.ts";
import { ingestShopifyOrder } from "../src/ingest.ts";
import { generateMonthPack } from "../src/pack.ts";
import type { ShopifyOrder } from "../src/types.ts";
import type { PrismaClient } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/nirvan_settlement_test";
process.env.ADMIN_PASSWORD = "nirvan-test-only";
process.env.SESSION_SECRET = "test-secret";
process.env.APPROVER_EMAILS = "admin@nirvanearth.com";
process.env.STRIPE_SECRET_KEY = "";
process.env.RESEND_API_KEY = "";
process.env.SHOPIFY_ADMIN_TOKEN = "";
process.env.APP_URL = "http://localhost:3000";

const ACTOR = "admin@nirvanearth.com";
const NOW = new Date("2026-10-12T10:00:00.000Z");

let db: PrismaClient;
let config: AppConfig;

before(async () => {
  config = loadConfig();
  db = getDb();
});

beforeEach(async () => {
  await resetDatabase(db);
});

after(async () => {
  await disconnectDb();
});

describe("Shopify-sourced delivery & free Webkul path settlement", () => {
  it("1. Single vendor, line allowance only", async () => {
    const order: ShopifyOrder = {
      id: 8101,
      name: "#8101",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 101 }] }],
      line_items: [
        {
          id: 101,
          title: "Artisan Candle",
          quantity: 1,
          price: 100,
          vendor: "Candle Studio",
          properties: [
            { name: "webkul_seller_id", value: "seller-candle" },
            { name: "delivery_allowance", value: "20" },
          ],
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    // Vendor auto-creation verification
    const vendor = await db.vendor.findFirst({ where: { webkulSellerId: "seller-candle" } });
    assert.ok(vendor);
    assert.equal(vendor.name, "Candle Studio");
    assert.equal(vendor.vatRegistered, false);
    assert.equal(vendor.payoutMethod, "stripe_connect");
    assert.equal(vendor.active, true);

    // Line calculation verification
    const line = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "101" } });
    assert.equal(line.vendorId, vendor.id);
    assert.equal(Number(line.deliveryAllocated), 20);
    assert.equal(line.deliverySource, "allowance");
    assert.equal(line.needsReview, false);
    assert.equal(Number(line.commissionBase), 80); // 100 - 20
    assert.equal(Number(line.commissionAmount), 16); // 20% of 80
    assert.equal(Number(line.vendorNet), 84); // 80 - 16 + 20
    assert.equal(line.status, "qualified");

    // Pack exposure
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.find((l) => l.vendorId === vendor.id);
    assert.ok(payable);
    assert.equal(Number(payable.deliveryAllocated), 20);
    assert.equal(payable.deliverySource, "allowance");
    assert.equal(payable.needsReview, false);
    assert.equal(Number(payable.vendorNetSum), 84);
  });

  it("2. One brand, multiple products, one shipping_line split by by_line_value", async () => {
    // Config: deliverySourcePriority: brand_shipping_first, brandShippingSplit: by_line_value
    const splitConfig: AppConfig = {
      ...config,
      deliverySourcePriority: "brand_shipping_first",
      brandShippingSplit: "by_line_value",
    };

    const order: ShopifyOrder = {
      id: 8102,
      name: "#8102",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 201 }, { id: 202 }] }],
      shipping_lines: [
        { price: "20.00", title: "Brand Shipping", code: "seller-brand" },
      ],
      line_items: [
        {
          id: 201,
          title: "Brand Item 1",
          quantity: 1,
          price: 60,
          vendor: "Brand Co",
          properties: [{ name: "webkul_seller_id", value: "seller-brand" }],
        },
        {
          id: 202,
          title: "Brand Item 2",
          quantity: 1,
          price: 40,
          vendor: "Brand Co",
          properties: [{ name: "webkul_seller_id", value: "seller-brand" }],
        },
      ],
    };

    await ingestShopifyOrder(db, splitConfig, order, ACTOR, NOW);

    const l1 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "201" } });
    const l2 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "202" } });

    // 20 AED shipping split 60:40 by line value -> 12 AED and 8 AED
    assert.equal(Number(l1.deliveryAllocated), 12);
    assert.equal(l1.deliverySource, "shipping_line");
    assert.equal(Number(l2.deliveryAllocated), 8);
    assert.equal(l2.deliverySource, "shipping_line");

    // L1: gross 60 - deliv 12 = base 48. Comm = 48 * 0.2 = 9.60. Net = 48 - 9.60 + 12 = 50.40
    assert.equal(Number(l1.commissionBase), 48);
    assert.equal(Number(l1.commissionAmount), 9.6);
    assert.equal(Number(l1.vendorNet), 50.4);

    // L2: gross 40 - deliv 8 = base 32. Comm = 32 * 0.2 = 6.40. Net = 32 - 6.40 + 8 = 33.60
    assert.equal(Number(l2.commissionBase), 32);
    assert.equal(Number(l2.commissionAmount), 6.4);
    assert.equal(Number(l2.vendorNet), 33.6);

    // Total net to vendor = 50.40 + 33.60 = 84.00 (100 total - 16 commission = 84 net)
    assert.equal(Number(l1.vendorNet) + Number(l2.vendorNet), 84);
  });

  it("2b. One brand, multiple products, one shipping_line split by full_to_brand", async () => {
    // Config: deliverySourcePriority: brand_shipping_first, brandShippingSplit: full_to_brand
    const fullConfig: AppConfig = {
      ...config,
      deliverySourcePriority: "brand_shipping_first",
      brandShippingSplit: "full_to_brand",
    };

    const order: ShopifyOrder = {
      id: 8103,
      name: "#8103",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 301 }, { id: 302 }] }],
      shipping_lines: [
        { price: "20.00", title: "Brand Shipping", code: "seller-brand" },
      ],
      line_items: [
        {
          id: 301,
          title: "Brand Item 1",
          quantity: 1,
          price: 60,
          vendor: "Brand Co",
          properties: [{ name: "webkul_seller_id", value: "seller-brand" }],
        },
        {
          id: 302,
          title: "Brand Item 2",
          quantity: 1,
          price: 40,
          vendor: "Brand Co",
          properties: [{ name: "webkul_seller_id", value: "seller-brand" }],
        },
      ],
    };

    await ingestShopifyOrder(db, fullConfig, order, ACTOR, NOW);

    const l1 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "301" } });
    const l2 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "302" } });

    // full_to_brand puts entire 20 on first line
    assert.equal(Number(l1.deliveryAllocated), 20);
    assert.equal(l1.deliverySource, "shipping_line");
    assert.equal(Number(l2.deliveryAllocated), 0);
    assert.equal(l2.deliverySource, "none");

    // L1: gross 60 - deliv 20 = base 40. Comm = 40 * 0.2 = 8. Net = 40 - 8 + 20 = 52
    assert.equal(Number(l1.commissionBase), 40);
    assert.equal(Number(l1.commissionAmount), 8);
    assert.equal(Number(l1.vendorNet), 52);

    // L2: gross 40 - deliv 0 = base 40. Comm = 40 * 0.2 = 8. Net = 40 - 8 + 0 = 32
    assert.equal(Number(l2.commissionBase), 40);
    assert.equal(Number(l2.commissionAmount), 8);
    assert.equal(Number(l2.vendorNet), 32);

    // Total net to vendor remains identical: 52 + 32 = 84
    assert.equal(Number(l1.vendorNet) + Number(l2.vendorNet), 84);
  });

  it("3. Two brands mixed cart with per-line allowances", async () => {
    const order: ShopifyOrder = {
      id: 8104,
      name: "#8104",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 401 }, { id: 402 }] }],
      line_items: [
        {
          id: 401,
          title: "Brand A Tonic",
          quantity: 1,
          price: 100,
          vendor: "Brand A",
          properties: [
            { name: "webkul_seller_id", value: "brand-a" },
            { name: "delivery_allowance", value: "15" },
          ],
        },
        {
          id: 402,
          title: "Brand B Cream",
          quantity: 1,
          price: 200,
          vendor: "Brand B",
          properties: [
            { name: "webkul_seller_id", value: "brand-b" },
            { name: "delivery_allowance", value: "25" },
          ],
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    const l1 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "401" } });
    const l2 = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "402" } });

    assert.equal(Number(l1.deliveryAllocated), 15);
    assert.equal(l1.deliverySource, "allowance");
    assert.equal(l1.needsReview, false);
    assert.equal(Number(l1.commissionBase), 85);
    assert.equal(Number(l1.commissionAmount), 17);
    assert.equal(Number(l1.vendorNet), 83); // 85 - 17 + 15
    assert.equal(l1.status, "qualified");

    assert.equal(Number(l2.deliveryAllocated), 25);
    assert.equal(l2.deliverySource, "allowance");
    assert.equal(l2.needsReview, false);
    assert.equal(Number(l2.commissionBase), 175);
    assert.equal(Number(l2.commissionAmount), 35);
    assert.equal(Number(l2.vendorNet), 165); // 175 - 35 + 25
    assert.equal(l2.status, "qualified");

    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.filter((l) => l.kind === "payable");
    assert.equal(payable.length, 2);
  });

  it("4. Multi-brand + single unattributable shipping total marks needs_review", async () => {
    const order: ShopifyOrder = {
      id: 8105,
      name: "#8105",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 501 }, { id: 502 }] }],
      shipping_lines: [
        { price: "25.00", title: "Standard Delivery", code: "standard" },
      ],
      line_items: [
        {
          id: 501,
          title: "Brand X Oil",
          quantity: 1,
          price: 100,
          vendor: "Brand X",
          properties: [{ name: "webkul_seller_id", value: "brand-x" }],
        },
        {
          id: 502,
          title: "Brand Y Honey",
          quantity: 1,
          price: 150,
          vendor: "Brand Y",
          properties: [{ name: "webkul_seller_id", value: "brand-y" }],
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    const lines = await db.orderLine.findMany({ where: { shopifyOrderId: "8105" } });
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(line.needsReview, true);
      assert.equal(line.status, "blocked");
      assert.equal(line.blockReason, "needs_review");
    }

    // Must not qualify for auto-payable in pack
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.filter((l) => l.kind === "payable");
    assert.equal(payable.length, 0);

    const held = pack.lines.filter((l) => l.kind === "held");
    assert.equal(held.length, 2);
    assert.equal(held.every((l) => l.needsReview === true), true);
  });

  it("5. Own product / hamper stays net 0 to vendors", async () => {
    const order: ShopifyOrder = {
      id: 8106,
      name: "#8106",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 601 }, { id: 602 }] }],
      line_items: [
        {
          id: 601,
          title: "Luxury Hamper",
          quantity: 1,
          price: 350,
          vendor: "Nirvan Earth",
          product_tags: ["gift-hamper", "nirvan-own"],
        },
        {
          id: 602,
          title: "Partner Herb Tea",
          quantity: 1,
          price: 80,
          vendor: "Tea House",
          properties: [
            { name: "webkul_seller_id", value: "tea-house" },
            { name: "delivery_allowance", value: "10" },
          ],
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    const hamper = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "601" } });
    const tea = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "602" } });

    assert.equal(hamper.isPlatformOwn, true);
    assert.equal(hamper.vendorId, null);
    assert.equal(Number(hamper.vendorNet), 0);
    assert.equal(Number(hamper.commissionAmount), 0);
    assert.equal(Number(hamper.deliveryAllocated), 0);

    assert.equal(tea.isPlatformOwn, false);
    assert.notEqual(tea.vendorId, null);
    assert.equal(Number(tea.deliveryAllocated), 10);
    assert.equal(tea.deliverySource, "allowance");
    // Tea: 80 - 10 = base 70; comm = 14; net = 70 - 14 + 10 = 66
    assert.equal(Number(tea.vendorNet), 66);

    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.filter((l) => l.kind === "payable");
    assert.equal(payable.length, 1);
    assert.equal(payable[0].vendorId, tea.vendorId);
    assert.equal(Number(payable[0].vendorNetSum), 66);
  });

  it("6. Refund path adjusts qualification", async () => {
    const order: ShopifyOrder = {
      id: 8107,
      name: "#8107",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 701 }] }],
      line_items: [
        {
          id: 701,
          title: "Scented Balm",
          quantity: 1,
          price: 90,
          vendor: "Balm Co",
          properties: [
            { name: "webkul_seller_id", value: "balm-co" },
            { name: "delivery_allowance", value: "10" },
          ],
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    let line = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "701" } });
    assert.equal(line.status, "qualified");

    // Customer refund arrives
    const refundedOrder: ShopifyOrder = {
      ...order,
      refunds: [
        {
          id: 991,
          refund_line_items: [
            { id: 1, line_item_id: 701, quantity: 1, subtotal: 90 },
          ],
        },
      ],
    };

    await ingestShopifyOrder(db, config, refundedOrder, ACTOR, NOW);

    line = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "701" } });
    assert.equal(line.status, "blocked");
    assert.equal(line.blockReason, "refunded");
    assert.equal(Number(line.vendorNet), 0);
    assert.equal(Number(line.commissionAmount), 0);
  });

  it("7. Missing seller ID on non-own line marks needs_review", async () => {
    const order: ShopifyOrder = {
      id: 8108,
      name: "#8108",
      currency: "AED",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      processed_at: "2026-09-10T08:00:00.000Z",
      fulfillments: [{ created_at: "2026-09-11T08:00:00.000Z", line_items: [{ id: 801 }] }],
      line_items: [
        {
          id: 801,
          title: "Mystery Third Party Product",
          quantity: 1,
          price: 120,
          // No seller property, and vendor is an unknown external string
          vendor: "Unknown Artisan Never In DB",
        },
      ],
    };

    await ingestShopifyOrder(db, config, order, ACTOR, NOW);

    const line = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "801" } });
    assert.equal(line.vendorId, null);
    assert.equal(line.isPlatformOwn, false);
    assert.equal(line.needsReview, true);
    assert.equal(line.status, "blocked");
    assert.equal(line.blockReason, "needs_review");

    // Cannot qualify for settlement without admin fix
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    assert.equal(pack.lines.filter((l) => l.kind === "payable").length, 0);
  });
});
