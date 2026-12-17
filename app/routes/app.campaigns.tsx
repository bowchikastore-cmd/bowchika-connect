import { HoldConfirmButton } from "../ui-motion";
import {indiaTime,parseSchedule,scheduleInput} from "../india-time";
import {useVisibleRefresh} from "../use-visible-refresh";
import {campaignReports} from "../campaign-report.server";
import {MessagePreview} from "../MessagePreview";
import {campaignKey,customerFields,customerValue,templateFields} from "../composer";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs, ShouldRevalidateFunction } from "react-router";
import { Form, Link, isRouteErrorResponse, useFetcher, useLoaderData, useNavigation, useRouteError } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {upsertMirrorRows} from "../mirror-sync.server";
import {persistApprovedTemplates, type ApprovedTemplateInput} from "../template-sync.server";
import { normalizeE164Phone, getWhatsAppTemplateRequirements } from "../whatsapp-shared";
import { getConfiguredWhatsAppShop, getWhatsAppDeliverySettings, getWhatsAppConfig, getWhatsAppBusinessAccountId, WhatsAppApiError, whatsAppApiErrorMessage } from "../whatsapp.server";
import { parseShopifyOrderCsv } from "../shopify-order-csv.server";
import { buildUpdatedAtSearchQuery, getIncrementalSyncSince } from "../shopify-sync.shared";

const json = (body: object, status = 200) => Response.json(body, { status });
const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
// Bound the interactive payload and sync work to a small page. Cursors remain resumable.
const AUDIENCE_PAGE_SIZE = 20;

export const shouldRevalidate: ShouldRevalidateFunction = ({ formData, actionResult, currentUrl, nextUrl, defaultShouldRevalidate }) => {
  const intent = formData?.get("intent");
  const progress = actionResult as CampaignActionData | undefined;
  // Each successful intermediate batch only changes sync progress; the action response
  // already contains it. Refresh all audience data after the last batch or any error.
  if (currentUrl.href === nextUrl.href && (intent === "sync" || intent === "sync-incremental" || intent === "sync-next") &&
      progress?.hasMore === true && progress.continuation && !progress.error) return false;
  return defaultShouldRevalidate;
};

type CampaignActionData = {
  success?: boolean | string;
  message?: string;
  error?: string;
  campaignId?: string;
  mediaUrl?: string;
  mediaAlt?: string;
  syncJobId?: string;
  syncPhase?: string;
  customersProcessed?: number;
  ordersProcessed?: number;
  ordersSkipped?: number;
  ordersUnlinked?: number;
  hasMore?: boolean;
  continuation?: string;
  importPreview?: {
    fileName: string;
    fileSize: number;
    sourceRows: number;
    orders: number;
    lineItems: number;
    duplicates: number;
    newOrders: number;
    matchedNewOrders: number;
    unmatchedNewOrders: number;
  };
  importStats?: {
    importedOrders: number;
    duplicateOrders: number;
    linkedExistingOrders: number;
    unmatchedOrders: number;
    importedLineItems: number;
  };
};
type ShopifyWhatsAppConsent = {
  state: string;
  updatedAt: string | null;
  collectedFrom: string | null;
  optInLevel: string | null;
};
type ShopifyPhoneNumber = {
  phoneNumber: string | null;
  whatsAppMarketingConsent?: ShopifyWhatsAppConsent | null;
};
type ShopifyCustomerData = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  tags?: string[];
  numberOfOrders?: number;
  defaultEmailAddress?: { emailAddress: string | null } | null;
  defaultPhoneNumber?: ShopifyPhoneNumber | null;
  amountSpent?: { amount: string; currencyCode: string } | null;
};
type ShopifyCustomerNode = ShopifyCustomerData & {
  firstName: string | null;
  lastName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  tags: string[];
  numberOfOrders: number;
};
type ShopifyOrderNode = {
  id: string;
  name: string;
  number: number | null;
  createdAt: string | null;
  processedAt: string | null;
  updatedAt: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  customer?: ShopifyCustomerData | null;
  email: string | null;
  phone: string | null;
  billingAddress?: { phone: string | null; name: string | null } | null;
  totalPriceSet?: { shopMoney?: { amount: string; currencyCode: string } | null } | null;
  lineItems?: { nodes?: Array<{
    name: string;
    quantity: number;
    sku: string | null;
    variantTitle: string | null;
    product?: {
      id: string;
      title: string;
      productType: string;
      collections?: { nodes?: Array<{ id: string; title: string }> | null } | null;
    } | null;
    variant?: { id: string; title: string } | null;
  }> | null } | null;
};
const customerQuery = `#graphql
query BowchikaCustomerMirror($after: String) {
  customers(first: 25, after: $after, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id firstName lastName createdAt updatedAt tags numberOfOrders defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt collectedFrom optInLevel } } amountSpent { amount currencyCode } }
  }
}`;
const orderQuery = `#graphql
query BowchikaOrderMirror($after: String) {
  orders(first: 10, after: $after, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes { id name number createdAt processedAt updatedAt displayFinancialStatus displayFulfillmentStatus customer { id firstName lastName updatedAt tags numberOfOrders amountSpent { amount currencyCode } defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt collectedFrom optInLevel } } } email phone billingAddress { phone name } totalPriceSet { shopMoney { amount currencyCode } } lineItems(first: 100) { nodes { name quantity sku variantTitle product { id title productType collections(first: 20) { nodes { id title } } } variant { id title } } } }
  }
}`;

const incrementalCustomerQuery = `#graphql
query BowchikaIncrementalCustomers($after: String, $query: String) {
  customers(first: 25, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id firstName lastName createdAt updatedAt tags numberOfOrders defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt collectedFrom optInLevel } } amountSpent { amount currencyCode } }
  }
}`;

const incrementalOrderQuery = `#graphql
query BowchikaIncrementalOrders($after: String, $query: String) {
  orders(first: 10, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id name number createdAt processedAt updatedAt displayFinancialStatus displayFulfillmentStatus customer { id firstName lastName updatedAt tags numberOfOrders amountSpent { amount currencyCode } defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber whatsAppMarketingConsent { state updatedAt collectedFrom optInLevel } } } email phone billingAddress { phone name } totalPriceSet { shopMoney { amount currencyCode } } lineItems(first: 100) { nodes { name quantity sku variantTitle product { id title productType collections(first: 20) { nodes { id title } } } variant { id title } } } }
  }
}`;

const syncShopifyCustomerMirrors = async (
  shop: string,
  customers: ShopifyCustomerData[],
) => {
  if (!customers.length) return;
  await prisma.$transaction(async tx => {
  const ids = customers.map((customer) => customer.id);
  const phones = [...new Set(customers
    .map((customer) => normalizeE164Phone(customer.defaultPhoneNumber?.phoneNumber ?? ""))
    .filter((phone): phone is string => Boolean(phone)))];
  const [existing, suppressions] = await Promise.all([
    tx.shopifyCustomerMirror.findMany({
      where: { shop, id: { in: ids } },
      select: { id: true, phone: true, whatsappOptOutAt: true },
    }),
    phones.length
      ? tx.whatsAppContactSuppression.findMany({
          where: { shop, phoneNumber: { in: phones } },
          select: { phoneNumber: true, lastOptOutAt: true },
        })
      : Promise.resolve([]),
  ]);
  const existingById = new Map(existing.map((customer) => [customer.id, customer]));
  const suppressionByPhone = new Map(suppressions.map((item) => [item.phoneNumber, item.lastOptOutAt]));
  const reconsentedPhones = new Map<string,Date>();
  const now = new Date();
  const writes = customers.map((customer) => {
    const rawPhone = customer.defaultPhoneNumber?.phoneNumber ?? null;
    const normalizedPhone = normalizeE164Phone(rawPhone ?? "");
    const existingCustomer = existingById.get(customer.id);
    const samePhone = Boolean(
      existingCustomer &&
      normalizeE164Phone(existingCustomer.phone ?? "") === normalizedPhone,
    );
    const suppressionAt = normalizedPhone ? suppressionByPhone.get(normalizedPhone) ?? null : null;
    const customerOptOutAt = samePhone ? existingCustomer?.whatsappOptOutAt ?? null : null;
    const localOptOutAt = customerOptOutAt && suppressionAt
      ? (customerOptOutAt > suppressionAt ? customerOptOutAt : suppressionAt)
      : customerOptOutAt ?? suppressionAt;
    const nativeConsent = customer.defaultPhoneNumber?.whatsAppMarketingConsent;
    const consentState = nativeConsent?.state ?? "NEVER_SUBSCRIBED";
    const consentUpdatedAt = nativeConsent?.updatedAt ? new Date(nativeConsent.updatedAt) : null;
    const reconsented = Boolean(
      consentState === "SUBSCRIBED" &&
      consentUpdatedAt &&
      localOptOutAt &&
      consentUpdatedAt.getTime() > localOptOutAt.getTime(),
    );
    if (reconsented && normalizedPhone && consentUpdatedAt) reconsentedPhones.set(normalizedPhone,consentUpdatedAt);
    const fields = {
      firstName: customer.firstName ?? null,
      lastName: customer.lastName ?? null,
      email: customer.defaultEmailAddress?.emailAddress ?? null,
      phone: rawPhone,
      numberOfOrders: Number(customer.numberOfOrders ?? 0),
      amountSpent: Number(customer.amountSpent?.amount ?? 0),
      currencyCode: customer.amountSpent?.currencyCode ?? "INR",
      tagsJson: JSON.stringify(customer.tags ?? []),
      createdAtShopify: customer.createdAt ? new Date(customer.createdAt) : undefined,
      updatedAtShopify: customer.updatedAt ? new Date(customer.updatedAt) : null,
      whatsappConsentState: consentState,
      whatsappConsentUpdatedAt: consentUpdatedAt,
      whatsappConsentCollectedFrom: nativeConsent?.collectedFrom ?? null,
      whatsappConsentOptInLevel: nativeConsent?.optInLevel ?? null,
      whatsappOptOutAt: reconsented ? null : localOptOutAt,
      whatsappOptIn: consentState === "SUBSCRIBED" && (!localOptOutAt || reconsented),
      syncedAt: now,
    };
    return { id: customer.id, shop, ...fields };
  });
  await upsertMirrorRows(tx,"ShopifyCustomerMirror",writes);
  if (reconsentedPhones.size) {
    // A more recent STOP event must never be erased by a replayed Shopify page.
    await tx.whatsAppContactSuppression.deleteMany({where:{shop,OR:[...reconsentedPhones].map(([phoneNumber,consentAt])=>({phoneNumber,lastOptOutAt:{lt:consentAt}}))}});
  }
  },{isolationLevel:"Serializable",maxWait:10000,timeout:30000});
};

const buildAudienceWhere = (shop: string, filters: {
  search: string;
  orderedOnly: boolean;
  minOrders: number | null;
  maxOrders: number | null;
  minSpend: number | null;
  lastOrderDays: number | null;
  productQuery: string;
  collectionQuery: string;
}) => {
  const and: Record<string, unknown>[] = [];
  if (filters.productQuery || filters.collectionQuery || filters.lastOrderDays !== null) {
    const orderAnd: Record<string, unknown>[] = [];
    if (filters.productQuery) orderAnd.push({ lineItemsSearch: { contains: filters.productQuery.toLowerCase() } });
    if (filters.collectionQuery) orderAnd.push({ lineItemsSearch: { contains: filters.collectionQuery.toLowerCase() } });
    if (filters.lastOrderDays !== null) {
      orderAnd.push({ processedAt: { gte: new Date(Date.now() - filters.lastOrderDays * 86400000) } });
    }
    and.push({ orders: { some: { AND: orderAnd } } });
  }
  const minimumOrders = filters.orderedOnly
    ? Math.max(1, filters.minOrders ?? 0)
    : filters.minOrders;
  const orderCountFilter = minimumOrders !== null || filters.maxOrders !== null
    ? {
        numberOfOrders: {
          ...(minimumOrders !== null ? { gte: minimumOrders } : {}),
          ...(filters.maxOrders !== null ? { lte: filters.maxOrders } : {}),
        },
      }
    : {};
  return {
    shop,
    ...orderCountFilter,
    ...(filters.minSpend !== null ? { amountSpent: { gte: filters.minSpend } } : {}),
    ...(and.length ? { AND: and } : {}),
  };
};

const parseAudienceFilters = (read: (key: string) => string) => {
  const positiveInteger = (raw: string) => raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const nonNegativeAmount = (raw: string) => raw && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : null;
  const days = positiveInteger(read("lastOrderDays"));
  return {
    search: read("q").slice(0, 120),
    orderedOnly: read("orderedOnly") !== "false" && read("ordered") !== "false",
    minOrders: positiveInteger(read("minOrders")),
    maxOrders: positiveInteger(read("maxOrders")),
    minSpend: nonNegativeAmount(read("minSpend")),
    lastOrderDays: days !== null && [30, 60, 90, 180, 365].includes(days) ? days : null,
    productQuery: read("productQuery").slice(0, 120),
    collectionQuery: read("collectionQuery").slice(0, 120),
  };
};


type AudienceAutocompleteType = "customer" | "product" | "collection";
type AudienceAutocompleteSuggestion = {
  value: string;
  label: string;
  detail?: string;
};
type AudienceAutocompleteResponse = {
  term: string;
  suggestions: AudienceAutocompleteSuggestion[];
};

const findCustomerSearchMatches = (shop: string, rawSearch: string) => {
  const term = rawSearch.trim().toLowerCase();
  const pattern = `%${term.replace(/[!%_]/g,"!$&")}%`;
  return prisma.$queryRaw<Array<{ id: string }>>`
    SELECT c."id" AS "id"
    FROM "ShopifyCustomerMirror" AS c
    WHERE c."shop" = ${shop}
      AND (
        LOWER(COALESCE(c."firstName", '')) LIKE ${pattern} ESCAPE '!'
        OR LOWER(COALESCE(c."lastName", '')) LIKE ${pattern} ESCAPE '!'
        OR LOWER(COALESCE(c."firstName", '') || ' ' || COALESCE(c."lastName", '')) LIKE ${pattern} ESCAPE '!'
        OR LOWER(COALESCE(c."email", '')) LIKE ${pattern} ESCAPE '!'
        OR LOWER(COALESCE(c."phone", '')) LIKE ${pattern} ESCAPE '!'
        OR EXISTS (
          SELECT 1
          FROM "ShopifyOrderMirror" AS o
          WHERE o."shop" = c."shop"
            AND o."customerId" = c."id"
            AND LOWER(COALESCE(o."orderName", '')) LIKE ${pattern} ESCAPE '!'
        )
      )
  `;
};

const loadAudienceAutocomplete = async (
  shop: string,
  type: AudienceAutocompleteType,
  rawTerm: string,
): Promise<AudienceAutocompleteResponse> => {
  const term = rawTerm.trim().slice(0, 80).toLowerCase();
  if (term.length < 2) return { term, suggestions: [] };

  if (type === "customer") {
    const prefix = `${term}%`;
    const rows = await prisma.$queryRaw<Array<{
      id: string;
      firstName: string | null;
      lastName: string | null;
      email: string | null;
      phone: string | null;
    }>>`
      SELECT c."id" AS "id",
             c."firstName" AS "firstName",
             c."lastName" AS "lastName",
             c."email" AS "email",
             c."phone" AS "phone"
      FROM "ShopifyCustomerMirror" AS c
      WHERE c."shop" = ${shop}
        AND (
          LOWER(COALESCE(c."firstName", '')) LIKE ${prefix}
          OR LOWER(COALESCE(c."lastName", '')) LIKE ${prefix}
          OR LOWER(COALESCE(c."firstName", '') || ' ' || COALESCE(c."lastName", '')) LIKE ${prefix}
          OR LOWER(COALESCE(c."email", '')) LIKE ${prefix}
          OR LOWER(COALESCE(c."phone", '')) LIKE ${prefix}
        )
      ORDER BY LOWER(COALESCE(c."firstName", '')) ASC,
               LOWER(COALESCE(c."lastName", '')) ASC,
               c."id" ASC
      LIMIT 8
    `;
    return {
      term,
      suggestions: rows.map((customer) => {
        const name = [customer.firstName, customer.lastName].filter(Boolean).join(" ");
        const label = name || customer.email || customer.phone || "Unnamed customer";
        const detail = [customer.email, customer.phone].filter(Boolean).join(" · ");
        return { value: label, label, ...(detail ? { detail } : {}) };
      }),
    };
  }

  const orders = await prisma.shopifyOrderMirror.findMany({
    where: { shop, lineItemsSearch: { contains: term } },
    orderBy: [{ processedAt: "desc" }, { syncedAt: "desc" }],
    take: 250,
    select: { lineItemsJson: true },
  });
  const unique = new Map<string, AudienceAutocompleteSuggestion>();
  for (const order of orders) {
    let lineItems: unknown;
    try {
      lineItems = JSON.parse(order.lineItemsJson || "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(lineItems)) continue;
    for (const rawItem of lineItems) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const product = item.product && typeof item.product === "object"
        ? item.product as Record<string, unknown>
        : {};
      const addSuggestion = (rawValue: unknown, detail?: string) => {
        if (typeof rawValue !== "string") return;
        const value = rawValue.trim();
        if (!value || !value.toLowerCase().includes(term)) return;
        const key = value.toLowerCase();
        if (!unique.has(key)) unique.set(key, { value, label: value, ...(detail ? { detail } : {}) });
      };

      if (type === "product") {
        addSuggestion(product.title);
        addSuggestion(item.name);
      } else {
        const collections = product.collections;
        const collectionRows = Array.isArray(collections)
          ? collections
          : collections && typeof collections === "object" &&
              Array.isArray((collections as Record<string, unknown>).nodes)
            ? (collections as { nodes: unknown[] }).nodes
            : [];
        for (const rawCollection of collectionRows) {
          if (!rawCollection || typeof rawCollection !== "object") continue;
          addSuggestion((rawCollection as Record<string, unknown>).title);
        }
      }
      if (unique.size >= 8) break;
    }
    if (unique.size >= 8) break;
  }
  return { term, suggestions: [...unique.values()].slice(0, 8) };
};

async function audienceWhereFor(shop:string,filters:ReturnType<typeof parseAudienceFilters>){
  const searchMatches = filters.search
    ? await findCustomerSearchMatches(shop, filters.search)
    : null;
  return {
    ...buildAudienceWhere(shop, { ...filters, search: "" }),
    ...(searchMatches !== null ? { id: { in: searchMatches.map((match) => match.id) } } : {}),
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const autocompleteType = url.searchParams.get("autocomplete");
  if (autocompleteType === "customer" || autocompleteType === "product" || autocompleteType === "collection") {
    const term = url.searchParams.get("term") ?? "";
    return json(await loadAudienceAutocomplete(session.shop, autocompleteType, term));
  }
  const filters = parseAudienceFilters((key) => url.searchParams.get(key) ?? "");
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const customerWhere = await audienceWhereFor(session.shop,filters);
  const [templates, customers, customerCount, eligibleCount, orderCount, campaigns, syncJob] = await Promise.all([
    prisma.approvedWhatsAppTemplate.findMany({ where: { shop: session.shop }, orderBy: [{name:"asc"},{language:"asc"}] }),
    prisma.shopifyCustomerMirror.findMany({
      where: customerWhere,
      orderBy: [{ updatedAtShopify: "desc" }, { lastName: "asc" }, { id: "asc" }],
      take: AUDIENCE_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id:true, firstName:true, lastName:true, email:true, phone:true, numberOfOrders:true, amountSpent:true, currencyCode:true, whatsappOptIn:true, whatsappConsentState:true, whatsappConsentUpdatedAt:true, whatsappOptOutAt:true,
        orders: { orderBy: [{processedAt:"desc"},{createdAtShopify:"desc"}], take: 1,
          select: { orderName:true, processedAt:true, createdAtShopify:true, totalPrice:true, currencyCode:true, lineItemsJson:true } } },
    }),
    prisma.shopifyCustomerMirror.count({ where: customerWhere }),
    prisma.shopifyCustomerMirror.count({ where: { ...customerWhere, whatsappOptIn: true } }),
    prisma.shopifyOrderMirror.count({ where: { shop: session.shop } }),
    prisma.whatsAppCampaign.findMany({ where: { shop: session.shop }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.shopifySyncJob.findUnique({ where: { id: session.shop } }),
  ]);
  const reports=await campaignReports(session.shop,campaigns.map(c=>c.id));
  return {
    filters,
    search: filters.search,
    orderedOnly: filters.orderedOnly,
    nextCursor: customers.length === AUDIENCE_PAGE_SIZE ? customers[customers.length - 1]?.id ?? null : null,
    customerCount,
    eligibleCount,
    templates: templates.map(t => ({id:t.id,name:t.name,language:t.language,category:t.category,components:t.components})),
    customers: customers.map(({orders, ...customer}) => ({...customer,latestOrder:orders[0]??null})),
    orderCount,
    campaigns: campaigns.map(c => ({
      id:c.id,name:c.name,status:c.status,audienceCount:c.audienceCount,scheduledAt:c.scheduledAt,
      templateId:c.templateId,templateName:c.templateName,templateLanguage:c.templateLanguage,
      templateComponents:c.templateComponents,variableMappingJson:c.variableMappingJson,
      audienceCriteriaJson:c.audienceCriteriaJson,mediaUrl:c.mediaUrl,
      ...reports.get(c.id)!
    })),
    syncJob,
    devLocked:Boolean(process.env.BOWCHIKA_DEV_SHOP),
    campaignSendingEnabled: (await getWhatsAppDeliverySettings(prisma, session.shop)).campaign,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const data = await request.formData();
  const intent = field(data, "intent");
  if (intent === "sync-templates") {
    if (getConfiguredWhatsAppShop() !== session.shop) {
      return json({ error: "WhatsApp is not configured for this shop." }, 403);
    }
    let stage = "configuration";
    try {
      const config = getWhatsAppConfig();
      const waba = getWhatsAppBusinessAccountId();
      if (!waba || !/^\d{5,30}$/.test(waba)) {
        return json({ error: "Configure the WhatsApp Business Account ID on the server." }, 400);
      }
      const approved = new Map<string, ApprovedTemplateInput>();
      stage = "fetch";
      let after: string | undefined;
      const seen = new Set<string>();
      do {
        stage = "fetch";
        const url = new URL("https://graph.facebook.com/" + config.apiVersion + "/" + waba + "/message_templates");
        url.searchParams.set("fields", "id,name,language,category,status,components");
        url.searchParams.set("limit", "100");
        if (after) url.searchParams.set("after", after);
        const response = await fetch(url, {
          headers: { Authorization: "Bearer " + config.accessToken },
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        }).catch(() => { throw new WhatsAppApiError(0); });
        const page = await response.json() as {
          data?: Array<{ id?: string; name?: string; language?: string; category?: string; status?: string; components?: unknown }>;
          error?: { code?: number };
          paging?: { next?: string; cursors?: { after?: string } };
        };
        if (!response.ok || page.error) throw new WhatsAppApiError(response.status, page.error?.code);
        stage = "validate";
        if (!Array.isArray(page.data)) throw new Error("Invalid template response");
        for (const item of page.data) {
          if (item.status !== "APPROVED") continue;
          if (!item.id || !item.name || !item.language || !item.category || !Array.isArray(item.components)) {
            throw new Error("Incomplete approved template response");
          }
          approved.set(item.id, { metaTemplateId: item.id, name: item.name, language: item.language, category: item.category, components: JSON.stringify(item.components) });
        }
        after = page.paging?.next ? page.paging.cursors?.after : undefined;
        if (page.paging?.next && (!after || seen.has(after))) throw new Error("Invalid template pagination");
        if (after) seen.add(after);
        if (seen.size > 25) throw new Error("Template pagination exceeded safe limit");
      } while (after);
      stage = "persist";
      await persistApprovedTemplates(prisma, session.shop, [...approved.values()]);
      return json({ message: "Template sync complete: " + approved.size + " approved WhatsApp templates imported or refreshed." });
    } catch (error) {
      // Only safe phase and error codes; never log provider responses or credentials.
      const code = error && typeof error === "object" && "code" in error
        ? String(error.code).match(/^(?:P[0-9]{4}|[0-9]{1,8})$/)?.[0] : undefined;
      console.warn("connect.templates.sync_failed", stage, code ?? "unknown",
        error instanceof WhatsAppApiError ? error.status : "");
      const detail = stage === "persist" ? "Template database refresh failed. Existing templates were retained."
        : stage === "validate" ? "Meta returned incomplete template data. Existing templates were retained."
        : whatsAppApiErrorMessage(error);
      return json({ error: detail }, 502);
    }
  }
  if (intent === "resolve-image-file") {
    const fileId = field(data, "fileId");
    if (!/^gid:\/\/shopify\/MediaImage\/\d+$/.test(fileId)) {
      return json({ error: "Choose an image from Shopify Files." }, 400);
    }
    try {
      const response = await admin.graphql(
        `#graphql
          query BowchikaCampaignMediaImage($id: ID!) {
            node(id: $id) {
              ... on MediaImage { id alt image { url } }
            }
          }`,
        { variables: { id: fileId }, signal: AbortSignal.timeout(15_000) },
      );
      const result = await response.json() as {
        errors?: unknown[];
        data?: { node?: { id?: string; alt?: string | null; image?: { url?: string } | null } | null };
      };
      const url = result.data?.node?.image?.url;
      if (result.errors?.length || !url || !url.startsWith("https://")) {
        return json({ error: "Shopify could not resolve this image. Choose another file." }, 400);
      }
      return json({ mediaUrl: url, mediaAlt: result.data?.node?.alt ?? "" });
    } catch {
      return json({ error: "Could not read the selected Shopify file. Try another image." }, 502);
    }
  }

  if (intent === "preview-csv" || intent === "import-csv") {
    const file = data.get("csvFile");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".csv")) {
      return json({ error: "Choose a Shopify orders export CSV file." }, 400);
    }
    if (file.size <= 0 || file.size > 10 * 1024 * 1024) {
      return json({ error: "CSV file must be between 1 byte and 10 MB." }, 400);
    }

    let parsed;
    try {
      parsed = parseShopifyOrderCsv(await file.text());
    } catch (error) {
      return json({
        error: error instanceof Error ? error.message : "The Shopify CSV could not be parsed.",
      }, 400);
    }

    const customers = await prisma.shopifyCustomerMirror.findMany({
      where: { shop: session.shop },
      select: { id: true, email: true, phone: true },
    });
    const emailIndex = new Map<string, Set<string>>();
    const phoneIndex = new Map<string, Set<string>>();
    const addIndex = (index: Map<string, Set<string>>, key: string | null, id: string) => {
      if (!key) return;
      const ids = index.get(key) ?? new Set<string>();
      ids.add(id);
      index.set(key, ids);
    };
    for (const customer of customers) {
      const email = customer.email?.trim().toLowerCase() || null;
      const rawPhone = customer.phone?.trim() ?? "";
      const phone = rawPhone.startsWith("+") ? normalizeE164Phone(rawPhone) : null;
      addIndex(emailIndex, email, customer.id);
      addIndex(phoneIndex, phone, customer.id);
    }
    const uniqueId = (ids?: Set<string>) => ids?.size === 1 ? [...ids][0] : null;
    const matchedCustomerIds = new Map<string, string>();
    for (const order of parsed.orders) {
      const email = order.customerEmail?.trim().toLowerCase() || null;
      const rawPhone = order.customerPhone?.trim() ?? "";
      const phone = rawPhone.startsWith("+") ? normalizeE164Phone(rawPhone) : null;
      const emailIds = email ? emailIndex.get(email) : undefined;
      const phoneIds = phone ? phoneIndex.get(phone) : undefined;
      const emailId = uniqueId(emailIds);
      const phoneId = uniqueId(phoneIds);
      let customerId: string | null = null;
      if (emailId && phoneId) {
        customerId = emailId === phoneId ? emailId : null;
      } else if (emailId && (!phoneIds || phoneIds.has(emailId))) {
        customerId = emailId;
      } else if (phoneId && (!emailIds || emailIds.has(phoneId))) {
        customerId = phoneId;
      }
      if (customerId) matchedCustomerIds.set(order.id, customerId);
    }

    const existing = await prisma.shopifyOrderMirror.findMany({
      where: { shop: session.shop, id: { in: parsed.orders.map((order) => order.id) } },
      select: { id: true, customerId: true },
    });
    const existingById = new Map(existing.map((order) => [order.id, order]));
    const newOrders = parsed.orders.filter((order) => !existingById.has(order.id));
    const matchedNewOrders = newOrders.filter((order) => matchedCustomerIds.has(order.id)).length;
    const unmatchedNewOrders = newOrders.length - matchedNewOrders;

    if (intent === "preview-csv") {
      return json({
        importPreview: {
          fileName: file.name,
          fileSize: file.size,
          sourceRows: parsed.sourceRows,
          orders: parsed.orders.length,
          lineItems: parsed.lineItems,
          duplicates: existing.length,
          newOrders: newOrders.length,
          matchedNewOrders,
          unmatchedNewOrders,
        },
      });
    }

    const importedAt = new Date();
    const writes = newOrders.map((order) => {
      const customerId = matchedCustomerIds.get(order.id) ?? null;
      const fields = {
        shop: session.shop,
        customerId,
        customerEmail: order.customerEmail,
        customerPhone: order.customerPhone,
        customerName: order.customerName,
        csvImportedAt: importedAt,
        orderName: order.orderName,
        orderNumber: order.orderNumber,
        processedAt: order.processedAt,
        createdAtShopify: order.createdAtShopify,
        totalPrice: order.totalPrice,
        currencyCode: order.currencyCode,
        financialStatus: order.financialStatus,
        fulfillmentStatus: order.fulfillmentStatus,
        lineItemsJson: JSON.stringify(order.lineItems),
        lineItemsSearch: JSON.stringify(order.lineItems).toLowerCase(),
        syncedAt: importedAt,
      };
      return prisma.shopifyOrderMirror.upsert({
        where: { id: order.id },
        create: { id: order.id, ...fields },
        update: {},
      });
    });
    const linksToResolve = existing.flatMap((order) => {
      const customerId = matchedCustomerIds.get(order.id);
      return !order.customerId && customerId
        ? [prisma.shopifyOrderMirror.updateMany({
            where: { id: order.id, shop: session.shop, customerId: null },
            data: { customerId, csvImportedAt: importedAt },
          })]
        : [];
    });
    if (writes.length || linksToResolve.length) {
      await prisma.$transaction([...writes, ...linksToResolve]);
    }
    return json({
      success: `Historical import finished: ${newOrders.length.toLocaleString("en-IN")} new orders imported; ${existing.length.toLocaleString("en-IN")} already existed and were kept; ${unmatchedNewOrders.toLocaleString("en-IN")} new orders need customer matching.`,
      importStats: {
        importedOrders: newOrders.length,
        duplicateOrders: existing.length,
        linkedExistingOrders: linksToResolve.length,
        unmatchedOrders: unmatchedNewOrders,
        importedLineItems: newOrders.reduce((total, order) => total + order.lineItems.length, 0),
      },
    });
  }

  if (intent === "sync" || intent === "sync-incremental" || intent === "sync-next") {
    const shop = session.shop;
    let job = await prisma.shopifySyncJob.findUnique({ where: { id: shop } });

    if (intent === "sync-incremental") {
      if (!job || job.status !== "COMPLETED" || !job.completedAt) {
        return json({ error: "Complete the initial full Shopify sync before starting incremental sync." }, 409);
      }
      const incrementalSince = getIncrementalSyncSince(job.completedAt);
      job = await prisma.shopifySyncJob.update({
        where: { id: shop },
        data: {
          mode: "INCREMENTAL",
          incrementalSince,
          status: "RUNNING",
          phase: "CUSTOMERS_INCREMENTAL",
          customerCursor: null,
          orderCursor: null,
          customersProcessed: 0,
          ordersProcessed: 0,
          ordersSkipped: 0,
          ordersUnlinked: 0,
          customerPages: 0,
          orderPages: 0,
          lastError: null,
          leaseToken: null,
          leaseExpiresAt: null,
          startedAt: new Date(),
          completedAt: null,
        },
      });
    } else if (intent === "sync") {
      if (!job || job.status === "COMPLETED") {
        job = await prisma.shopifySyncJob.upsert({
          where: { id: shop },
          create: {
            id: shop,
            shop,
            mode: "FULL",
            status: "RUNNING",
            phase: "CUSTOMERS",
          },
          update: {
            mode: "FULL",
            incrementalSince: null,
            status: "RUNNING",
            phase: "CUSTOMERS",
            customerCursor: null,
            orderCursor: null,
            customersProcessed: 0,
            ordersProcessed: 0,
            ordersSkipped: 0,
            ordersUnlinked: 0,
            customerPages: 0,
            orderPages: 0,
            lastError: null,
            leaseToken: null,
            leaseExpiresAt: null,
            startedAt: new Date(),
            completedAt: null,
          },
        });
      }
    } else if (!job || job.status !== "RUNNING" || field(data, "jobId") !== shop) {
      return json({ error: "No resumable Shopify sync job was found. Start a new sync." }, 409);
    }

    if (!job || job.status !== "RUNNING") {
      return json({ error: "Shopify sync could not be started." }, 500);
    }

    const leaseToken = globalThis.crypto.randomUUID();
    const leaseStartedAt = new Date();
    const lease = await prisma.shopifySyncJob.updateMany({
      where: {
        id: shop,
        shop,
        status: "RUNNING",
        OR: [
          { leaseExpiresAt: null },
          { leaseExpiresAt: { lt: leaseStartedAt } },
        ],
      },
      data: {
        leaseToken,
        leaseExpiresAt: new Date(leaseStartedAt.getTime() + 120_000),
        lastError: null,
      },
    });
    if (lease.count !== 1) {
      return json({ error: "A sync batch is already running. Wait briefly, then resume the sync." }, 409);
    }

    job = await prisma.shopifySyncJob.findUnique({ where: { id: shop } });
    if (!job || job.leaseToken !== leaseToken) {
      return json({ error: "The sync lease could not be confirmed. Resume the sync." }, 409);
    }

    try {
      if (job.phase === "CUSTOMERS" || job.phase === "CUSTOMERS_INCREMENTAL") {
        const incremental = job.phase === "CUSTOMERS_INCREMENTAL";
        if (incremental && !job.incrementalSince) {
          throw new Error("The incremental customer checkpoint is missing. Run a full sync and retry.");
        }
        const response = await admin.graphql(
          incremental ? incrementalCustomerQuery : customerQuery,
          {
            variables: incremental
              ? { after: job.customerCursor ?? null, query: buildUpdatedAtSearchQuery(job.incrementalSince!) }
              : { after: job.customerCursor ?? null },
            signal: AbortSignal.timeout(20_000),
          },
        );
        const result = await response.json() as {
          errors?: unknown[];
          data?: {
            customers?: {
              nodes?: ShopifyCustomerNode[];
              pageInfo?: { hasNextPage: boolean; endCursor: string | null };
            };
          };
        };
        const connection = result.data?.customers;
        const pageInfo = connection?.pageInfo;
        if (result.errors?.length || !connection || !pageInfo) {
          throw new Error("Shopify customer page could not be read. Check customer access and retry.");
        }

        const customers = connection.nodes ?? [];
        await syncShopifyCustomerMirrors(shop, customers);

        const hasNextPage = pageInfo.hasNextPage;
        const nextCursor = hasNextPage ? pageInfo.endCursor : null;
        if (hasNextPage && (!nextCursor || nextCursor === job.customerCursor)) {
          throw new Error("Shopify customer pagination returned a missing or repeated cursor. Resume after checking the Shopify response.");
        }
        const nextPhase = hasNextPage
          ? job.phase
          : incremental
            ? "ORDERS_INCREMENTAL"
            : "ORDERS";
        const saved = await prisma.shopifySyncJob.updateMany({
          where: { id: shop, shop, leaseToken },
          data: {
            phase: nextPhase,
            customerCursor: nextCursor,
            customersProcessed: { increment: customers.length },
            customerPages: { increment: 1 },
            lastError: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });
        if (saved.count !== 1) throw new Error("The sync checkpoint could not be saved. Resume is safe; this page uses idempotent upserts.");
        const latest = await prisma.shopifySyncJob.findUniqueOrThrow({ where: { id: shop } });
        return json({
          message: "Customer sync progress: " + latest.customersProcessed.toLocaleString("en-IN") + " records across " + latest.customerPages + " pages. " + (hasNextPage ? "Continuing…" : "Customers complete; starting orders…"),
          syncJobId: shop,
          syncPhase: latest.phase,
          customersProcessed: latest.customersProcessed,
          ordersProcessed: latest.ordersProcessed,
          ordersSkipped: latest.ordersSkipped,
          hasMore: true,
          continuation: latest.phase + "|" + (latest.customerCursor ?? "") + "|" + (latest.orderCursor ?? "") + "|" + latest.customerPages + "|" + latest.orderPages,
        });
      }

      if (job.phase === "ORDERS" || job.phase === "ORDERS_INCREMENTAL") {
        const incremental = job.phase === "ORDERS_INCREMENTAL";
        if (incremental && !job.incrementalSince) {
          throw new Error("The incremental order checkpoint is missing. Run a full sync and retry.");
        }
        const response = await admin.graphql(
          incremental ? incrementalOrderQuery : orderQuery,
          {
            variables: incremental
              ? { after: job.orderCursor ?? null, query: buildUpdatedAtSearchQuery(job.incrementalSince!) }
              : { after: job.orderCursor ?? null },
            signal: AbortSignal.timeout(20_000),
          },
        );
        const result = await response.json() as {
          errors?: unknown[];
          data?: {
            orders?: {
              nodes?: ShopifyOrderNode[];
              pageInfo?: { hasNextPage: boolean; endCursor: string | null };
            };
          };
        };
        const connection = result.data?.orders;
        const pageInfo = connection?.pageInfo;
        if (result.errors?.length || !connection || !pageInfo) {
          throw new Error("Shopify order page could not be read. Check order access and retry.");
        }

        const orders = connection.nodes ?? [];
        const customerNodes = new Map(
          orders.flatMap((order) => order.customer ? [[order.customer.id, order.customer] as const] : []),
        );
        await syncShopifyCustomerMirrors(shop, [...customerNodes.values()]);
        const knownCustomerIds = new Set(customerNodes.keys());
        let unlinked = 0;
        const now = new Date();
        const writes = orders.map((order) => {
          const requestedCustomerId = order.customer?.id ?? null;
          const customerId = requestedCustomerId && knownCustomerIds.has(requestedCustomerId)
            ? requestedCustomerId
            : null;
          if (!customerId) unlinked++;
          const customerName = [order.customer?.firstName, order.customer?.lastName]
            .filter(Boolean)
            .join(" ") || order.billingAddress?.name || null;
          const fields = {
            shop,
            customerId,
            customerEmail: order.customer?.defaultEmailAddress?.emailAddress ?? order.email ?? null,
            customerPhone: order.customer?.defaultPhoneNumber?.phoneNumber ?? order.phone ?? order.billingAddress?.phone ?? null,
            customerName,
            orderName: order.name,
            orderNumber: order.number ?? null,
            createdAtShopify: order.createdAt ? new Date(order.createdAt) : null,
            processedAt: order.processedAt ? new Date(order.processedAt) : null,
            updatedAtShopify: order.updatedAt ? new Date(order.updatedAt) : null,
            financialStatus: order.displayFinancialStatus ?? null,
            fulfillmentStatus: order.displayFulfillmentStatus ?? null,
            totalPrice: Number(order.totalPriceSet?.shopMoney?.amount ?? 0),
            currencyCode: order.totalPriceSet?.shopMoney?.currencyCode ?? "INR",
            lineItemsJson: JSON.stringify(order.lineItems?.nodes ?? []),
            lineItemsSearch: JSON.stringify(order.lineItems?.nodes ?? []).toLowerCase(),
            syncedAt: now,
          };
          return {id:order.id, ...fields};
        });
        if (writes.length) await prisma.$transaction(tx=>upsertMirrorRows(tx,"ShopifyOrderMirror",writes),{maxWait:10000,timeout:30000});

        const hasNextPage = pageInfo.hasNextPage;
        const nextCursor = hasNextPage ? pageInfo.endCursor : null;
        if (hasNextPage && (!nextCursor || nextCursor === job.orderCursor)) {
          throw new Error("Shopify order pagination returned a missing or repeated cursor. Resume after checking the Shopify response.");
        }
        const saved = await prisma.shopifySyncJob.updateMany({
          where: { id: shop, shop, leaseToken },
          data: {
            phase: hasNextPage ? job.phase : "ORDERS",
            orderCursor: nextCursor,
            ordersProcessed: { increment: writes.length },
            ordersSkipped: { increment: 0 },
            ordersUnlinked: { increment: unlinked },
            orderPages: { increment: 1 },
            lastError: null,
            status: hasNextPage ? "RUNNING" : "COMPLETED",
            completedAt: hasNextPage ? null : new Date(),
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });
        if (saved.count !== 1) throw new Error("The sync checkpoint could not be saved. Resume is safe; this page uses idempotent upserts.");
        const latest = await prisma.shopifySyncJob.findUniqueOrThrow({ where: { id: shop } });
        return json({
          message: hasNextPage
            ? "Order sync progress: " + latest.ordersProcessed.toLocaleString("en-IN") + " imported; " + latest.ordersSkipped.toLocaleString("en-IN") + " skipped. Continuing…"
            : (incremental
              ? "Incremental sync complete: "
              : "Full sync complete: ")
              + latest.customersProcessed.toLocaleString("en-IN") + " customers checked, "
              + latest.ordersProcessed.toLocaleString("en-IN") + " orders upserted, "
              + latest.ordersUnlinked.toLocaleString("en-IN") + " orders stored without a linked local customer. A 24-hour overlap protects updates made during the previous sync; Shopify order access still follows the store's approved API scopes.",
          syncJobId: shop,
          syncPhase: latest.phase,
          customersProcessed: latest.customersProcessed,
          ordersProcessed: latest.ordersProcessed,
          ordersSkipped: latest.ordersSkipped,
          ordersUnlinked: latest.ordersUnlinked,
          hasMore: hasNextPage,
          continuation: hasNextPage ? latest.phase + "|" + (latest.customerCursor ?? "") + "|" + (latest.orderCursor ?? "") + "|" + latest.customerPages + "|" + latest.orderPages : undefined,
        });
      }

      throw new Error("Unknown Shopify sync phase. Start a new sync.");
    } catch (error) {
      console.error("Shopify customer/order sync batch failed", error);
      const message = error instanceof Error ? error.message : "Unexpected Shopify sync error.";
      await prisma.shopifySyncJob.updateMany({
        where: { id: shop, shop, leaseToken },
        data: {
          lastError: message.slice(0, 1000),
          leaseToken: null,
          leaseExpiresAt: null,
        },
      });
      return json({
        error: message,
        syncJobId: shop,
        syncPhase: job.phase,
        customersProcessed: job.customersProcessed,
        ordersProcessed: job.ordersProcessed,
        ordersSkipped: job.ordersSkipped,
        ordersUnlinked: job.ordersUnlinked,
      }, 500);
    }
  }
  if (
    intent === "send-now" ||
    intent === "pause-campaign" ||
    intent === "resume-campaign" ||
    intent === "cancel-campaign" ||
    intent === "delete-campaign" ||
    intent === "update-campaign"
  ) {
    const campaignId = field(data, "campaignId");
    if (!campaignId) return json({ error: "Choose a campaign first." }, 400);
    const campaign = await prisma.whatsAppCampaign.findFirst({
      where: { id: campaignId, shop: session.shop },
      select: { id: true, status: true, scheduledAt: true, audienceCount: true },
    });
    if (!campaign) return json({ error: "Campaign not found for this Shopify store." }, 404);

    if (intent === "send-now") {
      if (!(await getWhatsAppDeliverySettings(prisma, session.shop)).campaign) {
        return json({ error: "WhatsApp campaign sending is currently disabled on the server." }, 403);
      }
      if (getConfiguredWhatsAppShop() !== session.shop.toLowerCase()) {
        return json({ error: "WhatsApp is not configured for this Shopify store." }, 403);
      }
      if (!["DRAFT", "QUEUED", "SCHEDULED", "PAUSED", "SENDING"].includes(campaign.status)) {
        return json({ error: "This campaign cannot be started from its current status." }, 409);
      }
      const queuedCount = await prisma.whatsAppCampaignRecipient.count({
        where: { campaignId, shop: session.shop, status: "QUEUED" },
      });
      if (!queuedCount) {
        return json({ error: "There are no queued recipients left to send for this campaign." }, 409);
      }

      const workerSecret = process.env.CAMPAIGN_WORKER_SECRET?.trim() ?? "";
      if (workerSecret.length < 32) {
        return json({ error: "The live campaign worker is not configured. No messages were started." }, 503);
      }
      // Persist the request before returning. Cron and Queue own dispatch.
      if(process.env.BOWCHIKA_SENDER_ENGINE==="cloudflare" && process.env.BOWCHIKA_SCHEDULER_MODE!=="dispatch"){
        return json({error:"Cloudflare dispatch is disabled. No messages started."},503);
      }
      const queued = await prisma.whatsAppCampaign.updateMany({
        where: { id: campaignId, shop: session.shop, status: campaign.status },
        data: { status: "SENDING", scheduledAt: null },
      });
      if (!queued.count) {
        return json({ error: "This campaign changed while you were starting it. Refresh and try again." }, 409);
      }

      return json({
        success: `Campaign saved for background delivery (${queuedCount} queued). The next worker cycle will pick it up. You can close this page.`,
        campaignId,
      });
    }

    if (intent === "pause-campaign") {
      const changed = await prisma.whatsAppCampaign.updateMany({
        where: { id: campaignId, shop: session.shop, status: { in: ["QUEUED", "SCHEDULED", "SENDING"] } },
        data: { status: "PAUSED" },
      });
      return changed.count
        ? json({ success: "Campaign paused. The worker will stop claiming its remaining queued recipients.", campaignId })
        : json({ error: "This campaign cannot be paused in its current state." }, 409);
    }

    if (intent === "resume-campaign") {
      const nextStatus = campaign.scheduledAt && campaign.scheduledAt > new Date()
        ? "SCHEDULED"
        : "QUEUED";
      const changed = await prisma.whatsAppCampaign.updateMany({
        where: { id: campaignId, shop: session.shop, status: "PAUSED" },
        data: { status: nextStatus },
      });
      return changed.count
        ? json({ success: nextStatus === "SCHEDULED" ? "Campaign rescheduled and resumed." : "Campaign resumed and queued.", campaignId })
        : json({ error: "Only a paused campaign can be resumed." }, 409);
    }

    if (intent === "cancel-campaign") {
      const changed = await prisma.$transaction(async (transaction) => {
        const result = await transaction.whatsAppCampaign.updateMany({
          where: { id: campaignId, shop: session.shop, status: { in: ["QUEUED", "SCHEDULED", "SENDING", "PAUSED", "PREPARING"] } },
          data: { status: "CANCELLED" },
        });
        if (result.count) {
          await transaction.whatsAppCampaignRecipient.updateMany({
            where: { campaignId, shop: session.shop, status: "QUEUED" },
            data: { status: "CANCELLED", error: "Campaign cancelled by an operator." },
          });
        }
        return result.count;
      });
      return changed
        ? json({ success: "Campaign cancelled. Remaining queued recipients will not be sent; a message already in flight may finish.", campaignId })
        : json({ error: "This campaign is already finished or cannot be cancelled." }, 409);
    }

    if (intent === "delete-campaign") {
      const locked=await prisma.whatsAppCampaign.updateMany({
        where: { id: campaignId, shop: session.shop, status: campaign.status },
        data: { status: "DELETING" },
      });
      if(!locked.count)return json({error:"Campaign changed. Refresh before deleting."},409);
      const processingCount = await prisma.whatsAppCampaignRecipient.count({
        where: { campaignId, shop: session.shop, status: "PROCESSING" },
      });
      if (processingCount > 0) {
        return json({ error: "A message is currently in flight. The campaign has been stopped; wait for the request to finish, then press Delete again." }, 409);
      }
      const deleted = await prisma.whatsAppCampaign.deleteMany({
        where: { id: campaignId, shop: session.shop, status: "DELETING" },
      });
      return deleted.count
        ? json({
            success: "Campaign and its recipient/queue records deleted. Actual WhatsApp messages remain in Message Logs and Inbox history.",
            deletedCampaignId: campaignId,
          })
        : json({ error: "Campaign could not be deleted. Refresh and try again." }, 409);
    }

    const name = field(data, "name").slice(0, 120);
    if (!name) return json({ error: "Enter a campaign name." }, 400);
    if (!["QUEUED", "SCHEDULED", "PAUSED"].includes(campaign.status)) {
      return json({ error: "Pause the campaign before editing it. Completed or cancelled campaigns cannot be edited." }, 409);
    }
    const scheduledAtRaw = field(data, "scheduledAt");
    const scheduledAt = parseSchedule(scheduledAtRaw);
    if (scheduledAt && (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() < Date.now() + 60_000)) {
      return json({ error: "Choose a valid schedule at least one minute in the future, or leave it blank for immediate queueing." }, 400);
    }
    const nextStatus = campaign.status === "PAUSED"
      ? "PAUSED"
      : scheduledAt
        ? "SCHEDULED"
        : "QUEUED";
    const changed = await prisma.whatsAppCampaign.updateMany({
      where: { id: campaignId, shop: session.shop, status: campaign.status },
      data: { name, scheduledAt, status: nextStatus },
    });
    return changed.count
      ? json({ success: "Campaign name and schedule updated.", campaignId })
      : json({ error: "Campaign changed while you were editing it. Refresh and try again." }, 409);
  }

  if (intent === "create-campaign") {
    const name = field(data,"name").slice(0,120) || "Bowchika campaign";
    const templateId = field(data,"templateId");
    const scheduledAtRaw = field(data,"scheduledAt");
    const mediaUrlRaw = field(data,"mediaUrl");
    const selectedIds = [...new Set(data.getAll("customerId").map(String).filter(Boolean))].slice(0,10000);
    const selectAllMatching = field(data, "selectAllMatching") === "true";
    const filters = parseAudienceFilters((key) => {
      const formKey: Record<string,string> = { q: "audienceSearch", orderedOnly: "orderedOnly" };
      return field(data, formKey[key] ?? key);
    });
    const where = await audienceWhereFor(session.shop,filters);
    if (!selectAllMatching && !selectedIds.length) return json({error:"Select at least one customer."},400);
    const template = await prisma.approvedWhatsAppTemplate.findFirst({where:{id:templateId,shop:session.shop}});
    if (!template) return json({error:"Choose a synced approved WhatsApp template."},400);
    const scheduledAt = parseSchedule(scheduledAtRaw);
    if (scheduledAt && (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() < Date.now() + 60_000)) {
      return json({ error: "Choose a valid schedule at least one minute in the future." }, 400);
    }
    let mediaUrl: string | null = null;
    if (mediaUrlRaw) {
      try { const url = new URL(mediaUrlRaw); if(url.protocol!=="https:") throw new Error(); mediaUrl=url.toString(); } catch { return json({error:"Media URL must be a valid HTTPS URL."},400); }
    }
    const mapping: Record<string,string> = {};
    for (const [key,value] of data.entries()) {
      if (key.startsWith("map_")) mapping[key.slice(4)] = String(value).slice(0,100);
      else if (key.startsWith("custom_")) mapping["custom."+key.slice(7)] = String(value).slice(0,1024);
    }
    let templateRequirements;
    try {
      templateRequirements = getWhatsAppTemplateRequirements(template.components);
    } catch {
      return json({error:"This approved template definition is invalid. Sync approved templates again."},400);
    }
    if (templateRequirements.unsupported) return json({error:templateRequirements.unsupported},400);
    if (templateRequirements.header?.format === "IMAGE" && !mediaUrl) {
      return json({error:"Choose a header image for this WhatsApp template."},400);
    }
    for(const item of templateFields(templateRequirements)){
      if(item.key==="image")continue;
      const key=campaignKey(item.key);
      const path=mapping[key];
      if(!customerFields.some(([field])=>field===path))return json({error:"Choose a valid field for "+item.label+"."},400);
      const customValue = mapping["custom."+key] ?? "";
      if (path === "custom" && !customValue.trim()) {
        return json({error:"Complete every custom template variable before saving this campaign."},400);
      }
    }
    const audienceWhere = selectAllMatching
      ? { ...where, whatsappOptIn: true }
      : { shop: session.shop, id: { in: selectedIds }, whatsappOptIn: true };
    const audienceCriteria = {
      ...filters,
      selectAllMatching,
      selectedCustomerIds: selectAllMatching ? [] : selectedIds,
    };
    const campaign = await prisma.whatsAppCampaign.create({data:{
      shop:session.shop,name,templateId:template.id,templateName:template.name,
      templateLanguage:template.language,templateComponents:template.components,
      variableMappingJson:JSON.stringify(mapping),audienceCriteriaJson:JSON.stringify(audienceCriteria),
      mediaUrl,scheduledAt,status:"PREPARING",audienceCount:0,
    }});
    let recipientCount = 0;
    let afterId: string | undefined;
    const seenPhones = new Set<string>();
    const suppressionRows = await prisma.whatsAppContactSuppression.findMany({
      where: { shop: session.shop },
      select: { phoneNumber: true },
    });
    const suppressedPhones = new Set(suppressionRows.map((item) => item.phoneNumber));
    try {
      let hasMoreRecipients = true;
      while (hasMoreRecipients) {
        const customers = await prisma.shopifyCustomerMirror.findMany({
          where: audienceWhere,
          orderBy: { id: "asc" },
          take: 500,
          ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}),
          include: { orders: { orderBy: [{processedAt:"desc"},{createdAtShopify:"desc"}], take: 1 } },
        });
        if (!customers.length) break;
        const recipients = customers.flatMap((customer) => {
          const phoneNumber = normalizeE164Phone(customer.phone ?? "");
          if (!phoneNumber || seenPhones.has(phoneNumber) || suppressedPhones.has(phoneNumber)) return [];
          seenPhones.add(phoneNumber);
          let tags: string[] = [];
          try { tags = JSON.parse(customer.tagsJson || "[]") as string[]; } catch { tags = []; }
          return [{
            shop: session.shop,
            campaignId: campaign.id,
            customerId: customer.id,
            phoneNumber,
            customerName: [customer.firstName, customer.lastName].filter(Boolean).join(" ") || null,
            snapshotJson: JSON.stringify({
              firstName: customer.firstName ?? "",
              lastName: customer.lastName ?? "",
              name: [customer.firstName, customer.lastName].filter(Boolean).join(" "),
              email: customer.email ?? "",
              phone: customer.phone ?? "",
              numberOfOrders: customer.numberOfOrders,
              amountSpent: customer.amountSpent,
              currencyCode: customer.currencyCode,
              tags,
              latestOrder: customer.orders[0]
                ? {
                    ...customer.orders[0],
                    orderDate: customer.orders[0].processedAt ?? customer.orders[0].createdAtShopify,
                  }
                : null,
            }),
            status: "QUEUED",
          }];
        });
        if (recipients.length) {
          await prisma.whatsAppCampaignRecipient.createMany({ data: recipients });
          recipientCount += recipients.length;
          await prisma.whatsAppCampaign.update({ where: { id: campaign.id }, data: { audienceCount: recipientCount } });
        }
        afterId = customers[customers.length - 1]?.id;
        hasMoreRecipients = customers.length === 500 && Boolean(afterId);
      }
    } catch {
      await prisma.whatsAppCampaign.updateMany({where:{id:campaign.id,status:"PREPARING"},data:{status:"FAILED"}});
      return json({error:"Campaign audience preparation failed. The campaign was not queued for sending; review the local customer data and retry."},500);
    }
    if (!recipientCount) {
      await prisma.whatsAppCampaign.delete({where:{id:campaign.id}});
      return json({error:"No matching customer has both a valid phone number and verified WhatsApp opt-in recorded in Bowchika Connect. No campaign was queued."},400);
    }
    const finalStatus = scheduledAt ? "SCHEDULED" : "QUEUED";
    const ready=await prisma.whatsAppCampaign.updateMany({
      where:{id:campaign.id,shop:session.shop,status:"PREPARING"},data:{status:finalStatus}
    });
    if(!ready.count){
      await prisma.whatsAppCampaignRecipient.updateMany({where:{campaignId:campaign.id,shop:session.shop,status:"QUEUED"},data:{status:"CANCELLED"}});
      return json({error:"Campaign stopped during preparation. No messages queued."},409);
    }
    return json({success:`Campaign saved for ${recipientCount} opted-in customers. ${scheduledAt ? "Scheduled for "+indiaTime(scheduledAt) : "Queued for sending"}. Sending worker must be active before any message is sent.`,campaignId:campaign.id});
  }
  return json({error:"Unknown action."},400);
};


function AudienceAutocompleteField({
  kind,
  label,
  name,
  placeholder,
  value,
  onChange,
  inputStyle,
}: {
  kind: AudienceAutocompleteType;
  label: string;
  name: string;
  placeholder: string;
  value: string;
  onChange: (nextValue: string) => void;
  inputStyle: CSSProperties;
}) {
  const fetcher = useFetcher<AudienceAutocompleteResponse>();
  const loadSuggestions = fetcher.load;
  const response = fetcher.data;
  const fieldId = useId();
  const listId = `audience-autocomplete-${fieldId}`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const term = value.trim();
  const suggestions = response?.term === term.toLowerCase() ? response.suggestions : [];

  useEffect(() => {
    if (!open || term.length < 2) return;
    const timeout = window.setTimeout(() => {
      loadSuggestions(`/app/campaigns?autocomplete=${kind}&term=${encodeURIComponent(term)}`);
    }, 240);
    return () => window.clearTimeout(timeout);
  }, [kind, loadSuggestions, open, term]);

  useEffect(() => {
    setActiveIndex(0);
  }, [term]);

  const choose = (suggestion: AudienceAutocompleteSuggestion) => {
    onChange(suggestion.value);
    setOpen(false);
  };

  return (
    <label style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span>{label}</span>
      <div style={{ position: "relative" }}>
        <input
          id={fieldId}
          name={name}
          value={value}
          autoComplete="off"
          placeholder={placeholder}
          style={inputStyle}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open && term.length >= 2}
          aria-controls={listId}
          aria-activedescendant={open && suggestions[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setOpen(false);
              return;
            }
            if (!open || term.length < 2 || !suggestions.length) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((current) => (current + 1) % suggestions.length);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex((current) => (current - 1 + suggestions.length) % suggestions.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(suggestions[Math.max(0, activeIndex)]);
            }
          }}
        />
        {open && term.length >= 2 && (
          <div
            id={listId}
            className="bc-origin-menu"
            role="listbox"
            style={{
              position: "absolute",
              zIndex: 30,
              pointerEvents: suggestions.length?"auto":"none",
              top: "calc(100% + 4px)",
              left: 0,
              right: 0,
              maxHeight: 260,
              overflowY: "auto",
              background: "var(--bc-surface)",
              border: "1px solid var(--bc-border)",
              borderRadius: 8,
              boxShadow: "0 8px 24px #10182820",
              padding: 4,
            }}
          >
            {suggestions.length ? suggestions.map((suggestion, index) => (
              <button
                id={`${listId}-${index}`}
                key={suggestion.value + "-" + index}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(suggestion)}
                style={{
                  width: "100%",
                  display: "grid",
                  gap: 2,
                  textAlign: "left",
                  padding: "9px 10px",
                  border: 0,
                  borderRadius: 6,
                  background: index === activeIndex ? "var(--bc-surface-muted)" : "var(--bc-surface)",
                  color: "var(--bc-text)",
                  cursor: "pointer",
                }}
              >
                <span>{suggestion.label}</span>
                {suggestion.detail && <small style={{ color: "var(--bc-muted)" }}>{suggestion.detail}</small>}
              </button>
            )) : (
              <div style={{ padding: "10px", fontSize: 13, color: "var(--bc-muted)" }}>
                {fetcher.state !== "idle" ? "Searching synced records…" : "No matching suggestions in synced records."}
              </div>
            )}
          </div>
        )}
      </div>
    </label>
  );
}

export default function CampaignCenter() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<CampaignActionData>();
  const controlFetcher = useFetcher<CampaignActionData>();
  const navigation = useNavigation();
  const syncFetcher = useFetcher<CampaignActionData>();
  const templateSyncFetcher = useFetcher<CampaignActionData>();
  const autoSyncContinuation = useRef<string | null>(null);
  const importFetcher = useFetcher<CampaignActionData>();
  const imageFetcher = useFetcher<CampaignActionData>();
  const shopify = useAppBridge() as unknown as { intents: { invoke: (intent: string, options?: unknown) => Promise<{ complete: Promise<{ code: string; data?: { ids?: string[] }; message?: string }> }> } };
  const [csvFileKey, setCsvFileKey] = useState("");
  const [query,setQuery] = useState(data.search);
  const [selected,setSelected] = useState<string[]>([]);
  const [selectAllMatching,setSelectAllMatching] = useState(false);
  const [orderedOnly,setOrderedOnly] = useState(data.orderedOnly);
  const [chosenTemplate,setChosenTemplate] = useState(data.templates[0]?.id ?? "");
  const [name,setName] = useState("Bowchika customer campaign");
  const [scheduledAt,setScheduledAt] = useState("");
  const [mediaUrl,setMediaUrl] = useState("");
  const [imageAlt,setImageAlt] = useState("");
  const [imagePickerBusy,setImagePickerBusy] = useState(false);
  const [imagePickerError,setImagePickerError] = useState("");
  const [minOrders,setMinOrders] = useState(data.filters.minOrders === null ? "" : String(data.filters.minOrders));
  const [maxOrders,setMaxOrders] = useState(data.filters.maxOrders === null ? "" : String(data.filters.maxOrders));
  const [minSpend,setMinSpend] = useState(data.filters.minSpend === null ? "" : String(data.filters.minSpend));
  const [lastOrderDays,setLastOrderDays] = useState(data.filters.lastOrderDays === null ? "" : String(data.filters.lastOrderDays));
  const [productQuery,setProductQuery] = useState(data.filters.productQuery);
  const [collectionQuery,setCollectionQuery] = useState(data.filters.collectionQuery);
  const [variableMapping,setVariableMapping] = useState<Record<string,string>>({});
  const [customMapping,setCustomMapping] = useState<Record<string,string>>({});
  const [showValues,setShowValues]=useState(false);
  const [previewCustomerId, setPreviewCustomerId] = useState(data.customers[0]?.id ?? "");
  const [pendingCampaignAction, setPendingCampaignAction] = useState<{
    intent: "send-now" | "cancel-campaign" | "delete-campaign";
    campaignId: string;
    campaignName: string;
    queuedCount?: number;
    scheduledAt?: Date | string | null;
  } | null>(null);
  const template = data.templates.find(t=>t.id===chosenTemplate);
  const requirements = useMemo(()=>{try{return template?getWhatsAppTemplateRequirements(template.components):null}catch{return null}},[template]);
  const previewCustomer = data.customers.find(customer => customer.id === previewCustomerId) ?? data.customers[0] ?? null;
  const previewValue=(key:string)=>{
    if(key==="image")return undefined;
    const k=campaignKey(key);
    const path=variableMapping[k]||"firstName";
    if(!showValues&&path!=="custom")return customerFields.find(([id])=>id===path)?.[2];
    return customerValue(path,previewCustomer,customMapping[k])||undefined;
  };
  useVisibleRefresh(data.campaigns.some(c=>["SENDING","QUEUED","SCHEDULED","PREPARING"].includes(c.status)));
  const dirtyFilters=query!==data.filters.search||orderedOnly!==data.filters.orderedOnly||
    minOrders!==String(data.filters.minOrders??"")||maxOrders!==String(data.filters.maxOrders??"")||
    minSpend!==String(data.filters.minSpend??"")||lastOrderDays!==String(data.filters.lastOrderDays??"")||
    productQuery!==data.filters.productQuery||collectionQuery!==data.filters.collectionQuery;

  useEffect(() => {
    setQuery(data.filters.search);
    setOrderedOnly(data.filters.orderedOnly);
    setMinOrders(data.filters.minOrders === null ? "" : String(data.filters.minOrders));
    setMaxOrders(data.filters.maxOrders === null ? "" : String(data.filters.maxOrders));
    setMinSpend(data.filters.minSpend === null ? "" : String(data.filters.minSpend));
    setLastOrderDays(data.filters.lastOrderDays === null ? "" : String(data.filters.lastOrderDays));
    setProductQuery(data.filters.productQuery);
    setCollectionQuery(data.filters.collectionQuery);
  }, [data.filters.search, data.filters.orderedOnly, data.filters.minOrders, data.filters.maxOrders, data.filters.minSpend, data.filters.lastOrderDays, data.filters.productQuery, data.filters.collectionQuery]);

  useEffect(() => {
    if (imageFetcher.state === "idle" && imageFetcher.data?.mediaUrl) {
      setMediaUrl(imageFetcher.data.mediaUrl);
      setImageAlt(String(imageFetcher.data.mediaAlt ?? ""));
      setImagePickerError("");
    } else if (imageFetcher.state === "idle" && imageFetcher.data?.error) {
      setImagePickerError(imageFetcher.data.error);
    }
  }, [imageFetcher.state, imageFetcher.data]);

  const pickShopifyImage = async () => {
    setImagePickerBusy(true);
    setImagePickerError("");
    try {
      const activity = await shopify.intents.invoke("pick:shopify/File", {
        data: { mediaTypes: ["MediaImage"], multiSelect: false },
      });
      const response = await activity.complete;
      if (response.code === "ok") {
        const fileId = response.data?.ids?.[0];
        if (!fileId) {
          setImagePickerError("No image was selected.");
        } else {
          imageFetcher.submit(
            { intent: "resolve-image-file", fileId },
            { method: "post" },
          );
        }
      } else if (response.code === "error") {
        setImagePickerError(response.message || "Shopify could not open the Files picker.");
      }
    } catch {
      setImagePickerError("Shopify Files picker is unavailable in this session. Paste a public HTTPS image URL instead.");
    } finally {
      setImagePickerBusy(false);
    }
  };

  const reuseCampaign = (campaign: (typeof data.campaigns)[number]) => {
    try {
      const criteria = JSON.parse(campaign.audienceCriteriaJson || "{}") as {
        search?: string; orderedOnly?: boolean; minOrders?: number | null; maxOrders?: number | null;
        minSpend?: number | null; lastOrderDays?: number | null; productQuery?: string;
        collectionQuery?: string; selectAllMatching?: boolean; selectedCustomerIds?: string[];
      };
      const savedMapping = JSON.parse(campaign.variableMappingJson || "{}") as Record<string,string>;
      const nextCustom: Record<string,string> = {};
      const nextMapping: Record<string,string> = {};
      for (const [key,value] of Object.entries(savedMapping)) {
        if (key.startsWith("custom.")) nextCustom[key.slice(7)] = value;
        else nextMapping[key] = value;
      }
      setName(campaign.name + " (Copy)");
      setChosenTemplate(campaign.templateId);
      setVariableMapping(nextMapping);
      setCustomMapping(nextCustom);
      setScheduledAt("");
      setMediaUrl(campaign.mediaUrl || "");
      setQuery(criteria.search || "");
      setOrderedOnly(criteria.orderedOnly !== false);
      setMinOrders(criteria.minOrders == null ? "" : String(criteria.minOrders));
      setMaxOrders(criteria.maxOrders == null ? "" : String(criteria.maxOrders));
      setMinSpend(criteria.minSpend == null ? "" : String(criteria.minSpend));
      setLastOrderDays(criteria.lastOrderDays == null ? "" : String(criteria.lastOrderDays));
      setProductQuery(criteria.productQuery || "");
      setCollectionQuery(criteria.collectionQuery || "");
      setSelectAllMatching(Boolean(criteria.selectAllMatching));
      setSelected(criteria.selectedCustomerIds || []);
      setImageAlt("");
    } catch {
      setImagePickerError("This campaign's saved audience settings could not be reopened. Start a new audience instead.");
    }
  };

  const syncState = syncFetcher.state;
  const syncData = syncFetcher.data;
  const submitSync = syncFetcher.submit;
  useEffect(() => {
    const result = syncData;
    if (syncState !== "idle" || !result?.hasMore || !result.syncJobId || !result.continuation) return;
    if (autoSyncContinuation.current === result.continuation) return;
    autoSyncContinuation.current = result.continuation;
    submitSync(
      { intent: "sync-next", jobId: result.syncJobId },
      { method: "post" },
    );
  }, [syncState, syncData, submitSync]);

  const style = {padding:10,border:"1px solid var(--bc-border)",borderRadius:8,background:"var(--bc-surface)",color:"var(--bc-text)"} as const;
  const inputStyle = { ...style, width: "100%", boxSizing: "border-box" as const };
  const nextPageParams = new URLSearchParams({
    q: data.filters.search,
    ordered: String(data.filters.orderedOnly),
    minOrders: minOrders,
    maxOrders: maxOrders,
    minSpend: minSpend,
    lastOrderDays: lastOrderDays,
    productQuery: productQuery,
    collectionQuery: collectionQuery,
  });
  if (data.nextCursor) nextPageParams.set("cursor", data.nextCursor);

  return <s-page inlineSize="large" heading="Customer & Campaign Center"><div style={{width:"100%",minWidth:0,boxSizing:"border-box",padding:12,color:"var(--bc-text)"}}>
    <h1>Shopify customers → WhatsApp campaigns</h1>
    <p>Synced customer and order records, full-store search, bulk selection, approved template mapping and scheduled campaign drafts.</p>
    <syncFetcher.Form method="post" onSubmit={() => { autoSyncContinuation.current = null; }} style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap",marginBottom:16}}>
      <button name="intent" value="sync" className="bc-progress-button" aria-busy={syncFetcher.state!=="idle" && syncFetcher.formData?.get("intent")==="sync"} style={style} disabled={syncFetcher.state!=="idle"}>
        {syncFetcher.state!=="idle" && syncFetcher.formData?.get("intent")==="sync" ? "Syncing records…" : data.syncJob?.status === "RUNNING" ? "Resume current sync" : "Run full sync (all accessible records)"}
      </button>
      <button type="button" className="bc-progress-button" aria-busy={templateSyncFetcher.state!=="idle"} style={{...style,background:"var(--bc-success-bg)",borderColor:"var(--bc-success-border)",color:"var(--bc-success)"}} disabled={templateSyncFetcher.state!=="idle"} onClick={() => templateSyncFetcher.submit({intent:"sync-templates"},{method:"post"})}>
        {templateSyncFetcher.state === "idle" ? "Sync Templates" : "Syncing templates…"}
      </button>
      <button name="intent" value="sync-incremental" className="bc-progress-button" aria-busy={syncFetcher.state!=="idle" && syncFetcher.formData?.get("intent")==="sync-incremental"} style={{...style,background:"var(--bc-success-bg)",borderColor:"var(--bc-success-border)",color:"var(--bc-success)"}} disabled={syncFetcher.state!=="idle" || data.syncJob?.status === "RUNNING" || !data.syncJob?.completedAt}>
        {syncFetcher.state!=="idle" && syncFetcher.formData?.get("intent")==="sync-incremental" ? "Syncing changes…" : "Sync new & updated only"}
      </button>
      <span>{data.customerCount.toLocaleString("en-IN")} local customers · {data.orderCount.toLocaleString("en-IN")} local orders</span>
    </syncFetcher.Form>
    {templateSyncFetcher.data?.message && <p role="status">{templateSyncFetcher.data.message}</p>}
    {templateSyncFetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{templateSyncFetcher.data.error}</p>}
    <p style={{fontSize:13,color:"var(--bc-muted)",marginTop:0}}>Use incremental sync for normal daily updates. It checks Shopify customers and orders changed since the previous completed sync, with a 24-hour overlap to catch late updates safely; records are upserted by Shopify ID. A full sync is only for initial setup or deliberate reconciliation. Shopify exposes only the default recent 60-day order window unless the app receives read_all_orders approval.</p>
    <div style={{padding:14,border:"1px solid var(--bc-border)",borderRadius:8,margin:"16px 0",background:"var(--bc-surface)"}}>
      <h2 style={{marginTop:0}}>Import historical Shopify orders</h2>
      <p style={{fontSize:13,color:"var(--bc-muted)"}}>Upload the Shopify Orders CSV export. Bowchika Connect groups line items by Shopify order ID, matches customers by unique email/phone, and keeps existing API orders instead of duplicating or overwriting them. Unmatched orders are still stored, but remain unlinked until they can be matched.</p>
      <importFetcher.Form method="post" encType="multipart/form-data" style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
        <input type="file" name="csvFile" accept=".csv,text/csv" required onChange={event=>{const selectedFile=event.currentTarget.files?.[0];setCsvFileKey(selectedFile?selectedFile.name+":"+selectedFile.size:"");}}/>
        <button type="submit" name="intent" value="preview-csv" style={style} disabled={importFetcher.state!=="idle"}>Preview CSV</button>
        {importFetcher.data?.importPreview && (importFetcher.data.importPreview.fileName+":"+importFetcher.data.importPreview.fileSize)===csvFileKey && <button type="submit" name="intent" value="import-csv" style={{...style,background:"var(--bc-primary)",borderColor:"var(--bc-primary)",color:"var(--bc-primary-contrast)"}} disabled={importFetcher.state!=="idle" || importFetcher.data.importPreview.newOrders===0}>Confirm import {importFetcher.data.importPreview.newOrders.toLocaleString("en-IN")} new orders</button>}
      </importFetcher.Form>
      {importFetcher.data?.importPreview && (importFetcher.data.importPreview.fileName+":"+importFetcher.data.importPreview.fileSize)===csvFileKey && <div role="status" style={{marginTop:12,padding:12,background:"var(--bc-surface-muted)",borderRadius:8}}>
        <strong>Import preview</strong>
        <p style={{margin:"6px 0"}}>{importFetcher.data.importPreview.orders.toLocaleString("en-IN")} unique orders · {importFetcher.data.importPreview.lineItems.toLocaleString("en-IN")} line items · {importFetcher.data.importPreview.sourceRows.toLocaleString("en-IN")} CSV rows</p>
        <p style={{margin:"6px 0"}}>{importFetcher.data.importPreview.duplicates.toLocaleString("en-IN")} already in Bowchika Connect · {importFetcher.data.importPreview.newOrders.toLocaleString("en-IN")} new orders</p>
        <p style={{margin:"6px 0"}}>{importFetcher.data.importPreview.matchedNewOrders.toLocaleString("en-IN")} new orders matched to a Shopify customer · {importFetcher.data.importPreview.unmatchedNewOrders.toLocaleString("en-IN")} will be stored without a customer link for later reconciliation</p>
      </div>}
      {importFetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{importFetcher.data.error}</p>}
      {importFetcher.data?.success && <p role="status">{importFetcher.data.success}</p>}
      {importFetcher.data?.importStats && <p style={{fontSize:13,color:"var(--bc-muted)"}}>Imported line items: {importFetcher.data.importStats.importedLineItems.toLocaleString("en-IN")} · Existing orders linked: {importFetcher.data.importStats.linkedExistingOrders.toLocaleString("en-IN")} · Unmatched new orders: {importFetcher.data.importStats.unmatchedOrders.toLocaleString("en-IN")}</p>}
    </div>

    {(syncFetcher.data?.message || data.syncJob) && <p role="status">{syncFetcher.data?.message || ("Last sync: " + data.syncJob?.status + " · " + (data.syncJob?.customersProcessed ?? 0).toLocaleString("en-IN") + " customers · " + (data.syncJob?.ordersProcessed ?? 0).toLocaleString("en-IN") + " orders")}</p>}
    {syncFetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{syncFetcher.data.error}</p>}
    {data.syncJob?.lastError && !syncFetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{data.syncJob.lastError}</p>}{typeof fetcher.data?.success === "string" && <p role="status">{fetcher.data.success}</p>}{fetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{fetcher.data.error}</p>}
    <Form method="get" onSubmit={()=>{setSelected([]);setSelectAllMatching(false)}} style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:10,marginBottom:16,padding:14,border:"1px solid var(--bc-border)",borderRadius:8,background:"var(--bc-surface)"}}>
      <div style={{gridColumn:"1 / -1"}}><AudienceAutocompleteField kind="customer" label="Search customers" name="q" value={query} onChange={setQuery} placeholder="Name, email, phone or order number" inputStyle={inputStyle}/></div>
      <label>Minimum orders<input name="minOrders" type="number" min="0" value={minOrders} onChange={e=>setMinOrders(e.target.value)} placeholder="e.g. 2" style={{...inputStyle,marginTop:6}}/></label>
      <label>Maximum orders<input name="maxOrders" type="number" min="0" value={maxOrders} onChange={e=>setMaxOrders(e.target.value)} placeholder="Any" style={{...inputStyle,marginTop:6}}/></label>
      <label>Minimum lifetime spend<input name="minSpend" type="number" min="0" value={minSpend} onChange={e=>setMinSpend(e.target.value)} placeholder="Amount in INR" style={{...inputStyle,marginTop:6}}/></label>
      <label>Last order<select name="lastOrderDays" value={lastOrderDays} onChange={e=>setLastOrderDays(e.target.value)} style={{...inputStyle,marginTop:6}}>
        <option value="">Any time</option><option value="30">Last 30 days</option><option value="60">Last 60 days</option><option value="90">Last 90 days</option><option value="180">Last 180 days</option><option value="365">Last 365 days</option>
      </select></label>
      <AudienceAutocompleteField kind="product" label="Purchased product" name="productQuery" value={productQuery} onChange={setProductQuery} placeholder="Start typing a product title" inputStyle={inputStyle}/>
      <AudienceAutocompleteField kind="collection" label="Purchased collection" name="collectionQuery" value={collectionQuery} onChange={setCollectionQuery} placeholder="Start typing a collection title" inputStyle={inputStyle}/>
      <label style={{display:"flex",gap:8,alignItems:"center"}}><input type="checkbox" checked={orderedOnly} onChange={e=>setOrderedOnly(e.target.checked)}/> Customers who have ordered</label>
      <input type="hidden" name="ordered" value={String(orderedOnly)}/>
      <div style={{display:"flex",gap:8,alignItems:"end"}}><button type="submit" className="bc-progress-button" aria-busy={navigation.state !== "idle"} style={{...style,background:"var(--bc-primary)",borderColor:"var(--bc-primary)",color:"var(--bc-primary-contrast)"}} disabled={navigation.state !== "idle"}>{navigation.state === "idle" ? "Apply filters" : "Applying…"}</button><Link to="/app/campaigns" onClick={()=>{setQuery("");setOrderedOnly(true);setMinOrders("");setMaxOrders("");setMinSpend("");setLastOrderDays("");setProductQuery("");setCollectionQuery("");setSelected([]);setSelectAllMatching(false);}} style={{...style,textDecoration:"none"}}>Clear filters</Link></div>
      <div style={{gridColumn:"1 / -1",fontSize:12,color:"var(--bc-muted)"}}>Product and collection filters use synced Shopify line-item IDs, titles and collections. Partial matches ignore uppercase/lowercase. Orders available through Shopify&apos;s standard access or the historic CSV data are included where their line-item details support the selected filter.</div>
    </Form>
    <fetcher.Form method="post" onSubmit={e=>{if((selectAllMatching&&dirtyFilters)||!window.confirm("Save a campaign for the selected audience? Only recipients with verified WhatsApp opt-in are eligible.")){e.preventDefault();return;}}}>
      <input type="hidden" name="intent" value="create-campaign"/><input type="hidden" name="selectAllMatching" value={String(selectAllMatching)}/><input type="hidden" name="audienceSearch" value={query}/><input type="hidden" name="orderedOnly" value={String(orderedOnly)}/>
      <input type="hidden" name="minOrders" value={minOrders}/><input type="hidden" name="maxOrders" value={maxOrders}/><input type="hidden" name="minSpend" value={minSpend}/><input type="hidden" name="lastOrderDays" value={lastOrderDays}/><input type="hidden" name="productQuery" value={productQuery}/><input type="hidden" name="collectionQuery" value={collectionQuery}/>
      {selected.map(id=><input key={id} type="hidden" name="customerId" value={id}/>)}
      <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center",marginBottom:10}}><button type="button" style={style} onClick={()=>{setSelected(data.customers.map(c=>c.id));setSelectAllMatching(true)}}>Select all matching ({data.customerCount} customers)</button><span style={{fontSize:13,color:"var(--bc-muted)"}}>{data.eligibleCount} Shopify WhatsApp subscribers</span><button type="button" style={style} onClick={()=>{setSelected([]);setSelectAllMatching(false)}}>Clear selection</button><strong>{selectAllMatching?data.customerCount:selected.length} selected</strong></div>
      {data.nextCursor && <div style={{display:"flex",justifyContent:"flex-end",marginBottom:10}}><Link to={`?${nextPageParams.toString()}`} style={{...style,textDecoration:"none"}}>Next {AUDIENCE_PAGE_SIZE} customers →</Link></div>}
      <div style={{overflowX:"auto",border:"1px solid var(--bc-border)",borderRadius:8,marginBottom:20}}><table style={{borderCollapse:"collapse",width:"100%",minWidth:900}}><thead><tr>{["Select","Customer","Email","Phone","Orders","Latest order","WhatsApp consent"].map(x=><th key={x} style={{padding:10,textAlign:"left",background:"var(--bc-surface-muted)"}}>{x}</th>)}</tr></thead><tbody>{data.customers.map(c=><tr key={c.id} style={{borderTop:"1px solid var(--bc-border)"}}><td style={{padding:10}}><input type="checkbox" checked={selectAllMatching||selected.includes(c.id)} disabled={selectAllMatching} onChange={e=>{setSelectAllMatching(false);setSelected(old=>e.target.checked?[...new Set([...old,c.id])]:old.filter(id=>id!==c.id))}}/></td><td style={{padding:10}}>{[c.firstName,c.lastName].filter(Boolean).join(" ")||"Unnamed"}</td><td style={{padding:10}}>{c.email||"—"}</td><td style={{padding:10}}>{c.phone||"—"}</td><td style={{padding:10}}>{c.numberOfOrders}</td><td style={{padding:10}}>{c.latestOrder?.orderName||"—"}</td><td style={{padding:10}}><strong>{c.whatsappOptOutAt ? "Suppressed" : c.whatsappConsentState}</strong><div style={{fontSize:12,color:"var(--bc-muted)"}}>{c.whatsappConsentUpdatedAt ? indiaTime(c.whatsappConsentUpdatedAt,true) : "No Shopify consent record"}</div></td></tr>)}</tbody></table></div>
      <h2>Create campaign</h2><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(260px,1fr))",gap:12}}>
      <label>Campaign name<input name="name" value={name} onChange={e=>setName(e.target.value)} style={{...style,width:"100%",marginTop:6}}/></label>
      <label>Approved template<select name="templateId" value={chosenTemplate} onChange={e=>{setChosenTemplate(e.target.value);setVariableMapping({});setCustomMapping({});}} style={{...style,width:"100%",marginTop:6}}>{data.templates.map(t=><option key={t.id} value={t.id}>{t.name} · {t.language}</option>)}</select></label>
      <label>Schedule in IST (blank = queue now)<input type="datetime-local" name="scheduledAt" value={scheduledAt} onChange={e=>setScheduledAt(e.target.value)} style={{...style,width:"100%",marginTop:6}}/></label>
      {requirements?.header?.format==="IMAGE"&&<div style={{display:"grid",gap:8}}>
        <label>Image header<input name="mediaUrl" value={mediaUrl} onChange={e=>setMediaUrl(e.target.value)} placeholder="Paste a public HTTPS image URL" style={{...inputStyle,marginTop:6}}/></label>
        <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}><button type="button" style={style} onClick={pickShopifyImage} disabled={imagePickerBusy || imageFetcher.state!=="idle"}>{imagePickerBusy || imageFetcher.state!=="idle" ? "Opening Shopify Files…" : "Choose from Shopify Files"}</button><small style={{color:"var(--bc-muted)"}}>Uses your store&apos;s native Files picker</small></div>
        {imagePickerError && <p role="alert" style={{color:"var(--bc-danger)",margin:0}}>{imagePickerError}</p>}
      </div>}
      </div>
      {requirements?.unsupported&&<p style={{color:"var(--bc-danger)"}}>Current sender does not support this template: {requirements.unsupported}</p>}
      {requirements&&<div style={{marginTop:16,padding:14,border:"1px solid var(--bc-border)",borderRadius:8}}>
        <h3>Choose what each variable means</h3>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(300px,1fr))",gap:12}}>
          <div>{templateFields(requirements).filter(f=>f.key!=="image").map(f=>{
            const k=campaignKey(f.key);
            const source=variableMapping[k]||"firstName";
            return <div key={k} style={{display:"grid",gap:6,marginBottom:12}}>
              <label>{f.label}
                <select name={"map_"+k} value={source} style={inputStyle}
                  onChange={e=>setVariableMapping({...variableMapping,[k]:e.target.value})}>
                  {customerFields.map(([id,labelKey,label])=><option key={labelKey} value={id}>{label}</option>)}
                </select>
              </label>
              {source==="custom"&&<input name={"custom_"+k} required maxLength={1024} style={inputStyle}
                value={customMapping[k]??""} placeholder="Custom text"
                onChange={e=>setCustomMapping({...customMapping,[k]:e.target.value})}/>}
            </div>;
          })}</div>
          <aside style={{border:"1px solid var(--bc-border)",borderRadius:12,background:"var(--bc-surface-muted)",padding:12,alignSelf:"start",position:"sticky",top:16}}>
            <label><input type="checkbox" disabled={!data.customers.length} checked={showValues}
              onChange={event=>setShowValues(event.target.checked)}/> Show customer values</label>
            <label style={{display:"grid",gap:6,marginTop:10}}>Preview with Shopify customer
              <select value={previewCustomer?.id ?? ""} onChange={event=>{setShowValues(true);setPreviewCustomerId(event.target.value)}} style={inputStyle} disabled={data.customers.length===0}>
                {data.customers.length===0 && <option value="">No synced customers available</option>}
                {data.customers.map(customer=><option key={customer.id} value={customer.id}>{[customer.firstName,customer.lastName].filter(Boolean).join(" ") || customer.email || customer.phone || "Unnamed customer"}</option>)}
              </select>
            </label>
            <MessagePreview content={requirements} resolve={previewValue} image={mediaUrl} alt={imageAlt}/>
            <small>{showValues?"Unresolved fields stay highlighted. Recipients with missing values are skipped.":"Variable labels show what will be personalised."}</small>
          </aside>
        </div>
      </div>}
      {selectAllMatching&&dirtyFilters&&<p role="alert">Apply the changed filters and select the audience again before saving.</p>}
      <button className="bc-progress-button" aria-busy={fetcher.state!=="idle"} style={{...style,marginTop:16,background:"var(--bc-primary)",borderColor:"var(--bc-primary)",color:"var(--bc-primary-contrast)"}} disabled={navigation.state!=="idle"||(selectAllMatching&&dirtyFilters)||(!selectAllMatching&&!selected.length)||!template||Boolean(requirements?.unsupported)||fetcher.state!=="idle"}>{fetcher.state!=="idle" ? "Saving campaign…" : "Save / schedule campaign"}</button>
    </fetcher.Form>
    {controlFetcher.data?.success && <p role="status" style={{color:"var(--bc-success)"}}>{controlFetcher.data.success}</p>}
    {controlFetcher.data?.error && <p role="alert" style={{color:"var(--bc-danger)"}}>{controlFetcher.data.error}</p>}
    <h2 style={{marginTop:32}}>Campaign management</h2>
    <p style={{fontSize:12,color:"var(--bc-muted)"}}>Pause stops the worker from claiming more recipients. Delete removes the campaign and its recipient/queue records; actual WhatsApp messages remain in Message Logs and Inbox for an auditable communication history.</p>
    <div style={{overflowX:"auto"}}><table style={{width:"100%",borderCollapse:"collapse",minWidth:980}}><thead><tr>{["Campaign","Status","Audience","Schedule","Recipient states","Controls"].map(x=><th key={x} style={{padding:10,textAlign:"left",background:"var(--bc-surface-muted)"}}>{x}</th>)}</tr></thead><tbody>{data.campaigns.map(c=><tr key={c.id} style={{borderTop:"1px solid var(--bc-border)",verticalAlign:"top"}}>
      <td style={{padding:10}}><Link to={"/app/logs?source=campaign&campaignId="+encodeURIComponent(c.id)}>{c.name}</Link><div style={{fontSize:12,color:"var(--bc-muted)"}}>{c.templateName} · {c.templateLanguage}</div></td>
      <td style={{padding:10}}>{c.status}</td>
      <td style={{padding:10}}>{c.audienceCount}</td>
      <td style={{padding:10}}>{c.scheduledAt?indiaTime(c.scheduledAt):"Immediate"}</td>
      <td style={{padding:10}}><strong>Est. spend {c.spend}</strong>
        <div>Sent {c.sent} · Delivered {c.delivered} · Read {c.counts.READ??0}</div>
        <div>Failed {c.counts.FAILED??0} · Queued {c.counts.QUEUED??0} · Review {c.counts.NEEDS_REVIEW??0}</div></td>
      <td style={{padding:10,minWidth:240}}>
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:8}}>
          <button type="button" style={style} onClick={()=>reuseCampaign(c)}>Duplicate</button>
          {data.campaignSendingEnabled && ["DRAFT","QUEUED","SCHEDULED","PAUSED","SENDING"].includes(c.status) && Number(c.counts.QUEUED ?? 0) > 0 && <button type="button" style={{...style,background:"var(--bc-primary)",color:"var(--bc-primary-contrast)",borderColor:"var(--bc-primary)"}} disabled={controlFetcher.state!=="idle"} onClick={()=>setPendingCampaignAction({intent:"send-now",campaignId:c.id,campaignName:c.name,queuedCount:Number(c.counts.QUEUED ?? 0),scheduledAt:c.scheduledAt})}>{c.status==="SENDING"?"Resume queued":"Send now"}</button>}
          {["QUEUED","SCHEDULED","SENDING"].includes(c.status) && <controlFetcher.Form method="post"><input type="hidden" name="intent" value="pause-campaign"/><input type="hidden" name="campaignId" value={c.id}/><button type="submit" style={style} disabled={controlFetcher.state!=="idle"}>Pause</button></controlFetcher.Form>}
          {c.status==="PAUSED" && <controlFetcher.Form method="post"><input type="hidden" name="intent" value="resume-campaign"/><input type="hidden" name="campaignId" value={c.id}/><button type="submit" style={style} disabled={controlFetcher.state!=="idle"}>Resume</button></controlFetcher.Form>}
          {["QUEUED","SCHEDULED","SENDING","PAUSED","PREPARING"].includes(c.status) && <button type="button" style={style} disabled={controlFetcher.state!=="idle"} onClick={()=>setPendingCampaignAction({intent:"cancel-campaign",campaignId:c.id,campaignName:c.name})}>Cancel</button>}
          <button type="button" style={{...style,color:"var(--bc-danger)",borderColor:"var(--bc-danger-border)"}} disabled={controlFetcher.state!=="idle"} onClick={()=>setPendingCampaignAction({intent:"delete-campaign",campaignId:c.id,campaignName:c.name})}>Delete</button>
        </div>
        {["QUEUED","SCHEDULED","PAUSED"].includes(c.status) && <details>
          <summary style={{cursor:"pointer",fontSize:12,color:"var(--bc-link)"}}>Edit name / schedule</summary>
          <controlFetcher.Form method="post" style={{display:"grid",gap:6,marginTop:8}}>
            <input type="hidden" name="intent" value="update-campaign"/><input type="hidden" name="campaignId" value={c.id}/>
            <label style={{display:"grid",gap:4,fontSize:12}}>Campaign name<input name="name" defaultValue={c.name} maxLength={120} required style={inputStyle}/></label>
            <label style={{display:"grid",gap:4,fontSize:12}}>Schedule in IST (blank = queue immediately after resuming)<input name="scheduledAt" type="datetime-local" defaultValue={scheduleInput(c.scheduledAt)} style={inputStyle}/></label>
            <button type="submit" style={style} disabled={controlFetcher.state!=="idle"}>Save changes</button>
          </controlFetcher.Form>
        </details>}
      </td>
    </tr>)}</tbody></table></div>
    <p role="status" style={{fontSize:12,marginTop:20,color:data.campaignSendingEnabled?"var(--bc-success)":"var(--bc-danger)"}}>
      {data.campaignSendingEnabled
        ? "WhatsApp campaign sending is ON. Send now queues the selected campaign for the next worker cycle. Scheduled campaigns wait for their scheduled time."
        : data.devLocked ? "Dev is isolated. You can save campaigns, but live sending stays off." : "WhatsApp campaign sending is OFF. Campaigns can be saved. Enable campaign sending in Settings to allow background delivery."}
    </p>
    {pendingCampaignAction && (
      <div
        className="bc-confirm-overlay"
        role="presentation"
        onMouseDown={event => {
          if (event.target === event.currentTarget && controlFetcher.state === "idle") {
            setPendingCampaignAction(null);
          }
        }}
      >
        <section
          className="bc-confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="bc-campaign-confirm-title"
          aria-describedby="bc-campaign-confirm-description"
        >
          <div className="bc-confirm-icon" aria-hidden="true">
            {pendingCampaignAction.intent === "delete-campaign" ? "!" : pendingCampaignAction.intent === "send-now" ? "▶" : "Ⅱ"}
          </div>
          <p className="bc-confirm-eyebrow">Campaign action</p>
          <h2 id="bc-campaign-confirm-title">
            {pendingCampaignAction.intent === "send-now" ? "Send this campaign now?" : pendingCampaignAction.intent === "delete-campaign" ? "Delete this campaign?" : "Cancel this campaign?"}
          </h2>
          <p id="bc-campaign-confirm-description">
            <strong>{pendingCampaignAction.campaignName}</strong>
            {pendingCampaignAction.intent === "send-now"
              ? ` will queue delivery on the next worker cycle for up to ${pendingCampaignAction.queuedCount ?? 0} queued recipients. This overrides any scheduled time. The worker rechecks each recipient's live WhatsApp subscription, phone number, and suppression status before sending.`
              : pendingCampaignAction.intent === "delete-campaign"
                ? " and its recipient/queue records will be permanently deleted. Sent WhatsApp messages and delivery history will remain in Message Logs and Inbox."
                : " will stop sending remaining queued recipients. A message already in flight may still finish."}
          </p>
          <div className="bc-confirm-actions">
            <button
              type="button"
              className="bc-button"
              onClick={() => setPendingCampaignAction(null)}
              disabled={controlFetcher.state !== "idle"}
            >
              Go back
            </button>
            <controlFetcher.Form
              method="post"
              onSubmit={() => setPendingCampaignAction(null)}
            >
              <input type="hidden" name="intent" value={pendingCampaignAction.intent} />
              <input type="hidden" name="campaignId" value={pendingCampaignAction.campaignId} />
              {pendingCampaignAction.intent === "cancel-campaign" ? (
                <button type="submit" className="bc-button bc-button-primary" disabled={controlFetcher.state !== "idle"}>Cancel campaign</button>
              ) : (
                <HoldConfirmButton
                    key={pendingCampaignAction.intent + pendingCampaignAction.campaignId}
                    className={pendingCampaignAction.intent === "delete-campaign" ? "bc-button bc-button-danger" : "bc-button bc-button-primary"}
                    disabled={controlFetcher.state !== "idle"}
                  >
                    {pendingCampaignAction.intent === "send-now" ? "Hold to start sending" : "Hold to delete"}
                </HoldConfirmButton>
              )}
            </controlFetcher.Form>
          </div>
          {pendingCampaignAction.intent !== "cancel-campaign" && <small className="bc-hold-help" id="bc-hold-help">Hold for 1 second, then release. Keyboard: Enter or Space.</small>}
        </section>
      </div>
    )}
  </div></s-page>;
}


export function ErrorBoundary() {
  const error = useRouteError();
  const status = isRouteErrorResponse(error) ? error.status : 500;
  // Do not render an upstream HTML document, tokens, or raw provider error data.
  const temporarilyUnavailable = status === 503 || status === 502 || status === 504;
  console.error("Customer & Campaign Center route error", { status });
  return (
    <s-page inlineSize="large" heading="Customer &amp; Campaign Center">
      <div role="alert" style={{ maxWidth: 760, margin: "0 auto", padding: 24, color:"var(--bc-text)" }}>
        <h2>Customer &amp; Campaign Center could not load</h2>
        <p style={{color:"var(--bc-muted)"}}>{temporarilyUnavailable ? "The app server is temporarily unavailable. Please try again shortly." : "The page ran into a problem. Please reload it to try again."} (Error {status})</p>
        <button type="button" onClick={() => window.location.reload()} style={{padding:10,borderRadius:8,border:"1px solid var(--bc-border)",background:"var(--bc-primary)",color:"var(--bc-primary-contrast)"}}>Reload page</button>
        <p style={{color:"var(--bc-muted)"}}>This page error does not delete your saved customer or order records.</p>
      </div>
    </s-page>
  );
}
