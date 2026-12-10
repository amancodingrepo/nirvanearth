import type { OrderLine, PrismaClient } from "@prisma/client";
import { dubaiYearMonth, formatAed, isYearMonth } from "@nirvan/rules";
import { recordAudit } from "./audit.ts";
import { assertApprover, type AppConfig, HttpError } from "./config.ts";
import { qualifyAll } from "./ingest.ts";
import { ensureActiveRule } from "./rules-store.ts";
import { notify, type Mailer } from "./mailer.ts";
import { dec, money } from "./money-db.ts";

const FEE_NOTES =
  "Nirvan Earth bears customer checkout gateway fees inside its commission. Connect transfer fees and bank payout fees are also borne by Nirvan Earth and recorded separately. None of these fees are deducted from vendor net.";

export async function generateMonthPack(
  db: PrismaClient,
  config: AppConfig,
  yearMonth: string,
  actorEmail: string,
  now = new Date(),
) {
  if (!isYearMonth(yearMonth)) {
    throw new HttpError(400, "yearMonth must be YYYY-MM.");
  }

  const existing = await db.monthPack.findUnique({ where: { yearMonth } });
  if (existing && existing.status !== "draft") {
    throw new HttpError(409, `Pack ${yearMonth} is ${existing.status} and cannot be regenerated.`);
  }
  if (existing) {
    await detachPack(db, existing.id);
  }

  const rule = await ensureActiveRule(db, config);
  await qualifyAll(db, config, now);

  const lines = await db.orderLine.findMany({
    where: { isPlatformOwn: false, vendorId: { not: null } },
  });

  const inMonth: OrderLine[] = [];
  const rolled: OrderLine[] = [];
  for (const line of lines) {
    if (!line.paidAt || !line.vendorId) continue;
    const paidMonth = dubaiYearMonth(line.paidAt);
    if (paidMonth === yearMonth) inMonth.push(line);
    else if (paidMonth < yearMonth && line.status === "qualified" && !line.settlementLineId) rolled.push(line);
  }

  const pack =
    existing ??
    (await db.monthPack.create({
      data: { yearMonth, status: "draft", ruleVersionId: rule.id },
    }));
  if (existing) {
    await db.monthPack.update({ where: { id: pack.id }, data: { ruleVersionId: rule.id } });
  }

  const payable = [...inMonth.filter((line) => line.status === "qualified"), ...rolled];
  const held = inMonth.filter((line) => line.status !== "qualified");
  const vendorIds = [...new Set([...payable, ...held].map((line) => line.vendorId).filter((id): id is string => Boolean(id)))];
  const vendors = vendorIds.length
    ? await db.vendor.findMany({ where: { id: { in: vendorIds } } })
    : [];
  const payoutByVendor = new Map(vendors.map((vendor) => [vendor.id, vendor.payoutMethod]));
  await writeGroups(db, pack.id, "payable", payable, payoutByVendor);
  await writeGroups(db, pack.id, "held", held, payoutByVendor);
  await applyOpenClawbacks(db, pack.id);

  await recordAudit(db, "pack.generated", actorEmail, {
    packId: pack.id,
    yearMonth,
    payableLines: payable.length,
    heldLines: held.length,
  });

  return getPack(db, pack.id);
}

async function detachPack(db: PrismaClient, packId: string): Promise<void> {
  const settlementLines = await db.settlementLine.findMany({ where: { monthPackId: packId } });
  const ids = settlementLines.map((line) => line.id);
  if (ids.length > 0) {
    await db.orderLine.updateMany({
      where: { settlementLineId: { in: ids } },
      data: { settlementLineId: null, status: "open", blockReason: null },
    });
    await db.adjustment.updateMany({
      where: { appliedSettlementLineId: { in: ids } },
      data: { status: "open", appliedSettlementLineId: null, resolvedAt: null },
    });
    await db.adjustment.deleteMany({ where: { externalId: { startsWith: `carry:${packId}:` } } });
    await db.transferAttempt.deleteMany({ where: { settlementLineId: { in: ids } } });
    await db.settlementLine.deleteMany({ where: { monthPackId: packId } });
  }
}

/** Deduct refunds and lost disputes that arrived after a vendor was already paid. */
async function applyOpenClawbacks(db: PrismaClient, packId: string): Promise<void> {
  const settlements = await db.settlementLine.findMany({
    where: { monthPackId: packId, kind: "payable" },
  });
  if (settlements.length === 0) return;
  const clawbacks = await db.adjustment.findMany({
    where: {
      status: "open",
      vendorId: { in: settlements.map((line) => line.vendorId) },
      type: { in: ["post_settlement_refund", "chargeback_clawback", "balance_carry"] },
    },
  });
  const byVendor = new Map<string, typeof clawbacks>();
  for (const item of clawbacks) {
    if (!item.vendorId) continue;
    const list = byVendor.get(item.vendorId) ?? [];
    list.push(item);
    byVendor.set(item.vendorId, list);
  }

  for (const settlement of settlements) {
    const items = byVendor.get(settlement.vendorId) ?? [];
    if (items.length === 0) continue;
    const sales = money(settlement.vendorNetSum);
    const debt = roundPack(items.reduce((sum, item) => sum + money(item.amount), 0));
    const net = roundPack(sales - debt);
    const appliedAt = new Date();
    if (net > 0) {
      await db.settlementLine.update({
        where: { id: settlement.id },
        data: { vendorNetSum: dec(net), adjustmentSum: dec(debt) },
      });
      await db.adjustment.updateMany({
        where: { id: { in: items.map((item) => item.id) } },
        data: { status: "resolved", appliedSettlementLineId: settlement.id, resolvedAt: appliedAt },
      });
      continue;
    }
    await db.settlementLine.update({
      where: { id: settlement.id },
      data: { vendorNetSum: dec(0), adjustmentSum: dec(sales), status: "carried" },
    });
    await db.adjustment.updateMany({
      where: { id: { in: items.map((item) => item.id) } },
      data: { status: "resolved", appliedSettlementLineId: settlement.id, resolvedAt: appliedAt },
    });
    const remainder = roundPack(debt - sales);
    if (remainder > 0.001) {
      const externalId = `carry:${packId}:${settlement.vendorId}`;
      await db.adjustment.upsert({
        where: { externalId },
        create: {
          externalId,
          vendorId: settlement.vendorId,
          type: "balance_carry",
          amount: dec(remainder),
          status: "open",
          source: "ledger",
        },
        update: {
          amount: dec(remainder),
          status: "open",
          appliedSettlementLineId: null,
          resolvedAt: null,
        },
      });
    }
  }
}

function roundPack(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

async function writeGroups(
  db: PrismaClient,
  packId: string,
  kind: "payable" | "held",
  lines: OrderLine[],
  payoutByVendor: Map<string, string>,
): Promise<void> {
  const groups = new Map<string, OrderLine[]>();
  for (const line of lines) {
    if (!line.vendorId) continue;
    const bucket = groups.get(line.vendorId) ?? [];
    bucket.push(line);
    groups.set(line.vendorId, bucket);
  }

  for (const [vendorId, group] of groups) {
    const sources = new Set(group.filter((l) => money(l.deliveryAllocated) > 0).map((l) => l.deliverySource));
    const deliverySource = sources.size === 1 ? [...sources][0] : sources.size > 1 ? "allowance" : "none";
    const settlement = await db.settlementLine.create({
      data: {
        monthPackId: packId,
        vendorId,
        kind,
        commissionBaseSum: dec(sum(group, "commissionBase")),
        commissionSum: dec(sum(group, "commissionAmount")),
        vendorNetSum: dec(sum(group, "vendorNet")),
        shippingSum: dec(sum(group, "shippingAmount")),
        deliveryAllocated: dec(sum(group, "deliveryAllocated")),
        deliverySource,
        needsReview: group.some((l) => l.needsReview),
        orderLineCount: group.length,
        feeNotes: FEE_NOTES,
        status: kind === "payable" ? "qualified" : "blocked",
        payoutMethod: payoutByVendor.get(vendorId) === "manual_bank" ? "manual_bank" : "stripe_connect",
      },
    });
    if (kind === "payable") {
      await db.orderLine.updateMany({
        where: { id: { in: group.map((line) => line.id) } },
        data: { settlementLineId: settlement.id, status: "packed", blockReason: null },
      });
    }
  }
}

function sum(
  lines: OrderLine[],
  key: "commissionBase" | "commissionAmount" | "vendorNet" | "shippingAmount" | "deliveryAllocated",
): number {
  return lines.reduce((total, line) => total + money(line[key]), 0);
}

export async function getPack(db: PrismaClient, packId: string) {
  const pack = await db.monthPack.findUnique({
    where: { id: packId },
    include: {
      ruleVersion: true,
      lines: {
        include: { vendor: true, orderLines: true, invoice: true, payouts: { orderBy: { createdAt: "desc" } } },
        orderBy: { vendor: { name: "asc" } },
      },
    },
  });
  if (!pack) throw new HttpError(404, "Pack not found.");
  return pack;
}

export async function submitPack(
  db: PrismaClient,
  config: AppConfig,
  mailer: Mailer,
  packId: string,
  actorEmail: string,
) {
  const pack = await getPack(db, packId);
  if (pack.status !== "draft") throw new HttpError(409, `Pack is ${pack.status}.`);
  await db.monthPack.update({ where: { id: pack.id }, data: { status: "pending_approval" } });
  const payable = pack.lines.filter((line) => line.kind === "payable");
  const total = payable.reduce((sumNet, line) => sumNet + money(line.vendorNetSum), 0);
  await notify(db, config, mailer, {
    action: "pack.submitted",
    actorEmail,
    subject: `Settlement pack ${pack.yearMonth} submitted`,
    text: [
      `Pack ${pack.id} for ${pack.yearMonth} is waiting for approval.`,
      `Vendors: ${payable.length}`,
      `Vendor net: ${formatAed(total)}`,
      `Open ${config.appUrl}/#/packs/${pack.id}`,
    ].join("\n"),
  });
  return getPack(db, pack.id);
}

export async function approvePack(
  db: PrismaClient,
  config: AppConfig,
  mailer: Mailer,
  packId: string,
  actorEmail: string,
  settlementLineId?: string,
  now = new Date(),
) {
  assertApprover(config, actorEmail);
  const pack = await getPack(db, packId);
  if (!["pending_approval", "approved"].includes(pack.status)) {
    throw new HttpError(409, `Pack is ${pack.status} and cannot be approved.`);
  }

  const targets = pack.lines.filter((line) => {
    if (line.kind !== "payable") return false;
    if (settlementLineId && line.id !== settlementLineId) return false;
    return line.status === "qualified" || line.status === "approved";
  });
  if (settlementLineId && targets.length === 0) {
    throw new HttpError(404, "Payable settlement line not found on this pack.");
  }

  for (const line of targets) {
    await assertLinesStillQualified(db, line.orderLines.map((orderLine) => orderLine.id), now);
    await db.settlementLine.update({ where: { id: line.id }, data: { status: "approved" } });
    await db.approval.create({
      data: {
        entityType: "settlement_line",
        entityId: line.id,
        actorEmail,
        decision: "approved",
      },
    });
  }

  const refreshed = await getPack(db, pack.id);
  const payable = refreshed.lines.filter((line) => line.kind === "payable");
  const allApproved = payable.every((line) => ["approved", "transferred", "failed", "carried"].includes(line.status));
  if (allApproved && refreshed.status !== "approved") {
    await db.monthPack.update({ where: { id: pack.id }, data: { status: "approved" } });
    await db.approval.create({
      data: { entityType: "month_pack", entityId: pack.id, actorEmail, decision: "approved" },
    });
  }

  const total = targets.reduce((sumNet, line) => sumNet + money(line.vendorNetSum), 0);
  await notify(db, config, mailer, {
    action: "pack.approved",
    actorEmail,
    subject: `Settlement ${pack.yearMonth} approved`,
    text: [
      `${actorEmail} approved ${targets.length} line(s) on pack ${pack.yearMonth} at ${now.toISOString()}.`,
      `Amount approved in this action: ${formatAed(total)}`,
    ].join("\n"),
  });

  return getPack(db, pack.id);
}

async function assertLinesStillQualified(db: PrismaClient, orderLineIds: string[], now: Date): Promise<void> {
  if (orderLineIds.length === 0) return;
  const lines = await db.orderLine.findMany({
    where: { id: { in: orderLineIds } },
    include: { adjustments: true },
  });
  for (const line of lines) {
    const open = line.adjustments.some((item) => item.status === "open");
    const windowOpen = line.returnWindowEndsAt != null && now.getTime() <= line.returnWindowEndsAt.getTime();
    if (line.isPlatformOwn || !line.vendorId || !line.fulfilledAt || open || windowOpen || line.needsReview) {
      throw new HttpError(409, `Order line ${line.shopifyLineId} is no longer qualified.`);
    }
  }
}

export { assertLinesStillQualified };
