import { createHmac } from "node:crypto";

// These are candidate labels for interpreting existing keyed shape receipts.
// A match establishes the field name and JSON type, not its provider semantics.
const singleWords = `
  id token cart checkout order customer buyer contact user name phone mobile email
  created updated modified abandoned status state event topic type version shop store
  merchant channel source currency amount total subtotal discount tax shipping price
  quantity product variant title image sku url link path items lines products attributes
  properties options metadata data payload body context billing address recovery resume
  consent marketing whatsapp optin subscribed accepted count country code city postal
  postcode pincode timestamp time value label method platform language taxes gateway
  payment discounts coupon coupons photos vendor tags size colour color weight handle
  taxable available cod is test testmode fulfillments reference uuid createdat updatedat
  abandonedat lineitems address1 address2 zipcode zip sku productid variantid customerid
`.trim().split(/\s+/);
const names = `
  event_id event_name event_type event_time event_timestamp event_data webhook_id
  payload_data event_payload occurred_at tenant_id merchant_id shop_id store_id shop_domain
  merchant_name shop_name shop_url store_name store_url store_domain company_id channel_id
  channel_name channel_type source_name checkout_data cart_data customer_data order_data
  billing_data shipping_data abandonment_data recovery_data line_items cart_items products_list
  cart_id cart_token cart_key cart_hash cart_url cart_link cart_resume_url cart_recovery_url
  cart_resume_id cart_recovery_id cart_abandoned_url abandoned_checkout_id abandoned_cart_id
  abandoned_checkout_url abandoned_cart_url cart_checkout_url cart_value cart_total cart_count
  cart_created_at cart_abandoned_at cart_updated_at cart_token_id shopify_cart_id shopify_cart_token
  checkout_id checkout_token checkout_key checkout_url checkout_link checkout_created_at
  checkout_abandoned_at checkout_updated_at checkout_status checkout_value checkout_total
  checkout_recovery_url checkout_resume_url checkout_recovery_id checkout_resume_id
  shopify_checkout_id shopify_checkout_token order_id order_token order_name order_number
  shopify_order_id customer_id customer_phone customer_mobile customer_email customer_name
  customer_first_name customer_last_name first_name last_name full_name phone_number
  mobile_number country_code country_id phone_country_code country_phone_code
  customer_phone_number customer_email_id customer_mobile_number email_id buyer_email
  buyer_name buyer_phone user_phone user_email user_id user_mobile user_name
  created_at updated_at modified_at abandoned_at checkout_at abandoned_on expires_at
  expiration_time created_on updated_on last_activity_at last_activity_time cart_create_time
  created_date updated_date abandoned_date checkout_time abandonment_time abandoned_cart_time
  recovery_id recovery_url recovery_link resume_id resume_url resume_link cart_resume_link
  abandon_cart_link abandon_cart_url cart_link checkout_recovery_link abandoned_url
  abandoned_cart_link cart_permalink checkout_permalink currency_code total_amount cart_amount
  cart_price checkout_amount sub_total sub_total_price total_price original_price net_price
  selling_price discounted_price paid_amount tax_amount shipping_charges shipping_amount
  discount_amount discount_code discount_codes discount_total total_discount tax_total
  final_price final_total product_name product_title product_image product_image_url image_url
  variant_name variant_title variant_price product_id variant_id shopify_product_id shopify_variant_id
  variant_sku product_sku product_url url_key item_id item_title item_price item_quantity image_src
  billing_address shipping_address address_line1 address_line2 pin_code zip_code country_name
  state_name city_name country_code state_code marketing_consent accepts_marketing
  marketing_opt_in whatsapp_consent whatsapp_opt_in whatsapp_marketing_consent
  email_marketing_consent consent_given consent_source consent_timestamp subscribed_at
  opt_in opt_in_at opted_in is_subscribed is_opted_in is_verified is_test is_abandoned
  total_quantity original_total_price items_subtotal_price total_items total_items_price
  total_line_items_price total_discounts payment_status return_url redirect_url success_url
  line_item_count cart_item_count order_items order_products shipping_lines price_set
  customer_details cart_details checkout_details order_details product_details variant_details
  shopify_customer_id abandoned_checkout abandoned_cart cart_attributes total_cart_price
  cancellation_status abandonment_reason created_timestamp checkout_timestamp
`.trim().split(/\s+/);
const curatedLabels = new Set(singleWords);
for (const name of names) {
  curatedLabels.add(name);
  const segments = name.split("_");
  const camel = segments.map((part, i) => i ? part[0].toUpperCase() + part.slice(1) : part).join("");
  curatedLabels.add(camel);
  curatedLabels.add(camel[0].toUpperCase() + camel.slice(1));
  curatedLabels.add(segments.join(""));
  curatedLabels.add(segments.join("-"));
}

export function describeKnownFastrrFields(shapeJson: string, shop: string, receiptKey: string) {
  const scope = `${shop}\0ABANDON_CART\0`;
  const key = Buffer.from(receiptKey, "hex");
  const labels = new Map([...curatedLabels].map(name => [
    createHmac("sha256", key).update("field\0").update(scope).update(name).digest("hex"),
    name,
  ]));
  const leafTypes = new Set(["string", "number", "boolean", "null", "truncated"]);
  function describe(value: unknown, level = 0): unknown {
    if (level > 7) return "truncated";
    if (typeof value === "string") return leafTypes.has(value) ? value : "unknown";
    if (!value || typeof value !== "object") return "unknown";
    const node = value as Record<string, unknown>;
    if (node.type === "array" && Array.isArray(node.items)) {
      return { type: "array", items: node.items.slice(0, 3).map(item => describe(item, level + 1)) };
    }
    if (node.type === "object" && Array.isArray(node.fields)) {
      return {
        type: "object",
        truncated: node.truncated === true,
        fields: node.fields.slice(0, 24).map(field => ({
          name: labels.get(field?.label) ?? null,
          shape: describe(field?.shape, level + 1),
        })),
      };
    }
    return "unknown";
  }
  return describe(JSON.parse(shapeJson));
}
