# Cloudflare runtime compatibility spike

This experiment targets the isolated Cloudflare branch. The repository's `main` production deployment path continues to use the existing Node runtime and Shopify configuration. The spike uses only dummy Shopify credentials and forces the emergency stop. Its CI runs a local Workers runtime and the Cloudflare CLI dry run.

The original `cf init` workflow first rejected the root workspace. After removal of the workspace marker in an experimental checkout, detection rejected React Router 7.18.2 because automatic setup requires 8.5.1 or later. This branch preserves React Router 7 by explicitly building React Router and packaging its SSR output and client assets with the Cloudflare Vite plugin. The plugin needs Vite 7 or 8, so the spike pins Vite 7. The Workers bundle selects React 18's Web Streams renderer and Prisma's generated WASM client. The database client is created inside each Worker request and the existing Shopify Prisma adapter is initialized lazily per request to avoid database calls during module initialization.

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

The smoke test exercises server-rendered HTML, React Router client assets, a public static asset and access guards in local `workerd`. It does not require Shopify, Neon or Cloudflare credentials. The deployment validation is a dry run. This experiment still needs embedded Shopify authorization and refresh against an isolated Shopify app, session persistence and interactive transactions against isolated PostgreSQL, real Workers CPU measurements, the scheduler and outbox, and a verified rollback. Cloudflare Cron and Queues are intentionally absent from the spike configuration while those checks are pending.

- [Cloudflare project builds](https://developers.cloudflare.com/cf/projects/)
- [Cloudflare React Router guide](https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/)
- [Prisma Cloudflare deployment](https://www.prisma.io/docs/orm/v6/prisma-client/deployment/edge/deploy-to-cloudflare)
