import { createHmac, timingSafeEqual } from "node:crypto";
import prisma from "./db.server";
import { loadFastrrRecoveryContract, normalizeFastrrAbandonment } from "./fastrr-recovery-contract.server";
import { saveFastrrRecoveryPreview } from "./fastrr-recovery-preview.server";

const sourceSettings = {
  REAL_TIME: "FASTRR_REAL_TIME_WEBHOOK_TOKEN",
  ABANDON_CART: "FASTRR_ABANDON_CART_WEBHOOK_TOKEN",
} as const;

type Source = keyof typeof sourceSettings;

const tokenHeader = "x-bowchika-webhook-token";
const secretFormat = /^[a-f0-9]{64}$/;
const maxBodyBytes = 128 * 1024;

function errorResponse(message: string, status: number) {
  return new Response(message, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function readBody(request: Request) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) throw errorResponse("Invalid content length", 400);
    if (Number(declaredLength) > maxBodyBytes) throw errorResponse("Payload too large", 413);
  }
  if (!request.body) throw errorResponse("Missing request body", 400);

  const reader = request.body.getReader();
  const body = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, length);
      if (length + value.byteLength > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        throw errorResponse("Payload too large", 413);
      }
      body.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function receiptShape(value: unknown, key: Buffer, scope: string) {
  let remainingNodes = 128;

  function describe(entry: unknown, depth = 0): unknown {
    if (remainingNodes-- <= 0 || depth >= 6) return "truncated";
    if (entry === null || typeof entry !== "object") {
      return entry === null ? "null" : typeof entry;
    }
    if (Array.isArray(entry)) {
      return { type: "array", items: entry.slice(0, 3).map((item) => describe(item, depth + 1)) };
    }

    const fields = Object.entries(entry);
    return {
      type: "object",
      truncated: fields.length > 24,
      fields: fields.slice(0, 24).map(([name, child]) => {
        // Property names can also contain customer identifiers or secrets.
        const label = createHmac("sha256", key).update("field\0").update(scope).update(name).digest("hex");
        return { label, shape: describe(child, depth + 1) };
      }),
    };
  }

  return JSON.stringify(describe(value));
}

export async function captureFastrrWebhook(request: Request, source: Source) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST", "cache-control": "no-store" },
    });
  }

  const shop = process.env.FASTRR_WEBHOOK_SHOP?.trim() ?? "";
  const token = process.env[sourceSettings[source]] ?? "";
  const receiptKey = process.env.FASTRR_WEBHOOK_RECEIPT_KEY ?? "";
  const otherSource = source === "REAL_TIME" ? "ABANDON_CART" : "REAL_TIME";
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop) ||
    !secretFormat.test(token) || !secretFormat.test(receiptKey) ||
    token === receiptKey || receiptKey === process.env[sourceSettings[otherSource]] ||
    token === process.env[sourceSettings[otherSource]]
  ) return errorResponse("Not found", 404);

  const submittedToken = request.headers.get(tokenHeader) ?? "";
  if (!secretFormat.test(submittedToken) || !timingSafeEqual(Buffer.from(token), Buffer.from(submittedToken))) {
    return errorResponse("Unauthorized", 401);
  }

  const mediaType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") return errorResponse("Expected application/json", 415);

  const receivedAt = new Date();
  let body: Uint8Array;
  let payload: unknown;
  try {
    body = await readBody(request);
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (error) {
    return error instanceof Response ? error : errorResponse("Invalid JSON body", 400);
  }
  if (payload === null || typeof payload !== "object") return errorResponse("Expected a JSON object or array", 400);

  const key = Buffer.from(receiptKey, "hex");
  const scope = `${shop}\0${source}\0`;
  const id = createHmac("sha256", key).update("receipt\0").update(scope).update(body).digest("hex");

  const configuration = source === "ABANDON_CART" ? loadFastrrRecoveryContract() : null;
  const normalized = configuration?.status === "ready" ?
    normalizeFastrrAbandonment(payload, configuration.contract, { shop, id, receivedAt, key }) : null;
  const normalizationStatus = configuration?.status === "ready"
    ? normalized ? "CAPTURED_CHECKOUT" : "CHECKOUT_ID_OR_TIME_UNAVAILABLE"
    : configuration?.status === "invalid" ? "INVALID_CONTRACT" : null;
  const receiptUpdate = {
    where: { id },
    create: {
      id,
      shop,
      source,
      shapeJson: receiptShape(payload, key, scope),
      payloadBytes: body.byteLength,
      firstReceivedAt: receivedAt,
      lastReceivedAt: receivedAt,
      normalizationStatus,
    },
    update: {
      deliveries: { increment: 1 }, lastReceivedAt: new Date(),
      ...(normalizationStatus ? { normalizationStatus } : {}),
    },
    select: { id: true },
  };

  try {
    if (normalized) {
      await saveFastrrRecoveryPreview(receiptUpdate, normalized);
    } else {
      await prisma.fastrrWebhookReceipt.upsert(receiptUpdate);
    }
  } catch {
    return errorResponse("Receipt storage unavailable", 503);
  }
  return Response.json({ received: true }, { headers: { "cache-control": "no-store" } });
}
