# Bowchika Connect Cloudflare migration

The migration branch starts at `b5a04ac`, the current Render release. It packages that app for Cloudflare Workers. The staging Worker uses placeholder Shopify credentials and an active sending emergency stop. Render continues to serve the installed Shopify app and the scheduled campaign endpoint.

The build preserves React Router 7.18.2 and uses the Cloudflare Vite plugin with Vite 7. The Workers bundle selects React 18's Web Streams renderer and Prisma's generated WASM client. Prisma and the Shopify session adapter initialize inside a Worker request.

## Hosted verification

On December 11, 2026, the Worker served the server-rendered landing page, emitted the React Router client entry, and served the client script and store mark. It returned `410` for an unauthenticated `/app` request, `404` for an unconfigured campaign endpoint, and `403` for an unsigned WhatsApp request. This staging version was uploaded through the Workers API with its static files packaged into a module. The CLI build emits native Workers Static Assets for authenticated CLI deployment. [Cloudflare staging Worker](https://bowchika-connect-staging.bowchika-global.workers.dev/)

An isolated hosted probe used a read-only role on the empty `bowchika_cloudflare_smoke` database in Neon staging. With all generated modules uploaded, node-postgres and Prisma both completed transactions through Hyperdrive. Earlier API uploads had omitted Prisma's generated loader, so those Prisma connectivity results were inconclusive. The application now uses the Hyperdrive binding and creates a request-scoped Prisma client. Hyperdrive query caching is disabled on the staging configuration.

## Reproduce locally

```sh
npm ci --include=dev
DATABASE_URL=postgresql://test:test@127.0.0.1:5432/test \
DATABASE_URL_UNPOOLED=postgresql://test:test@127.0.0.1:5432/test \
npx prisma generate --schema prisma/postgresql/schema.prisma
npm run build:cloudflare
npm run typecheck
npm run test:cloudflare
npx cf deploy --dry-run --prebuilt
```

The smoke test exercises rendering, client and static assets, and access guards in local `workerd`. The final command validates deployment packaging. Its output reports the compressed upload size and configured bindings.

Set `BOWCHIKA_STAGING_HYPERDRIVE_ID` to the isolated test configuration before the Cloudflare build when deploying staging via the CLI. The Shopify staging credentials and the production database binding must be configured separately before testing embedded authentication and planning the cutover.

## Production cutover

1. Verify Prisma transactions, session persistence and embedded Shopify authentication using the isolated test database and a Shopify test app. Measure authenticated request CPU and database usage against the current plan limits.
2. Rehearse the Shopify app URL, OAuth callback and webhook configuration with sending disabled. Capture the current settings and verify the Neon backup and restore procedure.
3. Confirm the current campaign scheduler and deployment endpoint. Coordinate the Shopify and Meta endpoint changes and transition the campaign scheduler with one sender enabled. Keep the Render deployment available for rollback.
4. Check installed-app access, Neon session persistence, webhook delivery and scheduler health after switching. Roll back the endpoint configuration and restore the Render sender if acceptance checks fail.

- [Cloudflare project builds](https://developers.cloudflare.com/cf/projects/)
- [Cloudflare React Router guide](https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/)
- [Prisma Cloudflare deployment](https://www.prisma.io/docs/orm/v6/prisma-client/deployment/edge/deploy-to-cloudflare)
