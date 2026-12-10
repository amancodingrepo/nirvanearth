import { money } from "./money-db.ts";
import { payoutLabel } from "./payout.ts";

type Decimalish = { toString(): string } | number | null;

export function presentLine(line: {
  id: string;
  shopifyOrderId: string;
  shopifyLineId: string;
  vendorId: string | null;
  isPlatformOwn: boolean;
  title: string;
  quantity: number;
  gross: Decimalish;
  discount: Decimalish;
  productNet: Decimalish;
  vendorVat: Decimalish;
  shippingAmount: Decimalish;
  shippingAllocation: string;
  deliveryAllowance?: Decimalish;
  deliveryAllocation?: string;
  deliveryAllocated?: Decimalish;
  deliverySource?: string;
  needsReview?: boolean;
  commissionBase: Decimalish;
  commissionAmount: Decimalish;
  vendorNet: Decimalish;
  paidAt: Date | null;
  fulfilledAt: Date | null;
  returnWindowEndsAt: Date | null;
  status: string;
  blockReason: string | null;
  adjustments?: Array<{ type: string; status: string; amount: Decimalish }>;
  vendor?: { id: string; name: string; vatRegistered: boolean; stripeAccountId: string | null } | null;
  order?: {
    orderNumber: string;
    shippingTotal: Decimalish;
    shippingAllocation: string;
    gateway: string | null;
    ownProductSubtotal?: Decimalish;
    expectedOwnDelivery?: Decimalish;
  };
}) {
  return {
    id: line.id,
    shopifyOrderId: line.shopifyOrderId,
    shopifyLineId: line.shopifyLineId,
    orderNumber: line.order?.orderNumber ?? null,
    vendorId: line.vendorId,
    vendorName: line.vendor?.name ?? null,
    vatRegistered: line.vendor?.vatRegistered ?? false,
    isPlatformOwn: line.isPlatformOwn,
    title: line.title,
    quantity: line.quantity,
    gross: money(line.gross),
    discount: money(line.discount),
    productNet: money(line.productNet),
    vendorVat: money(line.vendorVat),
    shippingAmount: money(line.shippingAmount),
    deliveryAllowance: money(line.deliveryAllowance ?? 0),
    deliveryAllocation: line.deliveryAllocation ?? "unassigned",
    deliveryAllocated: money(line.deliveryAllocated ?? 0),
    deliverySource: line.deliverySource ?? "none",
    needsReview: Boolean(line.needsReview),
    orderShippingTotal: line.order ? money(line.order.shippingTotal) : 0,
    ownProductSubtotal: line.order ? money(line.order.ownProductSubtotal ?? 0) : 0,
    expectedOwnDelivery: line.order ? money(line.order.expectedOwnDelivery ?? 0) : 0,
    shippingAllocation: line.order?.shippingAllocation ?? line.shippingAllocation,
    commissionBase: money(line.commissionBase),
    commissionAmount: money(line.commissionAmount),
    vendorNet: money(line.vendorNet),
    paidAt: line.paidAt,
    fulfilledAt: line.fulfilledAt,
    returnWindowEndsAt: line.returnWindowEndsAt,
    status: line.status,
    blockReason: line.blockReason,
    refundedAmount: sumAdjustments(line.adjustments, (item) => item.type === "refund" || (item.type === "chargeback" && item.status === "resolved")),
    recoveryAmount: sumAdjustments(line.adjustments, (item) => item.type === "post_settlement_refund" || item.type === "chargeback_clawback"),
    gateway: line.order?.gateway ?? null,
  };
}

function sumAdjustments(
  adjustments: Array<{ type: string; status: string; amount: Decimalish }> | undefined,
  include: (item: { type: string; status: string }) => boolean,
): number {
  return (adjustments ?? []).filter(include).reduce((sum, item) => sum + money(item.amount), 0);
}

export function presentPack(pack: {
  id: string;
  yearMonth: string;
  status: string;
  createdAt: Date;
  ruleVersion?: { versionLabel: string } | null;
  lines: Array<{
    id: string;
    vendorId: string;
    kind: string;
    commissionBaseSum: Decimalish;
    commissionSum: Decimalish;
    vendorNetSum: Decimalish;
    shippingSum: Decimalish;
    deliveryAllocated?: Decimalish;
    deliverySource?: string;
    needsReview?: boolean;
    orderLineCount: number;
    adjustmentSum?: Decimalish;
    feeNotes: string | null;
    status: string;
    payoutMethod?: string;
    stripeTransferId: string | null;
    manualReference?: string | null;
    vendor: { name: string; email: string | null; vatRegistered: boolean; stripeAccountId: string | null; payoutMethod?: string };
    invoice?: { id: string; number: string } | null;
    payouts?: Array<{ status: string }>;
    orderLines?: Array<{ vendorNet: Decimalish; vendorVat?: Decimalish }>;
  }>;
}) {
  const payable = pack.lines.filter((line) => line.kind === "payable");
  const held = pack.lines.filter((line) => line.kind === "held");
  const methodOf = (line: { payoutMethod?: string }) => (line.payoutMethod === "manual_bank" ? "manual_bank" : "stripe_connect");
  const connectPayable = payable.filter((line) => methodOf(line) === "stripe_connect");
  const manualPayable = payable.filter((line) => methodOf(line) === "manual_bank");
  const ruleNet = (line: { status?: string; stripeTransferId?: string | null; vendorNetSum: Decimalish; adjustmentSum?: Decimalish; orderLines?: Array<{ vendorNet: Decimalish }> }) => {
    if (line.status === "transferred" || line.status === "manual_paid" || Boolean(line.stripeTransferId)) {
      return money(line.vendorNetSum);
    }
    const sales = line.orderLines && line.orderLines.length > 0
      ? line.orderLines.reduce((sum, item) => sum + money(item.vendorNet), 0)
      : money(line.vendorNetSum);
    const deduction = money(line.adjustmentSum ?? 0);
    return Math.round(Math.max(0, sales - deduction) * 100) / 100;
  };
  const lineVat = (line: {
    vendorNetSum: Decimalish;
    commissionBaseSum: Decimalish;
    commissionSum: Decimalish;
    shippingSum: Decimalish;
    vendor: { vatRegistered: boolean };
    orderLines?: Array<{ vendorVat?: Decimalish }>;
  }) => {
    if (!line.vendor.vatRegistered) return 0;
    if (line.orderLines && line.orderLines.length > 0) {
      const sum = line.orderLines.reduce((s, o) => s + (o.vendorVat != null ? money(o.vendorVat) : 0), 0);
      if (sum > 0) return Math.round(sum * 100) / 100;
    }
    const implied = money(line.vendorNetSum) - (money(line.commissionBaseSum) - money(line.commissionSum) + money(line.shippingSum));
    return implied > 0 ? Math.round(implied * 100) / 100 : 0;
  };
  return {
    id: pack.id,
    yearMonth: pack.yearMonth,
    status: pack.status,
    createdAt: pack.createdAt,
    ruleVersionLabel: pack.ruleVersion?.versionLabel ?? null,
    payableTotal: payable.reduce((sum, line) => sum + money(line.vendorNetSum), 0),
    connectPayableTotal: connectPayable.reduce((sum, line) => sum + money(line.vendorNetSum), 0),
    manualPayableTotal: manualPayable.reduce((sum, line) => sum + money(line.vendorNetSum), 0),
    rulePayableTotal: payable.reduce((sum, line) => sum + ruleNet(line), 0),
    commissionTotal: payable.reduce((sum, line) => sum + money(line.commissionSum), 0),
    vatTotal: payable.reduce((sum, line) => sum + lineVat(line), 0),
    heldTotal: held.reduce((sum, line) => sum + money(line.vendorNetSum), 0),
    lines: pack.lines.map((line) => ({
      id: line.id,
      vendorId: line.vendorId,
      vendorName: line.vendor.name,
      vendorEmail: line.vendor.email,
      vatRegistered: line.vendor.vatRegistered,
      stripeAccountId: line.vendor.stripeAccountId,
      payoutMethod: methodOf(line),
      kind: line.kind,
      commissionBaseSum: money(line.commissionBaseSum),
      commissionSum: money(line.commissionSum),
      shippingSum: money(line.shippingSum),
      deliveryAllocated: money(line.deliveryAllocated ?? 0),
      deliverySource: line.deliverySource ?? "none",
      needsReview: Boolean(line.needsReview),
      vendorVatSum: lineVat(line),
      vendorNetSum: money(line.vendorNetSum),
      ruleNetSum: ruleNet(line),
      orderLineCount: line.orderLineCount,
      adjustmentSum: money(line.adjustmentSum ?? 0),
      feeNotes: line.feeNotes,
      status: line.status,
      stripeTransferId: line.stripeTransferId,
      manualReference: line.manualReference ?? null,
      invoiceId: line.invoice?.id ?? null,
      invoiceNumber: line.invoice?.number ?? null,
      bankPayoutStatus: line.stripeTransferId ? payoutLabel(line.payouts?.[0]?.status ?? null) : null,
    })),
  };
}
