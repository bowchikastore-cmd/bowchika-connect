// Execute the existing regression suites with the same request-scoped DB API
// used by the Worker. Only the named suites and isolated CI URLs are allowed.
import { withRequestPrisma } from "./db.server.ts";
const suite = process.argv[2];
const url = process.env.DATABASE_URL ?? "";
if (!["whatsapp-safety", "campaign-worker", "shopify-sync", "shopify-lifecycle", "automation-test-engine", "template-sync", "abandoned-checkouts-manager"].includes(suite)) throw new Error("Unknown regression suite");
if (!(url === "file:./dev.sqlite" || /^postgresql:\/\/postgres:postgres@localhost:5432\/bowchika_connect(?:\?|$)/.test(url))) throw new Error("Regression suite requires an isolated CI database");
await withRequestPrisma(url, async () => {
  if (suite === "whatsapp-safety") await import("./whatsapp-safety.test.mjs");
  else if (suite === "campaign-worker") await import("./campaign-worker.test.mjs");
  else if(suite==="shopify-lifecycle") await import("./shopify-lifecycle.test.mjs");
  else if(suite==="automation-test-engine") await import("./automation-test-engine.test.mjs");
  else if(suite==="template-sync") await import("./template-sync.test.mjs");
  else if(suite==="abandoned-checkouts-manager") { await import("./abandoned-checkouts-manager.test.mjs"); await import("./execution-view.test.mjs"); }
  else await import("./shopify-sync.test.mjs");
});
