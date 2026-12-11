# Cloudflare runtime compatibility spike

This branch is for testing, not production deployment or merging. The existing Shopify app, Render service, Neon production database, and WhatsApp webhooks are untouched.

The CI workflow installs the locked app dependencies and matching Prisma Neon adapter, prepares an engine-less PostgreSQL client and Web Streams renderer in a disposable checkout, runs Cloudflare CLI framework detection and a Workers build, then validates the output with a dry run. No Cloudflare credentials, real Shopify/Meta tokens, or production database URL are supplied. WhatsApp sending is disabled. Candidate diffs are retained as CI artifacts for review.

A successful build is necessary but insufficient: before any cutover, test request-scoped database lifetime and Shopify session storage against a separate empty database, embedded app authorization, webhook signatures, background scheduler and concurrency, and controlled messaging. Do not turn on a second scheduler on the production database.

References:
- https://developers.cloudflare.com/cf/projects/
- https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/
- https://www.prisma.io/docs/orm/v6/prisma-client/deployment/edge/deploy-to-cloudflare
