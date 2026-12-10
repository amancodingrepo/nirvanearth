import { roundMoney, sellingAfterDiscount } from "./money.ts";

/** One Shopify `refund_line_item`, or a lost dispute treated as money already returned. */
export interface RefundSlice {
  /** Units returned. Omitted when Shopify only sent an amount. */
  quantity?: number;
  /** Refunded line subtotal. Shopify's figure is price × quantity − discount. */
  subtotal: number;
  /** Tax included in that refund, when Shopify sends `total_tax`. */
  totalTax?: number;
}

export interface RemainingLineInput {
  gross: number;
  discount: number;
  quantity: number;
  /** Vendor VAT on the original line, before this refund. */
  vendorVat: number;
  /** Embedded delivery allowance on the original line. */
  deliveryAllowance: number;
  refunds: RefundSlice[];
}

export interface RemainingLine {
  fullyRefunded: boolean;
  gross: number;
  discount: number;
  quantity: number;
  vendorVat: number;
  deliveryAllowance: number;
  refundedSubtotal: number;
  refundedTax: number;
  refundedQuantity: number;
}

/**
 * What is left to settle after Shopify refunds on this line.
 * A full quantity or a full amount clears the line.
 * A partial refund keeps a proportional allowance and the VAT that was not refunded.
 * The returned gross is the remaining selling value, with discount already removed.
 */
export function remainingLine(input: RemainingLineInput): RemainingLine {
  const selling = sellingAfterDiscount(input.gross, input.discount);
  const quantity = Math.max(0, Math.round(input.quantity));
  let refundedSubtotal = 0;
  let refundedTax = 0;
  let refundedQuantity = 0;
  for (const refund of input.refunds) {
    refundedSubtotal += Number(refund.subtotal) || 0;
    refundedTax += Number(refund.totalTax) || 0;
    refundedQuantity += Math.max(0, Math.round(Number(refund.quantity) || 0));
  }
  refundedSubtotal = roundMoney(Math.max(0, refundedSubtotal));
  refundedTax = roundMoney(Math.max(0, refundedTax));
  if (quantity > 0) refundedQuantity = Math.min(quantity, refundedQuantity);

  const cleared: RemainingLine = {
    fullyRefunded: true,
    gross: 0,
    discount: 0,
    quantity: 0,
    vendorVat: 0,
    deliveryAllowance: 0,
    refundedSubtotal,
    refundedTax,
    refundedQuantity,
  };
  const fullByQuantity = quantity > 0 && refundedQuantity >= quantity;
  const fullByAmount = selling > 0 && refundedSubtotal >= selling - 0.001;
  if (fullByQuantity || fullByAmount) return cleared;

  const remainingSelling = roundMoney(Math.max(0, selling - refundedSubtotal));
  if (remainingSelling <= 0) return cleared;

  const sellingRatio = selling > 0 ? remainingSelling / selling : 1;
  const remainingQuantity = quantity > 0 && refundedQuantity > 0 ? quantity - refundedQuantity : quantity;
  const allowanceRatio = quantity > 0 && refundedQuantity > 0 ? remainingQuantity / quantity : sellingRatio;
  const remainingVat = roundMoney(
    Math.max(0, refundedTax > 0 ? input.vendorVat - refundedTax : input.vendorVat * (quantity > 0 && refundedQuantity > 0 ? allowanceRatio : sellingRatio)),
  );
  const vatInside = Math.min(remainingVat, remainingSelling);
  const roomForAllowance = roundMoney(Math.max(0, remainingSelling - vatInside));
  const remainingAllowance = roundMoney(
    Math.min(Math.max(0, input.deliveryAllowance * allowanceRatio), roomForAllowance),
  );

  return {
    fullyRefunded: false,
    gross: remainingSelling,
    discount: 0,
    quantity: remainingQuantity > 0 ? remainingQuantity : quantity,
    vendorVat: vatInside,
    deliveryAllowance: remainingAllowance,
    refundedSubtotal,
    refundedTax,
    refundedQuantity,
  };
}
