// React 18 selects its browser server renderer under Worker's module conditions.
import * as serverRenderer from "react-dom/server";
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
    const render = (serverRenderer as typeof serverRenderer & {
      renderToReadableStream: (
        element: React.ReactNode, options: { signal: AbortSignal; onError(error: unknown): void }
      ) => Promise<ReadableStream & { allReady: Promise<void> }>;
    }).renderToReadableStream;
    const stream = await render(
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

export { withRequestPrisma } from "./db.server";
