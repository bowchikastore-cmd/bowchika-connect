# Bowchika Connect engineering checklist

## 1. Repository audit and production safety

Audit base is `b5a04ac` on `main`, the merged head of [PR #31](https://github.com/bowchikastore-cmd/bowchika-connect/pull/31). Locked versions are React Router 7.18.2, Prisma 6.19.3, Shopify React Router 3.0.2 and Shopify Prisma session storage 11.0.1. Production definition is a Render Free Node web service with additive Prisma migrations at startup and a PostgreSQL database. Local tests use SQLite and CI also runs against PostgreSQL. Render confirms the production service is Free in Oregon, auto-deploys `main`, and is live on `b5a04ac`. Neon lists separate Connect production and staging projects in Singapore. A read-only production audit used aggregate database queries. The staging service uses the separate Neon staging project.

| Area | Findings at the audit base | Verification still needed |
| --- | --- | --- |
| GitHub | [PR #32](https://github.com/bowchikastore-cmd/bowchika-connect/pull/32) is a clean draft with green SQLite and PostgreSQL checks. It addresses worker starvation, post-claim checks and interrupted sends. PRs #10 and #11 have conflicts and failing checks. A separate Cloudflare build spike exists. | Review and exercise #32 independently from FASTRR changes. Confirm deployment branch and environment protections. |
| Shopify entry and auth | `/` uses Shopify login for the standalone entry. `/auth/*`, `/app` and the app's child loaders/actions use `authenticate.admin`. The Node adapter uses persistent Prisma session storage and expiring offline tokens. The server targets `July26` while the app webhook declaration uses `2026-10`. | Test embedded authorization, offline refresh, reinstall and restart against an isolated Shopify app. Confirm API version alignment and least-privilege scopes. |
| Shopify webhook routes | `/webhooks/app/uninstalled` and `/webhooks/app/scopes_update` use Shopify SDK webhook authentication. Repository configuration only declares these two topics. Uninstall cleanup depends on the session present in the event context. Scope updates cast the payload and update a single session. | Validate at-least-once and out-of-order behavior. Verify actual customer, order and required privacy webhook subscriptions before proposing changes. |
| Meta webhook | `/webhooks/whatsapp` verifies the subscription challenge and POST HMAC and scopes payloads by configured business and phone IDs. Status inserts and transitions are transactional and duplicate-aware. Body length after `request.text()` is checked after allocation. An opt-out scans the shop's customer mirror and can overwrite a newer phone-level opt-out timestamp on delayed events. | Stream-limit the existing Meta body without changing signature semantics. Verify concurrent inbound conversation updates and monotonic opt-out evidence. |
| Campaign worker | `/api/campaign-worker` checks its bearer secret, claims each recipient conditionally and rechecks the persisted switch before send. Known provider IDs are reconciled from message records and ambiguous submissions go to review. At the audit base, campaign selection admits processing-only and delayed-retry campaigns, stale handling does not finalize all touched campaigns, and pause and eligibility can change during dispatch preparation. PR #32 covers several of these cases. | Verify overlapping runs, crash boundaries, consent freshness, attempt counting and post-acceptance webhook ordering. Add a hard one-engine control before cutover. |
| Sending and diagnostics | Campaign and Inbox send gates combine environment defaults with database settings and an emergency stop. Campaign retry timings are bounded and reserved for explicit transient rejections. Existing records retain IDs and some provider details. Heartbeat is recorded on enabled worker requests. | Verify effective deployed settings and future structured diagnostic coverage. Historical Raze outcome and template audit are below. |
| Background execution | GitHub Actions calls Render every five minutes and can drain due batches. This runs independently from the browser. The 20 most recent scheduled runs checked on 2026-12-11 were spaced about 301 to 1,570 minutes apart despite the configured five-minute cadence. | Measure invocation latency and usage. Replace the delivery scheduler only after isolated verification and an operator-controlled cutover. |
| Customer and order data | `/app/campaigns` uses persisted customer/order mirrors; resumable full, incremental and historical CSV paths already exist. Template sync is separate. Product and collection audience filters use mirrors and Shopify-backed lookup paths. | Verify actual query plans, large CSV memory, cursor overlap, catalogue indexing, webhook-driven updates and product suggestion request deduplication. |
| App loaders and rendering | `/app` embeds App Bridge. `/app` index runs multiple dashboard aggregate queries. `/app/campaigns` combines the audience and composer with sync and campaign operations. `/app/inbox` and `/app/logs` paginate server-side, while Inbox still polls when visible. `/app/settings` stores WhatsApp delivery preferences. | Measure authenticated navigation and loader query counts against representative synthetic data. Examine rerenders, offset depth, duplicate loader requests, startup time and bundle costs. |
| Dependencies | npm audit reported 7 high and 8 moderate entries in the locked production dependency graph, including React Router, Prisma and their transitive dependencies. | Triage runtime relevance and patch compatibility in a dedicated update. |
| Production evidence | Database configuration, effective infrastructure quotas and deployment instructions in the repo are insufficient to establish live status or capacity. | Verify access to Bowchika Connect's environment and masked operational metrics, backup/restore, workflow usage and recovery procedures. |

## Milestones

| # | Deliverable | Status and completion evidence |
| --- | --- | --- |
| 1 | Repository audit and checklist | Repository, Render deployment, Neon aggregate diagnostics and local load baseline verified. Authenticated production navigation and comprehensive production query plans are pending. |
| 2 | FASTRR capture-only | Authenticated receipt capture implemented and tested on SQLite and PostgreSQL 16. The separate Render Free service is live and authenticated HTTPS smoke tests persisted receipts in Neon staging. FASTRR Abandon Cart reached Render and Neon staging on 2026-12-11 at 15:30:31 IST. The Real Time Phone Received trigger has no verified FASTRR delivery. Normalized checkout storage awaits the provider field contract. See the [capture runbook](fastrr-webhook-capture.md). |
| 3 | Cloudflare compatibility and durable workers | The initial spike failed before compilation. [PR #34](https://github.com/bowchikastore-cmd/bowchika-connect/pull/34) builds React Router 7 and verifies SSR, static assets and auth guards in local workerd. Embedded OAuth, real Neon transactions in Workers, the scheduler and outbox, queue consumers, measured capacity, rollback and single-engine handover are pending. |
| 4 | Performance and regression | Compare the same synthetic fixture and environment before and after. Record authenticated route p50/p95, query counts, payload size, CPU/RSS and 100/1,000/10,000 recipient load results. |
| 5 | Checkout dashboard, Webhook Centre and variable mapping | Pending verified FASTRR fixtures and durable normalized checkout data. Include tenant-scoped search, redaction, attributed revenue and replay idempotency. |
| 6 | Configurable cart recovery | Pending. Default off. Test consent, suppression, purchase cancellation, sending windows, spend and frequency before activation. |
| 7 | Shipping and lifecycle | Pending. Establish Shiprocket and Shopify event provenance and separate physical delivery from fulfilment. |
| 8 | Shopify Messaging and Flow | Pending. Inspect the existing 30-day win-back workflow and verify trigger, consent, deduplication, cancellation and reporting support. |
| 9 | Administration, analytics and UI | Pending. Separate effective sending readiness, preferences, spending controls and execution history. |
| 10 | Acceptance, deployment and rollback | Pending synthetic load, test-store auth, backup/restore, quota verification, safe cutover and explicit activation. |

## Local verification for the capture change

- SQLite and PostgreSQL 16 applied the complete migration chain in isolated databases. The FASTRR suite passed on both, including 12 simultaneous deliveries of the same bytes and 13 total after route token rotation.
- A PostgreSQL dump of the synthetic database restored 102 webhook receipts and nine migration records. The pre-capture schema reported no pending migrations against the restored forward-migrated database. A production restore and sender cutover drill remain pending.
- Both Prisma clients passed typecheck and production build. SQLite passed lint with the pre-existing Inbox hook warning, the WhatsApp safety suite, the Shopify sync suites and the CSV parser suite. PostgreSQL also passed the WhatsApp safety and Shopify sync suites.
- The PostgreSQL-backed production build served both real route paths and ingested 100 synthetic receipts with five concurrent clients. Local p50 was 7.5 ms, p95 was 15.6 ms and Node peaked at approximately 112 MiB RSS. This measures capture only.
- Local baseline and capture build each completed in about 4 seconds. Baseline peak child RSS was approximately 447 MiB and capture build peak was 432 MiB in one run each. Authenticated navigation and production query counts remain outstanding. See the isolated campaign baseline below.

## Public infrastructure allowances checked 2026-12-11

| Service | Published Free limits relevant to Connect | Consequence |
| --- | --- | --- |
| Workers and Cron | 100,000 requests per day, 50 external subrequests per invocation, 10 ms CPU per HTTP request or cron invocation, 5 triggers per account | Measure Shopify SSR and consumers separately before declaring Free viable. Keep heavy data work out of the scheduler. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Queues | 10,000 billable operations per day, 24 hours fixed retention on Free | One small write, read and delete consumes three operations, about 3,333 one-job messages daily if idle elsewhere and without retries. Store schedules durably in PostgreSQL and enqueue only a wake-up or short-lived batch reference. [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) · [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) |
| Hyperdrive | 100,000 database queries per day on Free | Evaluate `node-postgres` through Hyperdrive against the serverless Neon adapter. Measure transaction behavior and disable query caching for consent, purchase checks and queue claims. [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) |
| Render | 750 running Free instance hours per workspace per month, spin-down after 15 minutes idle | The staging instance shares this allowance. Use the staging endpoints for controlled FASTRR tests and verify actual workspace usage before enrolling real events. [Render Free](https://render.com/docs/free/) |
| Neon PostgreSQL | 100 CU-hours, 1 GB database storage, 5 GB public transfer per project per month for compute/transfer, and five-minute inactivity before suspension | A 0.25-CU compute continuously awake for 30 days uses 180 CU-hours. A scheduler wake-up that does not need work should avoid connecting to the database. [Neon plans](https://neon.com/docs/introduction/plans) |

These are public allowances. Actual account usage, runtime CPU, downstream Meta charges and the available budget for Connect still need verification. D1 would require migration and revalidation of the PostgreSQL-specific schema, Prisma behavior, sessions and transactions. Leave the data in Neon for this migration.

## Production evidence from 2026-12-11

- The 302-recipient Raze campaign recorded 53 delivered, 90 read, 2 sent and 157 failed. All 157 failures have Meta message IDs, message rows and failure events. Their three corresponding diagnostic fields are empty, so the saved records cannot establish a provider failure reason. Automated replays of these records would be unsafe.
- The approved template mirror contained all 11 requested names in English. `abandon_1`, `abandon2` and `abandon10` are marketing, use the `cart-resume-id` pattern, and mention `NEW10`, `NEW5` and `LASTROUND10`, respectively. `delivery_status` also mentions `NEW10`. The mirror classifies `delivery_status`, `tracking`, `tracking2`, `review1`, `bowchika_refer_earn` and `collection_am` as marketing. `new_order` and `order_details2` are utility. Coupon eligibility, current approvals and the recovery destination are pending provider/store verification.
- Render returned memory samples between about 80 and 208 MiB for the live service over the sampled 30 hours. The metric request returned no CPU, request-count or HTTP latency series for that window.
- PR #32 passed its mocked provider suite on isolated PostgreSQL, including overlapping workers, pause/resume, delayed retry, ambiguous responses and consent. The draft remains available for review.

## Isolated campaign baseline at b5a04ac

PostgreSQL 16 and the built-in worker batch route ran on the same Cloud computer. Each test used one isolated campaign, a synthetic subscribed audience, and a fetch mock that supplied one Meta message ID per recipient. Each recipient was submitted once and recorded `SENT` at attempt 1. Measurements omit fixture insertion and campaign scheduling wait time. PostgreSQL `pg_stat_statements` counts include transaction statements. Peak RSS is the high-water mark of the Node process across successive cases.

| Synthetic recipients | Batch requests | Worker wall time | Batch p95 | Node CPU | Peak RSS | PostgreSQL statements |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 1.35 s | 1.35 s | 0.84 s | 191 MiB | 2,311 |
| 1,000 | 10 | 14.80 s | 1.58 s | 8.54 s | 286 MiB | 23,084 |
| 10,000 | 100 | 155.44 s | 1.79 s | 86.77 s | 346 MiB | 230,819 |

These are local worker baselines, with Meta latency, Neon network latency and Workers limits excluded. The approximately 23 statements per recipient support consolidating status/claim reads and measuring query use before selecting Hyperdrive batch sizes.
