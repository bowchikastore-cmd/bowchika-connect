import { devShop, ownerPayload, ownerTestEnabled, requestKey } from "./dev-utility.server";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  getWhatsAppStatusTransition,
  normalizeE164Phone,
} from "./whatsapp-shared";

export type WhatsAppConfig = {
  phoneNumberId: string;
  accessToken: string;
  apiVersion: string;
};

export class WhatsAppConfigurationError extends Error {}

export class WhatsAppApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: number,
    readonly providerError?: string,
    readonly explicitlyRejected = false,
  ) {
    super("WhatsApp API request failed");
  }
}

export class WhatsAppDemoConversationError extends Error {}

const requiredEnvironment = (key: string) => process.env[key]?.trim();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const getWhatsAppPhoneNumberId = () =>
  requiredEnvironment("WHATSAPP_PHONE_NUMBER_ID");

export const getWhatsAppConfig = (): WhatsAppConfig => {
  const phoneNumberId = getWhatsAppPhoneNumberId();
  const accessToken = requiredEnvironment("WHATSAPP_ACCESS_TOKEN");
  const apiVersion = requiredEnvironment("META_GRAPH_API_VERSION") || "v23.0";

  if (!phoneNumberId || !accessToken) {
    throw new WhatsAppConfigurationError(
      "WhatsApp phone number credentials are not configured on the server.",
    );
  }
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new WhatsAppConfigurationError(
      "The Meta Graph API version is invalid.",
    );
  }

  return { phoneNumberId, accessToken, apiVersion };
};

export const getConfiguredWhatsAppShop = () =>
  requiredEnvironment("WHATSAPP_SHOP_DOMAIN")?.toLowerCase();

export const getWhatsAppBusinessAccountId = () =>
  requiredEnvironment("WHATSAPP_BUSINESS_ACCOUNT_ID");

export const getWhatsAppWebhookVerifyToken = () =>
  requiredEnvironment("WHATSAPP_WEBHOOK_VERIFY_TOKEN");

export const getMetaAppSecret = () => requiredEnvironment("META_APP_SECRET");

export const getWhatsAppTestRecipient = () => {
  const raw = requiredEnvironment("WHATSAPP_TEST_RECIPIENT_PHONE");
  return raw ? normalizeE164Phone(raw) : null;
};

export const isWhatsAppTestSendingEnabled = () =>
  requiredEnvironment("WHATSAPP_TEST_SENDING_ENABLED") === "true";

export const isWhatsAppInboxSendingEnabled = () =>
  requiredEnvironment("WHATSAPP_INBOX_SENDING_ENABLED") === "true";

export const isWhatsAppCampaignSendingEnabled = () =>
  requiredEnvironment("WHATSAPP_CAMPAIGN_SENDING_ENABLED") === "true";

// Database switches are shop-scoped and persist across deployments. Environment
// values are defaults; WHATSAPP_EMERGENCY_STOP is a separate global kill switch.
export const getWhatsAppDeliverySettings = async (database: PrismaClient, shop: string) => {
  const stored = await database.whatsAppDeliverySettings.findUnique({ where: { shop } });
  const configured = getConfiguredWhatsAppShop() === shop.toLowerCase();
  const emergencyStopped = process.env.WHATSAPP_EMERGENCY_STOP === "true";
  const senderEngine = stored?.senderEngine ?? "render";
  const activeEngine = process.env.BOWCHIKA_SENDER_ENGINE ?? "render";
  const engineMatches = ["render", "cloudflare"].includes(activeEngine) && activeEngine === senderEngine;
  const master = !process.env.BOWCHIKA_DEV_SHOP && configured && engineMatches && !emergencyStopped && (stored?.masterEnabled ?? true);
  return {
    configured,
    emergencyStopped,
    engineMatches,
    senderEngine,
    master,
    campaign: master && (stored?.campaignEnabled ?? isWhatsAppCampaignSendingEnabled()),
    inbox: master && (stored?.inboxEnabled ?? isWhatsAppInboxSendingEnabled()),
    automation: master && (stored?.automationEnabled ?? false),
    automationPreference: stored?.automationEnabled ?? false,
    automationOwnerOnly: stored?.automationOwnerOnly ?? true,
    automationOwnerLast4: stored?.automationOwnerPhone ? stored.automationOwnerPhone.slice(-4) : null,
    campaignPreference: stored?.campaignEnabled ?? isWhatsAppCampaignSendingEnabled(),
    inboxPreference: stored?.inboxEnabled ?? isWhatsAppInboxSendingEnabled(),
    masterPreference: stored?.masterEnabled ?? true,
    lastWorkerAt: stored?.lastWorkerAt ?? null,
    lastWorkerResult: stored?.lastWorkerResult ?? null,
  };
};

export const formatWhatsAppProviderError = (value: unknown): string | null => {
  if (!isRecord(value)) return null;
  const data = isRecord(value.error_data) ? value.error_data : null;
  const parts = [
    typeof value.code === "number" ? "Meta " + value.code : null,
    typeof value.error_subcode === "number" ? "subcode " + value.error_subcode : null,
    typeof value.title === "string" ? value.title : typeof value.error_user_title === "string" ? value.error_user_title : null,
    typeof value.message === "string" ? value.message : null,
    typeof data?.details === "string" ? data.details : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? [...new Set(parts)].join(" | ").slice(0, 2000) : null;
};

// Retry only explicit Meta throttling rejections, never ambiguous transport/5xx
// outcomes, recipient policy restrictions or post-acceptance delivery failures.
export const uncertainSend = (error:unknown) =>
  !(error instanceof WhatsAppApiError && error.explicitlyRejected && error.status>=400 && error.status<500);

export const isRetryableWhatsAppRejection = (error: unknown) =>
  error instanceof WhatsAppApiError && error.explicitlyRejected &&
  error.status >= 400 && error.status < 500 &&
  [4, 17, 130429, 131056, 80008].includes(error.code ?? -1);

export const createPendingWhatsAppConversationMessage = async (
  database: PrismaClient,
  input: {
    shop: string;
    phoneNumber: string;
    conversationId?: string;
    clientRequestId: string;
    type: "TEXT" | "TEMPLATE";
    text: string;
  },
) =>
  database.$transaction(async (transaction) => {
    const conversation = input.conversationId
      ? await transaction.whatsAppConversation.findFirst({
          where: { id: input.conversationId, shop: input.shop },
        })
      : await transaction.whatsAppConversation.upsert({
          where: {
            shop_phoneNumber: {
              shop: input.shop,
              phoneNumber: input.phoneNumber,
            },
          },
          create: {
            shop: input.shop,
            phoneNumber: input.phoneNumber,
            isDemo: false,
          },
          update: {},
        });
    if (!conversation) throw new Error("WhatsApp conversation not found for this shop.");
    if (conversation.isDemo) {
      throw new WhatsAppDemoConversationError(
        "Sample conversations cannot be used for live WhatsApp sends.",
      );
    }

    const message = await transaction.whatsAppMessage.create({
      data: {
        conversationId: conversation.id,
        shop: input.shop,
        direction: "OUTBOUND",
        type: input.type,
        text: input.text,
        status: "PENDING",
        clientRequestId: input.clientRequestId,
      },
      select: { id: true },
    });
    await transaction.whatsAppConversation.update({
      where: { id: conversation.id, shop: input.shop },
      data: { lastMessageAt: new Date() },
    });
    return { conversationId: conversation.id, messageId: message.id };
  });

export const isWhatsAppWebhookConfigurationComplete = () =>
  Boolean(
    /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(
      getConfiguredWhatsAppShop() ?? "",
    ) &&
      /^\d{5,30}$/.test(getWhatsAppPhoneNumberId() ?? "") &&
      /^\d{5,30}$/.test(getWhatsAppBusinessAccountId() ?? "") &&
      requiredEnvironment("WHATSAPP_ACCESS_TOKEN") &&
      getMetaAppSecret() &&
      getWhatsAppWebhookVerifyToken(),
  );

export const sendWhatsAppApiRequest = async (
  config: WhatsAppConfig,
  payload: Record<string, unknown>,
) => {
  if (process.env.BOWCHIKA_DEV_SHOP || process.env.SHOPIFY_APP_URL === "https://bowchika-connect-dev.bowchika-global.workers.dev") {
    const phone = getWhatsAppTestRecipient();
    if (!phone || !ownerTestEnabled(phone) || JSON.stringify(payload) !== JSON.stringify(ownerPayload(phone))) {
      throw new WhatsAppConfigurationError("Dev recipient or template blocked");
    }
  }
  let response: Response;
  try {
    response = await fetch(
      `https://graph.facebook.com/${config.apiVersion}/${encodeURIComponent(config.phoneNumberId)}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch {
    throw new WhatsAppApiError(0);
  }

  const body: unknown = await response.json().catch(() => null);
  const providerError =
    isRecord(body) && isRecord(body.error) ? body.error : null;
  const providerCode =
    typeof providerError?.code === "number" ? providerError.code : undefined;
  if (!response.ok || providerError) {
    throw new WhatsAppApiError(response.status, providerCode, formatWhatsAppProviderError(providerError) ?? undefined, Boolean(providerError));
  }
  const messages =
    isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
  const firstMessage = messages[0];
  const messageId =
    isRecord(firstMessage) && typeof firstMessage.id === "string"
      ? firstMessage.id
      : null;
  if (!messageId) throw new WhatsAppApiError(response.status);
  return messageId;
};

export const recordWhatsAppMessageAccepted = async (
  transaction: Prisma.TransactionClient,
  message: {
    id: string;
    conversationId: string;
    shop: string;
    whatsappMessageId: string;
  },
) => {
  const updated = await transaction.whatsAppMessage.updateMany({
    where: { id: message.id, shop: message.shop },
    data: { status: "SENT", whatsappMessageId: message.whatsappMessageId },
  });
  if (updated.count !== 1) {
    throw new Error("The pending WhatsApp message could not be updated.");
  }
  const conversationUpdated = await transaction.whatsAppConversation.updateMany({
    where: { id: message.conversationId, shop: message.shop },
    data: { lastMessageAt: new Date() },
  });
  if (conversationUpdated.count !== 1) {
    throw new Error("The WhatsApp conversation could not be updated.");
  }

  const recordedStatuses = await transaction.whatsAppMessageStatusEvent.findMany({
    where: { shop: message.shop, whatsappMessageId: message.whatsappMessageId },
    orderBy: { eventAt: "asc" },
  });
  for (const recordedStatus of recordedStatuses) {
    const transition = getWhatsAppStatusTransition(
      recordedStatus.status.toLowerCase(),
    );
    if (!transition) continue;
    await transaction.whatsAppMessage.updateMany({
      where: {
        id: message.id,
        shop: message.shop,
        status: { in: [...transition.allowed] },
      },
      data: { status: transition.status, ...(transition.status === "FAILED" ? { providerError: recordedStatus.providerError } : {}) },
    });
  }
};

export const sendAndPersistWhatsAppMessage = async (
  database: PrismaClient,
  config: WhatsAppConfig,
  payload: Record<string, unknown>,
  input: {
    shop: string;
    phoneNumber: string;
    conversationId?: string;
    clientRequestId: string;
    type: "TEXT" | "TEMPLATE";
    text: string;
  },
) => {
  const pendingMessage = await createPendingWhatsAppConversationMessage(
    database,
    input,
  );
  let whatsappMessageId: string;
  try {
    whatsappMessageId = await sendWhatsAppApiRequest(config, payload);
  } catch (error) {
    await database.whatsAppMessage.updateMany({
      where: { id: pendingMessage.messageId, shop: input.shop },
      data: { status: uncertainSend(error) ? "NEEDS_REVIEW" : "FAILED", providerError: error instanceof WhatsAppApiError ? error.providerError ?? whatsAppApiErrorMessage(error) : "Unexpected send error; verify outcome before retry." },
    });
    return { pendingMessage, whatsappMessageId: null, error };
  }
  await database.$transaction((transaction) =>
    recordWhatsAppMessageAccepted(transaction, {
      id: pendingMessage.messageId,
      conversationId: pendingMessage.conversationId,
      shop: input.shop,
      whatsappMessageId,
    }),
  );
  return { pendingMessage, whatsappMessageId, error: null };
};

export const whatsAppApiErrorMessage = (error: unknown) => {
  if (error instanceof WhatsAppConfigurationError) return error.message;
  if (error instanceof WhatsAppApiError) {
    if (error.code === 190) {
      return "Meta rejected the access token. Check that it is active.";
    }
    if (error.code === 10 || error.code === 200) {
      return "Meta denied access. Check the token's WhatsApp permissions.";
    }
    if (error.code === 131047) {
      return "Meta requires an approved template because the 24-hour customer-service window has closed.";
    }
    if (error.code === 131026) {
      return "Meta could not deliver to this recipient. Verify the number and its WhatsApp eligibility.";
    }
    if (error.code === 132000 || error.code === 132001) {
      return "Meta rejected this template or its parameters. Confirm the template is approved and its body parameters match.";
    }
    if (error.code === 131049) {
      return "Meta did not deliver this marketing message under its current messaging limits.";
    }
    if (error.status === 0) {
      return "Could not reach Meta. Check the server connection and try again.";
    }
    return `Meta returned an error (HTTP ${error.status}${error.code ? `, code ${error.code}` : ""}).`;
  }
  return "The WhatsApp operation could not be completed. Please try again.";
};

export const safeStringEqual = (expected: string, actual: string) => {
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return (
    expectedBytes.length > 0 &&
    expectedBytes.length === actualBytes.length &&
    timingSafeEqual(expectedBytes, actualBytes)
  );
};

export const isValidWhatsAppWebhookSignature = (
  rawBody: string,
  signature: string | null,
) => {
  const appSecret = getMetaAppSecret();
  if (!appSecret || !signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) {
    return false;
  }
  const expected = `sha256=${createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex")}`;
  return safeStringEqual(expected.toLowerCase(), signature.toLowerCase());
};

// Queue-only Dev acceptance. The unique (shop,clientRequestId) insert occurs
// before the HTTP request. Even a timeout or a second worker cannot resend.
export async function runOwnerUtilityCheck(db: PrismaClient) {
  const phone = getWhatsAppTestRecipient();
  if (!phone || !ownerTestEnabled(phone)) return;
  const shop = devShop;
  const prior = await db.whatsAppMessage.findUnique({where:{shop_clientRequestId:{shop,clientRequestId:requestKey}},select:{id:true}});
  if (prior) return;
  const prefs = await db.whatsAppDeliverySettings.findUnique({where:{shop}});
  if (!prefs?.masterEnabled || prefs.senderEngine !== "cloudflare" ||
      prefs.campaignEnabled !== false || prefs.inboxEnabled !== false) return;
  const approved = await db.approvedWhatsAppTemplate.findFirst({where:{
    shop,category:"UTILITY",name:"confirm_email",language:"en",syncedAt:{gte:new Date(Date.now()-3600000)},
  }});
  if (!approved || await db.whatsAppContactSuppression.findFirst({where:{shop,phoneNumber:phone}})) return;
  const config=getWhatsAppConfig();
  const body=JSON.parse(approved.components).find((part:{type:string})=>part.type==="BODY");
  if (!body || typeof body.text !== "string" || !body.text.includes("{{1}}")) return;
  await sendAndPersistWhatsAppMessage(db,config,ownerPayload(phone),{
    shop,phoneNumber:phone,clientRequestId:requestKey,type:"TEMPLATE",
    text:body.text.replace("{{1}}","Shubham (Bowchika V2 test)"),
  });
}
