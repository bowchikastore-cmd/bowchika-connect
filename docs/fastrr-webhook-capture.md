# FASTRR capture-only runbook

Shiprocket documents the FASTRR **Real Time** and **Abandon Cart** webhook types, endpoint, stage, custom headers, service provider and additional information fields. The public setup articles cover registration. JSON fields, stable event identifiers, timestamps, signing, conversion events, and the source for `cart-resume-id` require provider confirmation. [FASTRR webhook overview](https://support.shiprocket.in/support/solutions/articles/152000000918-fastrr-checkout-webhooks) · [Adding a webhook](https://support.shiprocket.in/support/solutions/articles/152000000919-fastrr-checkout-adding-a-webhook)

## Configuration

The separate [Render staging service](https://dashboard.render.com/web/srv-dcdq520u01pc73bbd2rg) is live on the Free plan and connected to the separate Neon staging project. Use FASTRR’s testing stage and synthetic checkouts for the connected store. The staging routes returned HTTP 200 with valid credentials, rejected missing or incorrect credentials and stored one receipt per source in Neon. A repeated Real Time request incremented its delivery count to two.

| FASTRR webhook type | Live staging URL | Header key | Header value |
| --- | --- | --- | --- |
| Real Time | `https://bowchika-connect-fastrr-staging.onrender.com/webhooks/fastrr/real-time` | `X-Bowchika-Webhook-Token` | Value of `FASTRR_REAL_TIME_WEBHOOK_TOKEN` |
| Abandon Cart | `https://bowchika-connect-fastrr-staging.onrender.com/webhooks/fastrr/abandon-cart` | `X-Bowchika-Webhook-Token` | Value of `FASTRR_ABANDON_CART_WEBHOOK_TOKEN` |

Set `FASTRR_WEBHOOK_SHOP` to the recipient shop's `myshopify.com` domain. Generate three independent lowercase hex secrets with `openssl rand -hex 32`. For the current stage, copy the matching token from the staging Render service’s Environment tab into FASTRR. Future deployments should set each route token in the hosting provider’s environment secret store and enter its matching value in FASTRR. Set `FASTRR_WEBHOOK_RECEIPT_KEY` on the app only. Keep it stable when rotating a route token. The route takes tenant identity from configuration. The FASTRR request must use POST and `Content-Type: application/json`. Use the configured test environment and the FASTRR provider entry offered for the store.

The receiver checks the static route token before reading the body. It accepts JSON objects and arrays up to 128 KiB and responds successfully only after PostgreSQL or the local test database commits the receipt. The receipt stores keyed digests and a bounded structural sample, with property names represented as keyed labels and leaf values replaced by their types. Original JSON, contact details, payload values, URLs, headers and credentials are discarded. Matching request bytes for the same shop and source increment the receipt's delivery count. Changes in JSON serialization or provider retry metadata can create a second receipt. Business deduplication requires a verified provider event or checkout ID.

## Verify and roll back

1. Use the live staging service above. For a separate deployment, apply the additive Prisma migration to the isolated database, then deploy with the WhatsApp sending switches off and the emergency stop active. Confirm HTTP `404` for an unconfigured endpoint and `401` for a configured endpoint with an invalid token.
2. Register the two webhook paths on the intended test hostname. Trigger Real Time and checkout abandonment through the provider using a synthetic customer, then record the provider delivery time and status. Verify receiver rows via the query below.
3. Obtain redacted example request bodies and field definitions from FASTRR for both types. Preserve field names, data types, event discriminator, event timestamps and correlation identifiers as synthetic equivalents. Verify whether the provider includes an order/conversion event and how to generate a recovery link. Confirm consent evidence and currency units before normalizing or enabling recovery.
4. To stop capture, disable the webhook registrations or remove the two route tokens. The migration has no changes to existing tables. Keep the receipt key and rows during application rollback so byte-identical deduplication can resume when this build is restored.

Run the following against the isolated database using a read-only operator connection. The receipt table is intended for contract validation. Use a documented retention period before enrolling a production event stream.

```sql
SELECT "source", COUNT(*) AS unique_payloads, SUM("deliveries") AS deliveries,
       MAX("lastReceivedAt") AS last_received_at
FROM "FastrrWebhookReceipt"
WHERE "shop" = '2dcdue-dq.myshopify.com'
GROUP BY "source";
```

The capture routes have no dependency on Shopify Admin or a messaging provider. Normalized checkout records, recovery links, consent, automation and audience metrics need the verified contract above.
