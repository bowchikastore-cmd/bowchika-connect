import prisma from "./db.server";
import {unauthenticated} from "./shopify.server";
import {upsertMirrorRows} from "./mirror-sync.server";
import {normalizeE164Phone} from "./whatsapp-shared";
import {buildUpdatedAtSearchQuery,getIncrementalSyncSince} from "./shopify-sync.shared";
import {
  previewCheckoutDeduplicationBatch,
  reconcileHistoricalAbandonedCheckoutsBatch,
  shouldPollAbandonedCheckouts,
  syncAbandonedCheckoutsBatch,
} from "./abandoned-checkout.server";
import {isShipmentReconciliationDue,reconcileActiveShipmentsBatch,shouldReconcileShipments} from "./shipment-reconciliation.server";
type Admin=Awaited<ReturnType<typeof unauthenticated.admin>>["admin"];
type SyncIntent="sync"|"sync-incremental"|"sync-next";
const json=(body:object,status=200)=>Response.json(body,{status});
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


export async function runShopifySyncBatch(shop:string,admin:Admin,intent:SyncIntent,jobId=shop,backgroundOnly=false) {
    let job = await prisma.shopifySyncJob.findUnique({ where: { id: shop } });

    if (intent === "sync-incremental") {
      if (!job || job.status !== "COMPLETED" || !job.completedAt) {
        return json({ error: "Complete the initial full Shopify sync before starting incremental sync." }, 409);
      }
      const incrementalSince = getIncrementalSyncSince(job.completedAt);
      const started=await prisma.shopifySyncJob.updateMany({
        where: { id: shop, shop, status:"COMPLETED", completedAt:job.completedAt },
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
      if(started.count!==1)return json({error:"A sync has already started."},409);
      job=await prisma.shopifySyncJob.findUnique({where:{id:shop}});
    } else if (intent === "sync") {
      if (job?.status === "COMPLETED") {
        const started=await prisma.shopifySyncJob.updateMany({
          where:{id:shop,shop,status:"COMPLETED",completedAt:job.completedAt},
          data:{mode:"FULL",incrementalSince:null,status:"RUNNING",phase:"CUSTOMERS",customerCursor:null,orderCursor:null,customersProcessed:0,ordersProcessed:0,ordersSkipped:0,ordersUnlinked:0,customerPages:0,orderPages:0,lastError:null,leaseToken:null,leaseExpiresAt:null,startedAt:new Date(),completedAt:null},
        });
        if(started.count!==1)return json({error:"A sync has already started."},409);
        job=await prisma.shopifySyncJob.findUnique({where:{id:shop}});
      } else if(!job) {
        job = await prisma.shopifySyncJob.upsert({
          where: { id: shop },
          create: {
            id: shop,
            shop,
            mode: "FULL",
            status: "RUNNING",
            phase: "CUSTOMERS",
          },
          update: {},
        });
      }
    } else if (!job || job.status !== "RUNNING" || jobId !== shop) {
      return json({ error: "No resumable Shopify sync job was found. Start a new sync." }, 409);
    }

    if(backgroundOnly&&job?.mode!=="INCREMENTAL")return json({error:"No incremental sync is due."},409);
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
        ...(backgroundOnly?{mode:"INCREMENTAL"}:{}),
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
      console.error("Shopify customer/order sync batch failed");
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

// No initial full sync, no sending, no customer data in queue messages.
// One bounded batch per invocation; the existing durable lease prevents overlap.
export async function runScheduledShopifySync(shop:string,now=new Date()) {
  const job=await prisma.shopifySyncJob.findUnique({where:{id:shop}});
  if(job&&job.shop!==shop)return {processed:0,dueCount:0,disabled:true};
  if(job?.leaseExpiresAt&&job.leaseExpiresAt>now)return {processed:0,dueCount:0};
  if(job?.status==="RUNNING"&&job.mode!=="INCREMENTAL")return {processed:0,dueCount:0,disabled:true};

  const runPeriodicPollers = async () => {
    let processed = 0;
    let dueCount = 0;
    const shipmentMode = await shouldReconcileShipments(prisma, shop);
    if (shipmentMode) {
      const shipmentState = await prisma.shopifyShipmentSyncState.findUnique({ where: { shop } });
      if (isShipmentReconciliationDue(shipmentState, now)) {
        const { admin } = await unauthenticated.admin(shop);
        const res = await reconcileActiveShipmentsBatch(prisma, shop, admin, { mode: shipmentMode, maxPages: 2, now });
        if (res.scanned > 0 || res.events > 0 || res.hasMore) processed = 1;
        if (res.hasMore) dueCount = 1;
      }
    }
    // Decouple abandoned checkout data collection from automation sending:
    // keep Shopify mirror & historical backfill synced even while sending is OFF (mode: null).
    const checkoutMode = await shouldPollAbandonedCheckouts(prisma, shop);
    const hasShopSession = Boolean(checkoutMode || job || await prisma.session.findFirst({ where: { shop }, select: { id: true } }));
    if (hasShopSession) {
      const state = await prisma.shopifyAbandonedCheckoutSyncState.findUnique({ where: { shop } });
      const resumingSweep = Boolean(state?.cursor && state.windowSince);
      const intervalElapsed = !state?.lastCompletedAt || now.getTime() - state.lastCompletedAt.getTime() >= 15 * 60_000;
      const backoffBlocked = Boolean(state?.nextAttemptAt && state.nextAttemptAt > now);
      if (!backoffBlocked && (resumingSweep || intervalElapsed)) {
        const { admin } = await unauthenticated.admin(shop);
        const checkoutSync = await syncAbandonedCheckoutsBatch(prisma, shop, admin, { mode: checkoutMode, maxPages: 1, now });
        if (checkoutSync.synced > 0 || checkoutSync.hasMore) processed = 1;
        if (checkoutSync.hasMore) dueCount = 1;
      } else if (!backoffBlocked && !state?.backfillCompletedAt) {
        const { admin } = await unauthenticated.admin(shop);
        const backfillRes = await reconcileHistoricalAbandonedCheckoutsBatch(prisma, shop, admin, { maxPages: 1, now });
        if (backfillRes.synced > 0 || backfillRes.hasMore) processed = 1;
        if (backfillRes.hasMore) dueCount = 1;
      } else if (!backoffBlocked && !state?.dedupeDryRunAt) {
        // Non-destructive dry-run scan only; merges remain gated behind merchant review & approval.
        const dryRunRes = await previewCheckoutDeduplicationBatch(prisma, shop, { batchSize: 25, now });
        if (dryRunRes.scanned > 0 || dryRunRes.hasMore) processed = 1;
        if (dryRunRes.hasMore) dueCount = 1;
      }
    }
    return { processed, dueCount };
  };

  if(!job){
    const polled = await runPeriodicPollers();
    return polled.processed > 0 || polled.dueCount > 0 ? polled : {processed:0,dueCount:0,disabled:true};
  }
  if(job.status==="COMPLETED"&&(!job.completedAt||now.getTime()-job.completedAt.getTime()<60*60*1000)) {
    return runPeriodicPollers();
  }
  if(job.status!=="RUNNING"&&job.status!=="COMPLETED")return {processed:0,dueCount:0,disabled:true};
  const polled = await runPeriodicPollers();
  const {admin}=await unauthenticated.admin(shop);
  const response=await runShopifySyncBatch(shop,admin,job.status==="COMPLETED"?"sync-incremental":"sync-next",shop,true);
  if(response.status===409)return polled;
  if(!response.ok)throw new Error("Shopify reconciliation batch failed");
  const data=await response.json() as {hasMore?:boolean};
  return {processed:1,dueCount:data.hasMore||polled.dueCount>0?1:0};
}
