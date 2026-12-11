// Experimental build transformation, intended ONLY for the disposable Cloudflare CI checkout.
import { readFileSync, writeFileSync } from "node:fs";
if (process.env.CI !== "true" || process.env.WHATSAPP_EMERGENCY_STOP !== "true" ||
    process.env.DATABASE_URL !== "postgresql://test:test@127.0.0.1:5432/test") {
  throw new Error("Cloudflare spike must run with isolated CI configuration.");
}
const schemaPath = "prisma/postgresql/schema.prisma";
const schema = readFileSync(schemaPath, "utf8");
const oldGenerator = 'provider = "prisma-client-js"';
if (!schema.includes(oldGenerator)) throw new Error("Unexpected Prisma generator");
writeFileSync(schemaPath, schema.replace(oldGenerator, oldGenerator + '\n  engineType = "client"'));

writeFileSync("app/db.server.ts", `import { PrismaClient } from "@prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";

const adapter = new PrismaNeon({ connectionString: process.env.DATABASE_URL ?? "" });
const prisma = new PrismaClient({ adapter });
export default prisma;
`);

// Use the Web Streams renderer instead of the Node-only PassThrough stream.
writeFileSync("app/entry.server.tsx", `import { renderToReadableStream } from "react-dom/server";
import { ServerRouter, type EntryContext } from "react-router";
import { isbot } from "isbot";
import { addDocumentResponseHeaders } from "./shopify.server";

export const streamTimeout = 5000;

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  addDocumentResponseHeaders(request, responseHeaders);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), streamTimeout + 1000);
  try {
    const stream = await renderToReadableStream(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        signal: controller.signal,
        onError(error) {
          responseStatusCode = 500;
          console.error(error);
        },
      }
    );
    void stream.allReady.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
    if (isbot(request.headers.get("user-agent") ?? "")) await stream.allReady;
    responseHeaders.set("Content-Type", "text/html");
    return new Response(stream, { status: responseStatusCode, headers: responseHeaders });
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  }
}
`);
console.log("Prepared engine-less Prisma Neon and Web Streams SSR candidate.");
