import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { disconnectDb, getDb, resetDatabase } from "../src/db.ts";
import { applyStripeDispute, ingestShopifyOrder } from "../src/ingest.ts";
import { ensureReturnSample } from "../src/seed-demo.ts";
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
const PAID = new Date("2026-10-20T10:00:00.000Z");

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

function line(id: number, title: string, price: number, seller: string, quantity = 1) {
  return {
    id,
    title,
    quantity,
    price,
    vendor: seller,
    properties: [{ name: "webkul_seller_id", value: seller }],
  };
}

function order(input: {
  id: number;
  lines: ReturnType<typeof line>[];
  refunds?: ShopifyOrder["refunds"];
  financialStatus?: string;
  paidAt?: string;
  fulfilledAt?: string;
}): ShopifyOrder {
  const paidAt = input.paidAt ?? "2026-09-02T08:00:00.000Z";
  const fulfilledAt = input.fulfilledAt ?? "2026-09-02T12:00:00.000Z";
  return {
    id: input.id,
    name: `#${input.id}`,
    currency: "AED",
    financial_status: input.financialStatus ?? "paid",
    fulfillment_status: "fulfilled",
    processed_at: paidAt,
    fulfillments: [{ created_at: fulfilledAt, line_items: input.lines.map((item) => ({ id: item.id })) }],
    line_items: input.lines,
    refunds: input.refunds,
  };
}

describe("Shopify refunds in the settlement ledger", () => {
  it("adds the dashboard test return once, with nothing left to pay", async () => {
    const first = await ensureReturnSample(db, config);
    const second = await ensureReturnSample(db, config);
    assert.equal(first.created, true);
    assert.equal(second.created, false);

    const line = await db.orderLine.findFirstOrThrow({
      where: { shopifyOrderId: "9005" },
      include: { adjustments: true },
    });
    assert.equal(line.title, "Test return — Desert rose oil 30ml");
    assert.equal(line.status, "blocked");
    assert.equal(line.blockReason, "refunded");
    assert.equal(Number(line.vendorNet), 0);
    assert.equal(Number(line.commissionAmount), 0);
    assert.equal(line.adjustments.filter((item) => item.type === "refund").length, 1);
    assert.equal(await db.orderLine.count({ where: { shopifyOrderId: "9005" } }), 1);
  });

  it("recalculates only the refunded line in a mixed cart", async () => {
    await ingestShopifyOrder(db, config, order({
      id: 9201,
      lines: [line(1, "Oil", 100, "alpha", 2), line(2, "Soap", 80, "beta")],
    }), ACTOR, PAID);

    await ingestShopifyOrder(db, config, order({
      id: 9201,
      lines: [line(1, "Oil", 100, "alpha", 2), line(2, "Soap", 80, "beta")],
      financialStatus: "partially_refunded",
      refunds: [{ id: 501, refund_line_items: [{ line_item_id: 1, quantity: 1, subtotal: 100 }] }],
    }), ACTOR, PAID);

    const oil = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "1" } });
    const soap = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "2" } });
    assert.equal(oil.status, "qualified");
    assert.equal(Number(oil.vendorNet), 80);
    assert.equal(Number(oil.commissionBase), 100);
    assert.equal(soap.status, "qualified");
    assert.equal(Number(soap.vendorNet), 64);
    assert.equal(Number(soap.commissionAmount), 16);
  });

  it("deducts a refund that arrives after the vendor was paid, on the next pack", async () => {
    await ingestShopifyOrder(db, config, order({
      id: 9202,
      lines: [line(1, "Oil", 100, "alpha")],
    }), ACTOR, PAID);
    const september = await generateMonthPack(db, config, "2026-09", ACTOR, PAID);
    const paidLine = september.lines.find((item) => item.kind === "payable");
    assert.ok(paidLine);
    assert.equal(Number(paidLine.vendorNetSum), 80);
    await db.settlementLine.update({
      where: { id: paidLine.id },
      data: { status: "transferred", stripeTransferId: "tr_test_refund" },
    });

    await ingestShopifyOrder(db, config, order({
      id: 9202,
      lines: [line(1, "Oil", 100, "alpha")],
      financialStatus: "refunded",
      refunds: [{ id: 502, refund_line_items: [{ line_item_id: 1, quantity: 1, subtotal: 100 }] }],
    }), ACTOR, PAID);

    const stillPaid = await db.settlementLine.findFirstOrThrow({ where: { id: paidLine.id } });
    assert.equal(Number(stillPaid.vendorNetSum), 80);
    assert.equal(stillPaid.stripeTransferId, "tr_test_refund");
    const clawback = await db.adjustment.findFirstOrThrow({ where: { type: "post_settlement_refund" } });
    assert.equal(clawback.status, "open");
    assert.equal(Number(clawback.amount), 80);
    assert.equal(await db.adjustment.count({ where: { type: "post_settlement_refund" } }), 1);

    await ingestShopifyOrder(db, config, order({
      id: 9203,
      lines: [line(3, "Balm", 200, "alpha")],
      paidAt: "2026-10-02T08:00:00.000Z",
      fulfilledAt: "2026-10-02T12:00:00.000Z",
    }), ACTOR, new Date("2026-11-05T10:00:00.000Z"));
    const october = await generateMonthPack(db, config, "2026-10", ACTOR, new Date("2026-11-05T10:00:00.000Z"));
    const next = october.lines.find((item) => item.kind === "payable");
    assert.ok(next);
    assert.equal(Number(next.vendorNetSum), 80);
    assert.equal(Number(next.adjustmentSum), 80);
    const applied = await db.adjustment.findFirstOrThrow({ where: { type: "post_settlement_refund" } });
    assert.equal(applied.status, "resolved");
    assert.equal(applied.appliedSettlementLineId, next.id);
  });

  it("carries a negative balance instead of paying the vendor", async () => {
    await ingestShopifyOrder(db, config, order({
      id: 9204,
      lines: [line(1, "Oil", 100, "alpha")],
    }), ACTOR, PAID);
    const september = await generateMonthPack(db, config, "2026-09", ACTOR, PAID);
    const paidLine = september.lines.find((item) => item.kind === "payable");
    assert.ok(paidLine);
    await db.settlementLine.update({
      where: { id: paidLine.id },
      data: { status: "transferred", stripeTransferId: "tr_test_carry" },
    });
    await ingestShopifyOrder(db, config, order({
      id: 9204,
      lines: [line(1, "Oil", 100, "alpha")],
      financialStatus: "refunded",
      refunds: [{ id: 504, refund_line_items: [{ line_item_id: 1, quantity: 1, subtotal: 100 }] }],
    }), ACTOR, PAID);
    await ingestShopifyOrder(db, config, order({
      id: 9205,
      lines: [line(5, "Small soap", 50, "alpha")],
      paidAt: "2026-10-02T08:00:00.000Z",
      fulfilledAt: "2026-10-02T12:00:00.000Z",
    }), ACTOR, new Date("2026-11-05T10:00:00.000Z"));
    const october = await generateMonthPack(db, config, "2026-10", ACTOR, new Date("2026-11-05T10:00:00.000Z"));
    const carried = october.lines.find((item) => item.vendorId === paidLine.vendorId && item.kind === "payable");
    assert.ok(carried);
    assert.equal(carried.status, "carried");
    assert.equal(Number(carried.vendorNetSum), 0);
    const remainder = await db.adjustment.findFirstOrThrow({ where: { type: "balance_carry" } });
    assert.equal(remainder.status, "open");
    assert.equal(Number(remainder.amount), 40);
  });

  it("holds a line while a Stripe dispute is open and releases it when the dispute is won", async () => {
    await ingestShopifyOrder(db, config, order({
      id: 9206,
      lines: [line(1, "Oil", 100, "alpha")],
    }), ACTOR, PAID);
    const opened = await applyStripeDispute(db, config, {
      type: "charge.dispute.created",
      data: { object: { id: "dp_1", amount: 10000, currency: "aed", status: "needs_response", metadata: { shopify_order_id: "9206" } } },
    });
    assert.equal(opened.matched, true);
    let row = await db.orderLine.findFirstOrThrow();
    assert.equal(row.status, "blocked");
    assert.equal(row.blockReason, "open_adjustment");

    await applyStripeDispute(db, config, {
      type: "charge.dispute.closed",
      data: { object: { id: "dp_1", amount: 10000, currency: "aed", status: "won", metadata: { shopify_order_id: "9206" } } },
    });
    row = await db.orderLine.findFirstOrThrow();
    assert.equal(row.status, "qualified");
    assert.equal(Number(row.vendorNet), 80);
  });
});
