# Bowchika Connect V2 — approved release scope (2026-12-14)

- Sole Shopify development store: Bowchika Connect Dev. Retire the duplicate staging store only after verifying dependencies and retaining necessary records. Reuse the existing isolated Neon database where safe; do not copy real customer data into a test store.
- Keep the existing production Render service, direct Meta API, PostgreSQL data, and Shopify installation until validation and rollback checks pass.
- Pause FASTRR/Shiprocket-specific checkout work. Preserve PR #33 and its captured test work. No new abandoned-checkout registrations.
- Reuse the hosted compatibility work on migration/cloudflare-live-app. Its documented isolated Hyperdrive transaction tests passed; actual Dev OAuth and sessions, Cron, Queues and free-plan CPU measurements remain unverified.
- Existing Cloudflare resources: bowchika-connect-staging, bowchika-connect-neon-probe and bowchika-connect-neon-smoke. Inspect dependencies before retirement; the technical resource name is not a Shopify store.
- Development sending remains hard-stopped. Never put production Meta credentials in the Dev Worker. No real recipient test sends.
- Current patch: full-width page/layout changes, graphite/titanium dark theme default (preserve explicit light preference), Inbox sizing improvements, campaign summary plus recipient drill-down. CI and browser visual checks required before any deployment.
- Next: review PR #32 worker changes; verify real Dev Shopify credentials and isolated session database; configure read_fulfillments only if required by current Shopify API docs; verify actual delivery events, not merely fulfilled orders.
- Build provider-independent order/tracking automations with multiple template steps and delays; atomic claims, per-step idempotency, cancellation, consent, per-channel switches and safe retry. Reuse existing order_details2 and imp_size_chart templates where verified. Keep Pabbly running until single-sender cutover.
- No paid upgrades. Cloudflare billing read permission remains unavailable; verify account plan and actual consumption before launch. Never point two active senders at the same queue.
- Acceptance: test Dev embedded login, session refresh, static assets, signed webhook handling, database migrations, crash/retry safety, responsive UI, CPU/latency, rollback; then cut over under approved conditions. No production activation until these gates pass.

- V2 draft builder: saved shop-scoped multi-message definitions, revision protection, approved-template dynamic mapping, synthetic preview and cumulative delays. No activation or sending path yet. Requires isolated migrations and CI.

- Worker scheduling source: optional Cloudflare Cron + Queue bindings; probe-only config has no live sending path. Production dispatch requires explicit runtime flags, secret, Hyperdrive, and a matching persisted sender engine. Existing Render release must be updated to honor the new database gate and drained before switching ownership. Database stores future schedules; queue only carries bounded wake-ups. Dispatch limits to one recipient per wake-up and at most 10 continuation hops. Actual Cloudflare CPU, queue, and Neon wake-up costs still require hosted measurement. Do not enable dispatch or create paid resources until validation. The optional dev queue name enables a 15-minute synthetic heartbeat only; no real messaging.

- Dev-only Shopify lifecycle receipt endpoint and recent event history added. It never sends, uses SDK authentication, restricts configured Dev shop, and stores identifiers/status rather than raw payload. See [Dev activation runbook](connect-dev-activation.md). Staging inventory confirms it still receives FASTRR events; preserve before retirement.
