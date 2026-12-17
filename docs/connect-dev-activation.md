# Bowchika Connect Dev — isolated activation runbook

The current development branch is `feat/connect-v2-dev` (PR #35). It uses the existing Cloudflare compatibility work, no FASTRR dependency and no outbound Dev messaging. Production Render remains live.

## Required access (one round, do not share secrets in chat)

1. Confirm the **separate Shopify app identity** authorized for `bowchika-connect-dev.myshopify.com` in Shopify Dev Dashboard. Do not change the production client ID/application URL. If the Dev store is currently installed with the same production app identity, use a separate test app identity on that existing Dev store. Set the client ID and secret directly in the Dev Worker's environment/secret store, not in the repo. The existing Cloudflare configuration has test placeholders.
2. Grant Cloudflare Billing Read (not billing write) if available. The connector can list Workers and Hyperdrive; subscription lookup returned 403. Verify actual plan usage and CPU budgets before enabling ongoing schedules.
3. Disconnect the old FASTRR test registrations in FASTRR itself. December 14 inventory confirmed the old receiver still has 15 unique receipts (25 deliveries) and 8 normalized checkouts, with a recent Abandon Cart receipt. Retain its database and preserve PR #33; do not remove live webhooks or stop existing customer workflows until their replacement is verified.

## Dev Shopify subscriptions

Only after isolated app identity, database migrations, hosted endpoint and authentication are verified:
- Set `BOWCHIKA_DEV_SHOP=bowchika-connect-dev.myshopify.com` and `BOWCHIKA_LIFECYCLE_CAPTURE_ENABLED=true` in the Dev environment.
- Keep `WHATSAPP_EMERGENCY_STOP=true` and all sending flags false.
- Add read_orders, read_customers, read_products and read_fulfillments to the Dev app as required. Shopify documents read_fulfillments for fulfillment_events/create; read_orders can query fulfillment tracking data.
- Subscribe in the Dev app only: orders/create, orders/cancelled, fulfillments/create, fulfillments/update, fulfillment_events/create. Use /webhooks/shopify/lifecycle. Shopify SDK authenticates the request, the route accepts only the configured Dev shop, and the receipt table deduplicates X-Shopify-Webhook-Id. Capture is disabled by default. Use synthetic Dev orders; no customer sends.
- Check the event history in Automations. Confirm actual courier event fields in Dev; do not treat fulfillment status as delivery.
- Verify live shipment data and order tracking events, then design active job execution with send-time eligibility, idempotent business event deduplication, cancellation, mapping and audit records. Saved workflow drafts cannot send.

## Production safety

No production switch yet. Deploy and validate the updated sender gate on Render before migrating ownership. Stop and drain old sender before switching. Keep Pabbly notifications active until the tested replacement takes ownership. Run hosted Shopify auth/refresh, DB restore, signed webhook, scheduler/queue, CPU and user-interface acceptance checks. All three relevant CI suites must pass. Keep FASTRR paused.

References: https://shopify.dev/docs/apps/build/webhooks/verify-deliveries and https://shopify.dev/docs/api/admin-graphql/2026-07/enums/WebhookSubscriptionTopic .

## Isolated deployment configuration

V2 targets the Worker name `bowchika-connect-dev`, not the previous staging Worker. The Cloudflare config explicitly rejects the production Shopify client ID. Its default build is a no-credentials smoke build; set `BOWCHIKA_DEV_SHOPIFY_CLIENT_ID` and `BOWCHIKA_DEV_HYPERDRIVE_ID` only after verifying the isolated Dev app and writable database. Supply `SHOPIFY_API_SECRET` through the Worker secret store, never as plaintext configuration. `BOWCHIKA_DEV_QUEUE_NAME` optionally enables only a scheduler probe. Capture remains disabled until the Dev environment is verified. The previously tested smoke database has zero sessions, customers, orders, messages and campaigns; the existing Hyperdrive smoke role was read-only and cannot be assumed suitable for session writes. Use a least-privilege Dev database role and apply the new migrations before authenticated testing. No actual Worker deploy or resource creation is performed by this branch's CI.

## Cloudflare Git integration checkpoint (2026-12-14)

The dedicated `bowchika-connect-dev` Worker is connected to this repository. Its Cloudflare production-branch setting (for this Dev Worker only) must be `feat/connect-v2-dev`, not `main`. The initial build failed at `Missing script: build:cloudflare` because it checked out a revision without the Cloudflare build script. The dashboard now displays the correct branch. Keep the root directory `/`, Node 24, the build command `npx prisma generate --schema prisma/postgresql/schema.prisma && npm run build:cloudflare`, and deploy command `npx cf deploy --prebuilt`. Trigger a fresh build from the corrected branch, not a retry of the old commit. Verify the new deployment before adding any credentials or bindings. The initial dependency installation reported 54 audit findings including one critical; review actual affected packages and production reachability before release, without applying forced dependency upgrades. No application code, runtime flags, production service, or database is changed by this documentation checkpoint.

## Owner decision and hosted diagnostics (2026-12-15)
Retain exactly one Shopify app identity: bowchika-connect. The separate-identity recommendation above is superseded. The named dev-preview config targets only the dedicated Dev store and hosted Worker. Never release it app-wide. Only after guard tests pass and the Dev store is verified, use store-specific Shopify CLI app dev --config dev-preview --store bowchika-connect-dev.myshopify.com --no-update. The CLI requires authorized access not available through the store connector; the existing app secret must be entered directly as a Worker secret, not in the repository, build variables, chat or logs. Explicit build variables BOWCHIKA_DEV_AUTH_MODE=store-preview and matching public client ID enable shared identity; default remains placeholder. Keep capture and sending disabled until authenticated isolation and signed event provenance are verified. Production URL and registrations unchanged.
Cloudflare API verified Cron and queue consumption; durable database write was failing. Hyperdrive origin changed from pooled to verified direct Neon hostname, same isolated database and role, cache disabled, five connections. The one-hour probe window, revision-specific smoke test and sanitized probe stage/code logging are in code. Durable heartbeat remains a separate acceptance gate. No live messages or production changes.
References: https://shopify.dev/docs/apps/build/cli-for-apps/test-apps-locally and https://developers.cloudflare.com/workers/databases/third-party-integrations/neon/.
