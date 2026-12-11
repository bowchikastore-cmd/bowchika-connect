import type { LoaderFunctionArgs } from "react-router";
import { timingSafeEqual } from "node:crypto";
import prisma from "../db.server";
import { describeKnownFastrrFields } from "../fastrr-contract-inspection.server";

const hexSecret = /^[0-9a-f]{64}$/;
const headers = { "cache-control": "private, no-store" };

export async function loader({ request }: LoaderFunctionArgs) {
  const operatorToken = process.env.FASTRR_ABANDON_CONTRACT_INSPECTION_TOKEN ?? "";
  const receiptKey = process.env.FASTRR_WEBHOOK_RECEIPT_KEY ?? "";
  const shop = process.env.FASTRR_WEBHOOK_SHOP?.trim();
  const expires = Date.parse(process.env.FASTRR_ABANDON_CONTRACT_INSPECTION_UNTIL ?? "");
  const remaining = expires - Date.now();
  if (!(remaining > 0 && remaining <= 60 * 60_000) || !shop || !hexSecret.test(operatorToken) || !hexSecret.test(receiptKey) ||
    operatorToken === receiptKey || operatorToken === process.env.FASTRR_ABANDON_CART_WEBHOOK_TOKEN ||
    operatorToken === process.env.FASTRR_REAL_TIME_WEBHOOK_TOKEN) {
    return new Response("Not found", { status: 404, headers });
  }
  const token = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (!token || !timingSafeEqual(Buffer.from(token), Buffer.from(operatorToken))) {
    return new Response("Unauthorized", { status: 401, headers });
  }
  const rawSize = new URL(request.url).searchParams.get("bytes");
  const payloadBytes = rawSize === null ? undefined : Number(rawSize);
  if (payloadBytes !== undefined && (!Number.isInteger(payloadBytes) || payloadBytes < 1 || payloadBytes > 128 * 1024)) {
    return new Response("Invalid payload size", { status: 400, headers });
  }
  const receipt = await prisma.fastrrWebhookReceipt.findFirst({
    where: { shop, source: "ABANDON_CART", payloadBytes },
    orderBy: [{ lastReceivedAt: "desc" }, { id: "desc" }],
    select: { shapeJson: true, payloadBytes: true, firstReceivedAt: true },
  });
  if (!receipt) return new Response("Receipt unavailable", { status: 404, headers });
  return Response.json({
    bytes: receipt.payloadBytes,
    receivedAt: receipt.firstReceivedAt,
    shape: describeKnownFastrrFields(receipt.shapeJson, shop, receiptKey),
  }, { headers });
}
