import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createMailer } from "../src/mailer.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { disconnectDb, getDb, resetDatabase } from "../src/db.ts";
import { executePack, markManualPaid } from "../src/execute.ts";
import { ingestShopifyOrder, requalifyLines } from "../src/ingest.ts";
import { money } from "../src/money-db.ts";
import { approvePack, generateMonthPack, submitPack } from "../src/pack.ts";
import { buildApp } from "../src/server.ts";
import { SimulatedGateway } from "../src/stripe.ts";
import type { ShopifyOrder } from "../src/types.ts";
import type { PrismaClient } from "@prisma/client";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/nirvan_settlement_test";
process.env.ADMIN_PASSWORD = "nirvan-test-only";
process.env.SESSION_SECRET = "test-secret";
process.env.APPROVER_EMAILS = "admin@nirvanearth.com";
process.env.NOTIFY_EMAIL = "admin@nirvanearth.com";
process.env.EMAIL_FROM = "settlement@localhost";
process.env.RESEND_API_KEY = "";
process.env.STRIPE_SECRET_KEY = "";
process.env.SHOPIFY_ADMIN_TOKEN = "";
process.env.RETURN_WINDOW_DAYS = "14";
process.env.COMMISSION_RATE = "0.20";
process.env.PLATFORM_OWN_TAGS = "nirvan-own,gift-hamper";
process.env.PLATFORM_OWN_VENDOR_NAMES = "Nirvan Earth";
process.env.PLATFORM_OWN_PRODUCT_IDS = "";
process.env.APP_URL = "http://localhost:3000";

const ACTOR = "admin@nirvanearth.com";
const NOW = new Date("2026-10-12T10:00:00.000Z");

let db: PrismaClient;
let config: AppConfig;

before(async () => {
  config = loadConfig();
  db = getDb();
  const rows = await db.$queryRawUnsafe<Array<{ name: string }>>("SELECT current_database() AS name");
  assert.equal(rows[0]?.name, "nirvan_settlement_test");
});

beforeEach(async () => {
  await resetDatabase(db);
});

after(async () => {
  await disconnectDb();
});

describe("settlement matrix", () => {
  it("refuses a live Stripe key", () => {
    assert.throws(() =>
      loadConfig({
        NODE_ENV: "development",
        DATABASE_URL: process.env.DATABASE_URL,
        STRIPE_SECRET_KEY: "sk_live_not_allowed",
      }),
    );
  });

  it("1 single vendor: 20% and shipping kept separate", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 1,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      shipping: 15,
      lines: [{ id: 11, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const snapshot = await db.orderSnapshot.findFirstOrThrow();
    assert.equal(money(snapshot.shippingTotal), 15);
    assert.equal(snapshot.shippingAllocation, "platform");
    assert.equal(money(snapshot.expectedOwnDelivery), 0);
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.filter((line) => line.kind === "payable");
    assert.equal(payable.length, 1);
    assert.equal(money(payable[0]!.commissionBaseSum), 100);
    assert.equal(money(payable[0]!.commissionSum), 20);
    assert.equal(money(payable[0]!.vendorNetSum), 80);
  });

  it("2 mixed cart: one settlement line and one transfer per vendor", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await vendor("Gulf Honey Co", { stripeAccountId: "acct_honey" });
    await ingest(order({
      id: 2,
      paidAt: "2026-09-03T08:00:00.000Z",
      fulfilledAt: "2026-09-03T12:00:00.000Z",
      lines: [
        { id: 21, title: "Oil", price: 100, vendor: "Desert Botanics" },
        { id: 22, title: "Honey", price: 50, vendor: "Gulf Honey Co" },
      ],
    }));
    const gateway = new SimulatedGateway();
    const results = await payMonth("2026-09", gateway);
    assert.equal(results.length, 2);
    assert.equal(gateway.calls.length, 2);
    assert.equal(new Set(results.map((result) => result.transferId)).size, 2);
  });

  it("3 own product: no vendor settlement line", async () => {
    await ingest(order({
      id: 3,
      paidAt: "2026-09-04T08:00:00.000Z",
      fulfilledAt: "2026-09-04T12:00:00.000Z",
      lines: [{ id: 31, title: "Hamper", price: 180, vendor: "Nirvan Earth", tags: ["gift-hamper"] }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(line.isPlatformOwn, true);
    assert.equal(line.vendorId, null);
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    assert.equal(pack.lines.length, 0);
  });

  it("4 VAT vendor: VAT is out of the commission base", async () => {
    await vendor("Desert Botanics", { vatRegistered: true, stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 4,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      taxesIncluded: true,
      lines: [{ id: 41, title: "Oil", price: 105, vat: 5, vendor: "Desert Botanics" }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(money(line.vendorVat), 5);
    assert.equal(money(line.commissionBase), 100);
    assert.equal(money(line.commissionAmount), 20);
    assert.equal(money(line.vendorNet), 85);
  });

  it("5 non-VAT vendor: no vendor VAT", async () => {
    await vendor("Gulf Honey Co", { vatRegistered: false });
    await ingest(order({
      id: 5,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      taxesIncluded: false,
      lines: [{ id: 51, title: "Honey", price: 100, vat: 5, vendor: "Gulf Honey Co" }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(money(line.vendorVat), 0);
    assert.equal(money(line.commissionBase), 100);
    assert.equal(money(line.commissionAmount), 20);
  });

  it("6 discount: commission is on the post-discount value", async () => {
    await vendor("Desert Botanics");
    await ingest(order({
      id: 6,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 61, title: "Oil", price: 100, discount: 10, vendor: "Desert Botanics" }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(money(line.commissionBase), 90);
    assert.equal(money(line.commissionAmount), 18);
    assert.equal(money(line.vendorNet), 72);
  });

  it("28 Oct mixed cart: delivery allowance, VAT, non-VAT, and hamper", async () => {
    await vendor("Desert Botanics", { vatRegistered: true, stripeAccountId: "acct_desert" });
    await vendor("Gulf Honey Co", { vatRegistered: false, stripeAccountId: "acct_honey" });
    await ingest(order({
      id: 28,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      taxesIncluded: true,
      shipping: 15,
      lines: [
        { id: 281, title: "Oil", price: 136, discount: 10, vat: 6, vendor: "Desert Botanics" },
        { id: 282, title: "Honey", price: 160, discount: 10, vat: 5, vendor: "Gulf Honey Co" },
        { id: 283, title: "Hamper", price: 180, vendor: "Nirvan Earth", tags: ["gift-hamper"] },
      ],
      lineExtras: {
        281: { allowance: 20, allocation: "unassigned" },
        282: { allowance: 30, allocation: "unassigned" },
      },
    }));

    const lines = await db.orderLine.findMany({ orderBy: { shopifyLineId: "asc" } });
    const oil = lines.find((line) => line.shopifyLineId === "281");
    const honey = lines.find((line) => line.shopifyLineId === "282");
    const hamper = lines.find((line) => line.shopifyLineId === "283");
    assert.ok(oil && honey && hamper);
    assert.equal(money(oil.commissionBase), 100);
    assert.equal(money(oil.commissionAmount), 20);
    assert.equal(money(oil.vendorVat), 6);
    assert.equal(money(oil.deliveryAllowance), 20);
    assert.equal(oil.deliveryAllocation, "vendor");
    assert.equal(money(oil.vendorNet), 106);
    assert.equal(money(honey.vendorVat), 0);
    assert.equal(money(honey.commissionBase), 120);
    assert.equal(money(honey.commissionAmount), 24);
    assert.equal(honey.deliveryAllocation, "vendor");
    assert.equal(money(honey.vendorNet), 126);
    assert.equal(hamper.isPlatformOwn, true);
    assert.equal(money(hamper.vendorNet), 0);

    const snapshot = await db.orderSnapshot.findFirstOrThrow();
    assert.equal(money(snapshot.shippingTotal), 15);
    assert.equal(snapshot.shippingAllocation, "platform");
    assert.equal(money(snapshot.ownProductSubtotal), 180);
    assert.equal(money(snapshot.expectedOwnDelivery), 19);

    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.filter((line) => line.kind === "payable");
    assert.equal(payable.length, 2);
    const nets = payable.map((line) => money(line.vendorNetSum)).sort((a, b) => a - b);
    assert.deepEqual(nets, [106, 126]);
  });

  it("#9004 allowance is paid to the vendor and checkout shipping stays off the net", async () => {
    await vendor("Desert Botanics", { vatRegistered: true, stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 9004,
      paidAt: "2026-09-08T08:00:00.000Z",
      fulfilledAt: "2026-09-08T12:00:00.000Z",
      taxesIncluded: true,
      shipping: 12,
      lines: [{ id: 5, title: "Desert rose oil, delivery included", price: 115, vat: 5, vendor: "Desert Botanics" }],
      lineExtras: { 5: { allowance: 10, allocation: "unassigned" } },
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(money(line.commissionBase), 100);
    assert.equal(money(line.commissionAmount), 20);
    assert.equal(money(line.vendorVat), 5);
    assert.equal(money(line.deliveryAllowance), 10);
    assert.equal(line.deliveryAllocation, "vendor");
    assert.equal(money(line.vendorNet), 95);
    assert.equal(money(line.shippingAmount), 0);
    const snapshot = await db.orderSnapshot.findFirstOrThrow();
    assert.equal(snapshot.shippingAllocation, "platform");
    assert.equal(money(snapshot.shippingTotal), 12);
    assert.equal(money(snapshot.expectedOwnDelivery), 0);
    const review = await db.auditEvent.findFirst({ where: { action: "order.shipping.review" } });
    assert.ok(review);
  });

  it("mixed cart uses only the own-product subtotal for the AED 19 rule", async () => {
    await vendor("Desert Botanics");
    await ingest(order({
      id: 199,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      shipping: 19,
      lines: [
        { id: 1991, title: "Own candle", price: 150, vendor: "Nirvan Earth", tags: ["nirvan-own"] },
        { id: 1992, title: "Oil", price: 500, vendor: "Desert Botanics" },
      ],
    }));
    const snapshot = await db.orderSnapshot.findFirstOrThrow();
    assert.equal(money(snapshot.ownProductSubtotal), 150);
    assert.equal(money(snapshot.expectedOwnDelivery), 19);
    assert.equal(snapshot.shippingAllocation, "platform");
    const oil = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "1992" } });
    const own = await db.orderLine.findFirstOrThrow({ where: { shopifyLineId: "1991" } });
    assert.equal(money(oil.vendorNet), 400);
    assert.equal(money(oil.shippingAmount), 0);
    assert.equal(money(own.vendorNet), 0);
    assert.equal(own.isPlatformOwn, true);

    await db.orderLine.deleteMany();
    await db.orderSnapshot.deleteMany();
    await db.auditEvent.deleteMany();
    await ingest(order({
      id: 200,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 2001, title: "Own set", price: 199, vendor: "Nirvan Earth", tags: ["nirvan-own"] }],
    }));
    const free = await db.orderSnapshot.findFirstOrThrow();
    assert.equal(money(free.ownProductSubtotal), 199);
    assert.equal(money(free.expectedOwnDelivery), 0);
  });

  it("manual bank execute waits, then mark paid stores advice and message ids", async () => {
    await vendor("Gulf Honey Co", {
      email: "gulf.honey@example.com",
      payoutMethod: "manual_bank",
    });
    await ingest(order({
      id: 77,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 771, title: "Honey", price: 80, vendor: "Gulf Honey Co" }],
    }));
    const gateway = new SimulatedGateway();
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const mailer = {
      async send(message: { to: string }) {
        if (message.to === "admin@nirvanearth.com") return { id: "re_manual_admin_1" };
        return { id: "c0ffee00-1111-4222-8333-444455556666" };
      },
    };
    await submitPack(db, config, mailer, pack.id, ACTOR);
    await approvePack(db, config, mailer, pack.id, ACTOR, undefined, NOW);
    const results = await executePack(db, config, mailer, gateway, pack.id, ACTOR);
    assert.equal(results[0]?.status, "awaiting_manual_payment");
    assert.equal(gateway.calls.length, 0);
    const waiting = await db.settlementLine.findFirstOrThrow({ where: { kind: "payable" } });
    assert.equal(waiting.stripeTransferId, null);
    await markManualPaid(db, config, mailer, waiting.id, ACTOR, "NE-BANK-77");
    const paid = await db.settlementLine.findFirstOrThrow({ where: { id: waiting.id } });
    assert.equal(paid.status, "manual_paid");
    assert.equal(paid.manualReference, "NE-BANK-77");
    assert.equal(paid.stripeTransferId, null);
    const invoice = await db.settlementInvoice.findUniqueOrThrow({ where: { settlementLineId: paid.id } });
    assert.match(invoice.number, /^NE-SA-2026-09-/);
    const adminMail = await db.emailMessage.findFirstOrThrow({
      where: { toEmail: "admin@nirvanearth.com", subject: { startsWith: "Payment advice" } },
    });
    const vendorMail = await db.emailMessage.findFirstOrThrow({
      where: { toEmail: "gulf.honey@example.com", subject: { startsWith: "Payment advice" } },
    });
    assert.equal(adminMail.providerMessageId, "re_manual_admin_1");
    assert.equal(vendorMail.providerMessageId, "c0ffee00-1111-4222-8333-444455556666");
    const vendorAudit = await db.auditEvent.findFirstOrThrow({ where: { action: "invoice.vendor_copy" } });
    const payload = vendorAudit.payloadJson as { providerMessageId?: string };
    assert.equal(payload.providerMessageId, "c0ffee00-1111-4222-8333-444455556666");
    await markManualPaid(db, config, mailer, waiting.id, ACTOR, "NE-BANK-77");
    assert.equal(await db.settlementInvoice.count(), 1);
    assert.equal(gateway.calls.length, 0);
  });

  it("cancelled order does not qualify", async () => {
    await vendor("Desert Botanics");
    await ingest(order({
      id: 29,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      cancelled: true,
      lines: [{ id: 291, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(line.status, "blocked");
    assert.equal(line.blockReason, "cancelled");
  });

  it("7 full refund before payout: blocked and not transferred", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 7,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 71, title: "Oil", price: 100, vendor: "Desert Botanics" }],
      refunds: [{ id: 701, lineId: 71, amount: 100 }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(line.status, "blocked");
    assert.equal(line.blockReason, "refunded");
    assert.equal(Number(line.vendorNet), 0);
    const gateway = new SimulatedGateway();
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    assert.equal(pack.lines.filter((item) => item.kind === "payable").length, 0);
    await submitPack(db, config, createMailer(config), pack.id, ACTOR);
    await approvePack(db, config, createMailer(config), pack.id, ACTOR, undefined, NOW);
    const results = await executePack(db, config, createMailer(config), gateway, pack.id, ACTOR);
    assert.equal(results.length, 0);
    assert.equal(gateway.calls.length, 0);
  });

  it("8 open chargeback: not qualified", async () => {
    await vendor("Desert Botanics");
    await ingest(order({
      id: 8,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 81, title: "Oil", price: 100, vendor: "Desert Botanics" }],
      adjustments: [{ type: "chargeback", amount: 100, lineId: 81 }],
    }));
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(line.status, "blocked");
    const adjustment = await db.adjustment.findFirstOrThrow();
    assert.equal(adjustment.type, "chargeback");
    assert.equal(adjustment.status, "open");
  });

  it("9 approve then transfer: id stored, email and audit written", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 9,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 91, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const gateway = new SimulatedGateway();
    const results = await payMonth("2026-09", gateway);
    assert.equal(results[0]?.status, "transferred");
    assert.ok(results[0]?.transferId);
    const stored = await db.settlementLine.findFirstOrThrow({ where: { kind: "payable" } });
    assert.equal(stored.status, "transferred");
    assert.equal(stored.stripeTransferId, results[0]?.transferId);
    const email = await db.emailMessage.findFirst({ where: { subject: { contains: "Transfer succeeded" } } });
    assert.ok(email);
    assert.match(email!.body, new RegExp(results[0]!.transferId!));
    const audit = await db.auditEvent.findFirst({ where: { action: "transfer.executed" } });
    assert.ok(audit);
  });

  it("10 transfer failure is stored and does not crash", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_invalid" });
    await ingest(order({
      id: 10,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 101, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const gateway = new SimulatedGateway();
    const results = await payMonth("2026-09", gateway);
    assert.equal(results[0]?.status, "failed");
    assert.match(results[0]?.error ?? "", /invalid_destination/);
    const line = await db.settlementLine.findFirstOrThrow({ where: { kind: "payable" } });
    assert.equal(line.status, "failed");
    assert.equal(line.stripeTransferId, null);
    const pack = await db.monthPack.findFirstOrThrow();
    assert.equal(pack.status, "executing");
  });

  it("requalify restores VAT net 85 and does not change a transferred amount", async () => {
    await vendor("Desert Botanics", { vatRegistered: true, stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 85,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      taxesIncluded: true,
      lines: [{ id: 851, title: "Desert rose oil 30ml", price: 105, vat: 5, vendor: "Desert Botanics" }],
    }));
    const before = await db.orderLine.findFirstOrThrow();
    assert.equal(money(before.vendorNet), 85);
    const gateway = new SimulatedGateway();
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    const payable = pack.lines.find((item) => item.kind === "payable");
    assert.ok(payable);
    await db.orderLine.updateMany({ where: { settlementLineId: payable.id }, data: { vendorNet: 80 } });
    await db.settlementLine.update({ where: { id: payable.id }, data: { vendorNetSum: 80 } });
    await submitPack(db, config, createMailer(config), pack.id, ACTOR);
    await approvePack(db, config, createMailer(config), pack.id, ACTOR, undefined, NOW);
    const results = await executePack(db, config, createMailer(config), gateway, pack.id, ACTOR);
    assert.equal(results[0]?.status, "transferred");
    const paid = await db.settlementLine.findFirstOrThrow({ where: { kind: "payable" } });
    assert.equal(money(paid.vendorNetSum), 80);
    const requalified = await requalifyLines(db, config, ACTOR, NOW);
    const line = await db.orderLine.findFirstOrThrow();
    assert.equal(money(line.vendorNet), 85);
    assert.equal(money(line.commissionBase), 100);
    assert.equal(money(line.commissionAmount), 20);
    assert.equal(money(line.vendorVat), 5);
    assert.equal(line.status, "packed");
    const stillPaid = await db.settlementLine.findFirstOrThrow({ where: { id: paid.id } });
    assert.equal(money(stillPaid.vendorNetSum), 80);
    assert.equal(stillPaid.stripeTransferId, results[0]?.transferId);
    assert.equal(requalified.transferredUnchanged.length, 1);
    assert.equal(requalified.transferredUnchanged[0]?.delta, 5);
    await db.monthPack.update({ where: { id: paid.monthPackId }, data: { status: "approved" } });
    const second = await executePack(db, config, createMailer(config), gateway, paid.monthPackId, ACTOR);
    assert.equal(gateway.calls.length, 1);
    assert.equal(second[0]?.status, "skipped");
    assert.equal(second[0]?.transferId, results[0]?.transferId);
  });

  it("11 a second execute does not create a second transfer", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 11,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 111, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const gateway = new SimulatedGateway();
    const pack = await generateMonthPack(db, config, "2026-09", ACTOR, NOW);
    await submitPack(db, config, createMailer(config), pack.id, ACTOR);
    await approvePack(db, config, createMailer(config), pack.id, ACTOR, undefined, NOW);
    await executePack(db, config, createMailer(config), gateway, pack.id, ACTOR);
    await db.monthPack.update({ where: { id: pack.id }, data: { status: "approved" } });
    const second = await executePack(db, config, createMailer(config), gateway, pack.id, ACTOR);
    assert.equal(gateway.calls.length, 1);
    assert.equal(await db.transferAttempt.count(), 1);
    assert.equal(second[0]?.status, "skipped");
  });

  it("12 unqualified at month cut-off is held, then rolls into the next month", async () => {
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 12,
      paidAt: "2026-10-02T08:00:00.000Z",
      fulfilledAt: "2026-10-02T12:00:00.000Z",
      lines: [{ id: 121, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const cutoff = await generateMonthPack(db, config, "2026-10", ACTOR, NOW);
    assert.equal(cutoff.lines.filter((line) => line.kind === "payable").length, 0);
    const held = cutoff.lines.filter((line) => line.kind === "held");
    assert.equal(held.length, 1);
    assert.equal(held[0]?.status, "blocked");

    await submitPack(db, config, createMailer(config), cutoff.id, ACTOR);
    await approvePack(db, config, createMailer(config), cutoff.id, ACTOR, undefined, NOW);
    const gateway = new SimulatedGateway();
    await executePack(db, config, createMailer(config), gateway, cutoff.id, ACTOR);
    assert.equal(gateway.calls.length, 0);

    const later = new Date("2026-10-20T10:00:00.000Z");
    const november = await generateMonthPack(db, config, "2026-11", "cli", later);
    const payable = november.lines.filter((line) => line.kind === "payable");
    assert.equal(payable.length, 1);
    assert.equal(money(payable[0]!.vendorNetSum), 80);
    assert.equal(payable[0]?.status, "qualified");
  });

  it("serves login, pack approval, and execute over HTTP", async () => {
    await db.adminUser.create({ data: { email: ACTOR } });
    await vendor("Desert Botanics", { stripeAccountId: "acct_desert" });
    await ingest(order({
      id: 13,
      paidAt: "2026-09-02T08:00:00.000Z",
      fulfilledAt: "2026-09-02T12:00:00.000Z",
      lines: [{ id: 131, title: "Oil", price: 100, vendor: "Desert Botanics" }],
    }));
    const gateway = new SimulatedGateway();
    const app = await buildApp({ config, db, gateway, mailer: createMailer(config) });
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: ACTOR, password: "nirvan-test-only" },
    });
    assert.equal(login.statusCode, 200);
    const setCookie = login.headers["set-cookie"];
    const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    const home = await app.inject({ method: "GET", url: "/" });
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /settlement ledger/i);

    const created = await app.inject({
      method: "POST",
      url: "/api/packs/generate",
      headers: { cookie },
      payload: { yearMonth: "2026-09" },
    });
    assert.equal(created.statusCode, 200);
    const packId = created.json().pack.id as string;

    const submitted = await app.inject({
      method: "POST",
      url: `/api/packs/${packId}/submit`,
      headers: { cookie },
    });
    assert.equal(submitted.json().pack.status, "pending_approval");

    const approved = await app.inject({
      method: "POST",
      url: `/api/packs/${packId}/approve`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(approved.json().pack.status, "approved");

    const stranger = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "other@example.com", password: "nirvan-test-only" },
    });
    assert.equal(stranger.statusCode, 401);

    const executed = await app.inject({
      method: "POST",
      url: `/api/packs/${packId}/execute`,
      headers: { cookie },
    });
    assert.equal(executed.statusCode, 200);
    assert.equal(executed.json().results[0].status, "transferred");
    assert.equal(gateway.calls.length, 1);
    await app.close();
  });
});

async function vendor(
  name: string,
  extra: {
    vatRegistered?: boolean;
    stripeAccountId?: string;
    externalKey?: string;
    email?: string;
    payoutMethod?: string;
  } = {},
) {
  return db.vendor.create({
    data: {
      name,
      email: extra.email ?? null,
      vatRegistered: extra.vatRegistered ?? false,
      stripeAccountId: extra.stripeAccountId ?? null,
      payoutMethod: extra.payoutMethod ?? "stripe_connect",
      webkulSellerId: extra.externalKey ?? name.toLowerCase().replace(/\s+/g, "-"),
      externalKey: extra.externalKey ?? name.toLowerCase().replace(/\s+/g, "-"),
      active: true,
    },
  });
}

async function ingest(orderPayload: ShopifyOrder) {
  return ingestShopifyOrder(db, config, orderPayload, "test", NOW);
}

async function payMonth(yearMonth: string, gateway: SimulatedGateway) {
  const pack = await generateMonthPack(db, config, yearMonth, ACTOR, NOW);
  await submitPack(db, config, createMailer(config), pack.id, ACTOR);
  await approvePack(db, config, createMailer(config), pack.id, ACTOR, undefined, NOW);
  return executePack(db, config, createMailer(config), gateway, pack.id, ACTOR);
}

function order(input: {
  id: number;
  paidAt: string;
  fulfilledAt: string;
  shipping?: number;
  taxesIncluded?: boolean;
  lines: Array<{
    id: number;
    title: string;
    price: number;
    vendor: string;
    discount?: number;
    vat?: number;
    tags?: string[];
  }>;
  refunds?: Array<{ id: number; lineId: number; amount: number }>;
  adjustments?: Array<{ type: string; amount: number; lineId: number }>;
  cancelled?: boolean;
  financialStatus?: string;
  lineExtras?: Record<number, { allowance?: number; allocation?: string; quantity?: number }>;
}): ShopifyOrder {
  return {
    id: input.id,
    name: `#${input.id}`,
    currency: "AED",
    financial_status: input.financialStatus ?? "paid",
    cancelled_at: input.cancelled ? input.paidAt : null,
    fulfillment_status: "fulfilled",
    gateway: "shopify_payments",
    processed_at: input.paidAt,
    taxes_included: input.taxesIncluded ?? false,
    shipping_lines: input.shipping ? [{ price: String(input.shipping) }] : [],
    fulfillments: [
      {
        created_at: input.fulfilledAt,
        line_items: input.lines.map((line) => ({ id: line.id })),
      },
    ],
    refunds: (input.refunds ?? []).map((refund) => ({
      id: refund.id,
      refund_line_items: [{ line_item_id: refund.lineId, subtotal: refund.amount }],
    })),
    nirvan_adjustments: (input.adjustments ?? []).map((adjustment) => ({
      type: adjustment.type,
      amount: adjustment.amount,
      line_item_id: adjustment.lineId,
      status: "open",
    })),
    line_items: input.lines.map((line) => ({
      id: line.id,
      title: line.title,
      quantity: input.lineExtras?.[line.id]?.quantity ?? 1,
      price: line.price,
      properties: input.lineExtras?.[line.id]?.allowance
        ? [
            { name: "delivery_allowance", value: String(input.lineExtras[line.id]!.allowance) },
            { name: "delivery_allocation", value: input.lineExtras[line.id]!.allocation ?? "unassigned" },
          ]
        : [],
      total_discount: line.discount ?? 0,
      vendor: line.vendor,
      product_id: line.id,
      product_tags: line.tags ?? [],
      tax_lines: line.vat ? [{ price: line.vat, title: "VAT" }] : [],
    })),
  };
}
