# Field mapping (Shopify-sourced delivery & free Webkul path)

Rules version `2026-11-21`. Shopify Admin order payload and Webkul values written onto the line.
There is **no paid Webkul API required** or used. Delivery amounts come directly from the Shopify order (line item properties and/or order shipping lines).

## Shopify to Settlement Mapping

| Shopify / Webkul field | Settlement meaning | Rule use & Calculation |
|------------------------|--------------------|------------------------|
| `line_items.price` × `line_items.quantity` | Listed product value before discount (AED) | `gross`. May include VAT and an included delivery allowance. |
| `line_items.discount_allocations[].amount`, else `line_items.total_discount` | Discount on that line | Subtracted first. Commission uses the discounted value. |
| `line_items.quantity` | Units sold | Multiplies `price` into `gross`. Used for `by_qty` shipping line split. |
| Line properties: `webkul_seller_id`, `seller_id`, `seller`, `seller id`, `vendor_id`, `vendor id`, `webkul_seller`, `_seller`, `_seller_id`, `brand_id`, `brand id`, `brand`, `wk_seller_id`, `wk_seller` | Webkul / brand seller ID | Maps to `vendors.webkul_seller_id` or `external_key`. Extra names configurable via `WEBKUL_PROPERTY_NAMES`. If seller ID is unknown, a vendor is auto-created (`active: true`, `vatRegistered: false`, `payoutMethod: stripe_connect`). If missing on a third-party product and not matched by vendor name in DB, marks `needsReview = true`. |
| Line properties: `seller_name`, `seller name`, `brand_name`, `brand name`, `vendor_name`, `vendor name`, `webkul_seller_name` | Seller / brand display name | Used as vendor name if auto-created, or for brand shipping line matching. |
| SKU prefix `sellerKey::sku` | Fallback seller ID | Used when no seller property is present. |
| `line_items.vendor` | Seller display name | Fallback match on `vendors.name`. Also an own-product signal when matching `PLATFORM_OWN_VENDOR_NAMES` (e.g. `Nirvan Earth`). |
| Line properties: `delivery_allowance`, `included_delivery`, `included_delivery_allowance`, `nirvan_delivery_allowance`, `shipping_allowance` | Agreed per-line delivery allowance included in product price | Configurable via `DELIVERY_PROPERTY_NAMES`. Subtracted from the commission base: `commissionBase = productValueAfterDiscounts - vendorVat - allocatedDelivery`. Passed 100% to vendor: `vendorNet = commissionBase - commission + vendorVat + allocatedDelivery`. |
| `order.shipping_lines[].price`, `title`, `code` | Shopify order shipping line | Matched to a vendor if `title` or `code` contains the vendor's `webkulSellerId`, `externalKey`, or name. When allocated to a vendor, delivery is excluded from commission base and passed 100% to vendor net. |
| `line_items.tax_lines[].price` and `title` | Tax charged on the line | Summed into `tax_amount`. Treated as vendor VAT only when matched vendor has `vat_registered = true`. |
| `order.taxes_included` | Whether VAT sits inside `price` | `true`: subtract vendor VAT before the 20% commission. `false`: show VAT and do not subtract it from base. Then add vendor VAT onto vendor net. |
| `vendors.vat_registered` | VAT-registered supplier | `false`: no vendor VAT line. Auto-created vendors default to `false`. |
| `vendors.delivery_mode_override` | Per-vendor delivery mode | Optional override: `line_allowance`, `brand_shipping`, or `none`. |
| `line_items.product_tags`, product id, vendor name | Own catalogue / gift hamper | Tags `nirvan-own`, `gift-hamper`, vendor `Nirvan Earth`. Excluded from third-party vendor settlement (vendor net = 0). |
| `order.financial_status` | Financial status | Must be `paid`, `partially_paid`, or `partially_refunded` to qualify. `refunded` blocks qualification. |
| `order.refunds[].refund_line_items` | Customer refund | Blocks qualification as `open_adjustment` until resolved. |

---

## Delivery Allocation Strategy

The settlement engine resolves delivery amounts for each line using `allocateOrderDelivery`:

1. **Priority Rule (`deliverySourcePriority`)**:
   - `line_allowance_first` (default): If line has a per-line delivery allowance property, allocate that as `allowance`. If not, allocate from matching brand `shipping_lines`.
   - `brand_shipping_first`: Allocate from matching brand `shipping_lines` first. If no matching shipping line, fall back to line allowance property.
   - `none`: Do not allocate delivery to vendors (stays with platform).

2. **Brand Shipping Split (`brandShippingSplit`)**:
   - When a brand has multiple product lines in an order and a single brand shipping line amount:
     - `by_line_value` (default): Pro-rate shipping amount across brand lines by discounted gross value.
     - `full_to_brand`: Allocate the entire brand shipping amount to the first eligible line of that brand (other lines receive 0).
     - `by_qty`: Pro-rate shipping amount across brand lines by item quantity.

3. **Multi-Brand Cart Ambiguity Gate (`needsReview`)**:
   - If an order contains products from multiple third-party brands and has an unattributable order-level shipping charge (and third-party lines lack per-line allowances), the engine **does not guess**.
   - It sets `needsReview = true`, `status = "blocked"`, and `blockReason = "needs_review"`.
   - These lines are excluded from auto-payable settlement packs until reviewed by an admin.

4. **Platform Own Products / Gift Hampers**:
   - Excluded from vendor settlement (vendorNet = 0).
   - Checkout shipping rules for own products (AED 19 under AED 199) remain platform-side reporting only.

---

## Environment Variables for Line Properties & Delivery

| Variable | Default | Purpose |
|----------|---------|---------|
| `DELIVERY_SOURCE_PRIORITY` | `line_allowance_first` | Delivery source preference: `line_allowance_first`, `brand_shipping_first`, or `none`. |
| `BRAND_SHIPPING_SPLIT` | `by_line_value` | Split method for brand shipping across multiple lines: `by_line_value`, `full_to_brand`, or `by_qty`. |
| `DELIVERY_PROPERTY_NAMES` | `delivery_allowance,included_delivery,included_delivery_allowance,nirvan_delivery_allowance,shipping_allowance` | Comma-separated list of line item property names to check for delivery allowance. |
| `WEBKUL_PROPERTY_NAMES` | `webkul_seller_id,seller_id,seller,seller id,vendor_id,vendor id,webkul_seller,_seller,_seller_id,brand_id,brand id,brand,wk_seller_id,wk_seller` | Comma-separated list of line item property names to check for seller / brand ID. |
