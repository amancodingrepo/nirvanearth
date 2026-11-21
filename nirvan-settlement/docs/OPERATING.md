# Operating the monthly cycle

Test mode until `admin@nirvanearth.com` writes a go-live approval. Live Stripe transfers remain strictly blocked (`ALLOW_LIVE` off, test keys only).

## Overview: Shopify-Sourced Delivery & Free Webkul Path

Delivery amounts come directly from Shopify orders at ingest:
- Rates already ran at Shopify checkout (dependent on product and customer location).
- No recalculation against Webkul rate tables.
- **No paid Webkul Multivendor API** is needed or invoked.
- Seller / brand identity is determined via Shopify line item properties (e.g., `webkul_seller_id`, `brand_id`), SKU prefix (`sellerKey::sku`), or vendor name.
- New seller IDs on Shopify orders automatically create an active vendor in the database (`vatRegistered = false`, `payoutMethod = "stripe_connect"`).
- Non-own products with missing seller IDs that cannot be matched to an existing vendor mark `needsReview = true` and `blockReason = "needs_review"`. They cannot enter an auto-payable settlement pack without manual admin review.

---

## The Monthly Cycle

1. **Order Intake**:
   - Shopify sends `orders/paid`, `orders/updated`, and `refunds/create` webhooks to `POST /api/shopify/webhooks`.
   - Ingest extracts line allowances (from line properties) and brand shipping amounts (from `shipping_lines`).
   - If an order contains multiple brands and an unattributed shipping total, the lines are flagged with `needsReview = true` so the platform does not guess shipping allocation.
   - Background sync runs every 20 minutes (`SYNC_INTERVAL_MS`).
   - Manual sync: click **Refresh from Shopify** in Orders UI, `POST /api/sync`, or run `npm run sync:orders`.
   - To refresh stored lines with updated rules or vendor profiles: run `npm run enrich`.

2. **Vendor Management**:
   - Partner Vendors screen (`#/vendors`) displays vendor details, Seller ID (`webkulSellerId`), VAT status, Delivery Allowance, Custom Commission Rate, and Payout Channel.
   - Optional `deliveryModeOverride`:
     - `Default`: Follows global settlement rules (`DELIVERY_SOURCE_PRIORITY`).
     - `line_allowance`: Only per-line allowances are credited to the vendor.
     - `brand_shipping`: Only brand shipping lines are credited.
     - `none`: No delivery allocation is paid to the vendor.
   - Configure VAT registration and custom VAT rate (e.g. 5%) if the vendor is VAT registered.
   - Assign Stripe Connect account ID (`acct_...`) or configure Direct Bank Transfer details (Bank label + last 4 digits).

3. **Needs Review Handling**:
   - Order lines with `needsReview = true` display a `Needs Review` warning badge in the Orders list and are held from payment.
   - Common causes:
     1. Multi-brand order with a single unattributed checkout shipping fee.
     2. Non-own product without a known seller ID or vendor match.
   - Admin can assign the seller ID or resolve shipping attribution on the vendor or order snapshot, then re-check with **Check which orders are ready** (`POST /api/requalify`).

4. **Generating the Settlement Pack**:
   - On or after the 10th of each month, generate the pack for the prior month (Dubai time):
     - In UI: Settlements → Generate pack, or CLI: `npm run pack -- 2026-10`.
   - The pack aggregates payable lines and held lines.
   - Settlement lines expose `deliveryAllocated`, `deliverySource` (`allowance`, `shipping_line`, `none`), and `needsReview`.

5. **Approval**:
   - Review draft settlement. Approver (`admin@nirvanearth.com`) clicks **Approve** (`POST /api/packs/<id>/approve`).

6. **Execution (Stripe & Bank)**:
   - Click **Pay Stripe vendors** (`POST /api/packs/<id>/execute`).
   - Connect vendors receive transfers via Stripe Connect (test mode only).
   - Bank transfer vendors move to `awaiting_manual_payment`. Admin executes the bank transfer out-of-band and clicks **I have paid the bank** (`POST /api/lines/<id>/mark-paid`).
   - Payment advice PDF is automatically generated and emailed to `admin@nirvanearth.com` and the vendor email.

---

## Commercial Calculations & Locked Rules

Agreement NE-SA-2026-09-V3 & client lock dated 11 Nov 2026:

| Component | Rule |
|-----------|------|
| **Commission Base** | `productValueAfterDiscounts - vendorVat - allocatedDelivery` |
| **Store Commission** | `20% * commissionBase` (or vendor custom rate) |
| **Vendor Net** | `commissionBase - commission + vendorVat + allocatedDelivery` |
| **Delivery Payee** | Allocated delivery is passed 100% to vendor net (excluded from commission base). |
| **VAT Registered** | Vendor VAT is separated before commission and added into vendor net. |
| **Non-VAT Registered** | No vendor VAT line. Shopify taxes are ignored. |
| **Platform Own Products / Hampers** | Net 0 to vendors. All revenue stays with Nirvan Earth. Flat shipping rule (AED 19 under AED 199) is platform reporting only. |
| **Refunds & Chargebacks** | Open refund items hold line qualification (`open_adjustment`) until resolved. |
