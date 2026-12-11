# FASTRR capture-only runbook

Shiprocket documents the FASTRR **Real Time** and **Abandon Cart** webhook types, endpoint, stage, custom headers, service provider and additional information fields. Its public setup articles do not specify JSON fields, stable event identifiers, timestamps, a signature scheme, a conversion event contract or which value can be substituted into `cart-resume-id`. [FASTRR webhook overview](https://support.shiprocket.in/support/solutions/articles/152000000918-fastrr-checkout-webhooks) · [Adding a webhook](https://support.shiprocket.in/support/solutions/articles/152000000919-fastrr-checkout-adding-a-webhook)

## Configuration

These paths are available when the corresponding app revision and database migration are deployed. Start with a test stage and synthetic checkouts for the exact connected store. The Render hostname below comes from the production Shopify configuration. It is a future registration URL for each type, not evidence that a receiver is live.

| FASTRR webhook type | URL for the current Render hostname | Header key | Header value |
| --- | --- | --- | --- |
| Real Time | `https://bowchika-connect.onrender.com/webhooks/fastrr/real-time` | `X-Bowchika-Webhook-Token` | Value of `FASTRR_REAL_TIME_WEBHOOK_TOKEN` |
| Abandon Cart | `https://bowchika-connect.onrender.com/webhooks/fastrr/abandon-cart` | `X-Bowchika-Webhook-Token` | Value of `FASTRR_ABANDON_CART_WEBHOOK_TOKEN` |

Set `FASTRR_WEBHOOK_SHOP` to the recipient shop's `myshopify.com` domain. Generate three independent lowercase hex secrets with `openssl rand -hex 32`. Put the respective route token in FASTRR and in the app's environment secret store. Set `FASTRR_WEBHOOK_RECEIPT_KEY` on the app only. Keep it stable when rotating a route token. The route takes tenant identity from configuration. The FASTRR request must use POST and `Content-Type: application/json`. Use the configured test environment and the FASTRR provider entry offered for the store.

The receiver checks the static route token before reading the body. It accepts JSON objects and arrays up to 128 KiB and responds successfully only after PostgreSQL or the local test database commits the receipt. The receipt stores keyed digests and a bounded structural sample, with property names represented as keyed labels and leaf values replaced by their types. Original JSON, contact details, payload values, URLs, headers and credentials are discarded. Matching request bytes for the same shop and source increment the receipt's delivery count. Changes in JSON serialization or provider retry metadata can create a second receipt. Business deduplication requires a verified provider event or checkout ID.

## Verify and roll back

1. Apply the additive Prisma migration to the intended isolated database. Deploy the app revision with both WhatsApp switches off and the emergency stop active. Confirm HTTP `404` for an unconfigured endpoint and `401` for a configured endpoint with an invalid token.
2. Register the two webhook paths on the intended test hostname. Trigger Real Time and checkout abandonment through the provider using a synthetic customer, then record the provider delivery time and status. Verify receiver rows via the query below.
3. Obtain redacted example request bodies and field definitions from FASTRR for both types. Preserve field names, data types, event discriminator, event timestamps and correlation identifiers as synthetic equivalents. Verify whether the provider includes an order/conversion event and how to generate a recovery link. Confirm consent evidence and currency units before normalizing or enabling recovery.
4. To stop capture, disable the webhook registrations or remove the two route tokens. The migration has no changes to existing tables. Keep the receipt key and rows during application rollback so byte-identical deduplication can resume when this build is restored.

Run the following against the isolated database using a read-only operator connection. The receipt table is intended for contract validation. Use a documented retention period before enrolling a production event stream.

```sql
SELECT "source", COUNT(*) AS unique_payloads, SUM("deliveries") AS deliveries,
       MAX("lastReceivedAt") AS last_received_at
FROM "FastrrWebhookReceipt"
WHERE "shop" = 'your-test-store.myshopify.com'
GROUP BY "source";
```

The capture routes have no dependency on Shopify Admin or a messaging provider. Normalized checkout records, recovery links, consent, automation and audience metrics need the verified contract above.
