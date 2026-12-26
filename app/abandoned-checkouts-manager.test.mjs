import assert from "node:assert/strict";
import { buildSchema, parse, validate } from "graphql";
import prisma from "./db.server.ts";
import {
  auditAbandonedCheckouts,
  deleteCheckoutCustomerData,
  exportAbandonedCheckoutsCsv,
  getAbandonedCheckoutDetail,
  listAbandonedCheckouts,
  recordVerifiedCheckoutConsent,
  revokeCheckoutConsent,
  runCheckoutRetentionSweep,
  saveCheckoutRetentionSettings,
} from "./abandoned-checkouts-manager.server.ts";
import {
  ABANDONED_CHECKOUT_GRAPHQL_QUERIES,
  applyCheckoutDeduplicationBatch,
  cancelAbandonedCheckoutJobsForOrder,
  enrichCheckoutContactsBatch,
  previewCheckoutDeduplicationBatch,
  reconcileHistoricalAbandonedCheckoutsBatch,
  shouldPollAbandonedCheckouts,
  syncAbandonedCheckoutsBatch,
  upsertAbandonedCheckoutAndPlan,
} from "./abandoned-checkout.server.ts";
import { extractCheckoutSnapshotFromWebhook } from "./shopify-lifecycle.server.ts";

const shop = "bowchika-ac-mgr-test.myshopify.com";
const minsAgo = (m) => new Date(Date.now() - m * 60_000);
const daysAgo = (d) => new Date(Date.now() - d * 86_400_000);

async function cleanupShop() {
  await prisma.whatsAppMessageStatusEvent.deleteMany({ where: { shop } });
  await prisma.whatsAppMessage.deleteMany({ where: { shop } });
  await prisma.whatsAppConversation.deleteMany({ where: { shop } });
  await prisma.automationTestJob.deleteMany({ where: { shop } });
  await prisma.automationWorkflowDraft.deleteMany({ where: { shop } });
  await prisma.approvedWhatsAppTemplate.deleteMany({ where: { shop } });
  await prisma.shopifyCheckoutHistoryEvent.deleteMany({ where: { shop } });
  await prisma.whatsAppConsentAuditEvent.deleteMany({ where: { shop } });
  await prisma.shopifyAbandonedCheckoutMirror.deleteMany({ where: { shop } });
  await prisma.shopifyAbandonedCheckoutSyncState.deleteMany({ where: { shop } });
  await prisma.shopifyOrderMirror.deleteMany({ where: { shop } });
  await prisma.shopifyCustomerMirror.deleteMany({ where: { shop } });
  await prisma.whatsAppContactSuppression.deleteMany({ where: { shop } });
  await prisma.whatsAppTransactionalPermission.deleteMany({ where: { shop } });
  await prisma.whatsAppDeliverySettings.deleteMany({ where: { shop } });
}

const shopifyAbandonedCheckoutSchema = buildSchema(`
  scalar DateTime
  scalar URL
  scalar Decimal
  scalar UnsignedInt64

  enum AbandonedCheckoutSortKeys {
    CREATED_AT
    ID
    RELEVANCE
  }

  enum CustomerMarketingConsentState {
    NOT_SUBSCRIBED
    PENDING
    SUBSCRIBED
    UNSUBSCRIBED
    REDACTED
    INVALID
  }

  type PageInfo {
    hasNextPage: Boolean!
    hasPreviousPage: Boolean!
    startCursor: String
    endCursor: String
  }

  type MoneyV2 {
    amount: Decimal!
    currencyCode: String!
  }

  type MoneyBag {
    shopMoney: MoneyV2!
    presentmentMoney: MoneyV2!
  }

  type MailingAddress {
    phone: String
    firstName: String
    lastName: String
    address1: String
    city: String
    country: String
  }

  type CustomerEmailAddress {
    emailAddress: String
  }

  type CustomerConsentState {
    state: CustomerMarketingConsentState
    updatedAt: DateTime
  }

  type CustomerPhoneNumber {
    phoneNumber: String
    whatsAppMarketingConsent: CustomerConsentState
  }

  type Customer {
    id: ID!
    firstName: String
    lastName: String
    numberOfOrders: UnsignedInt64!
    amountSpent: MoneyV2!
    defaultEmailAddress: CustomerEmailAddress
    defaultPhoneNumber: CustomerPhoneNumber
  }

  type AbandonedCheckoutLineItem {
    id: ID!
    title: String!
    quantity: Int!
  }

  type AbandonedCheckoutLineItemConnection {
    nodes: [AbandonedCheckoutLineItem!]!
  }

  type AbandonedCheckout {
    id: ID!
    createdAt: DateTime!
    updatedAt: DateTime!
    completedAt: DateTime
    abandonedCheckoutUrl: URL!
    totalPriceSet: MoneyBag!
    shippingAddress: MailingAddress
    billingAddress: MailingAddress
    customer: Customer
    lineItems(first: Int): AbandonedCheckoutLineItemConnection!
  }

  type AbandonedCheckoutConnection {
    pageInfo: PageInfo!
    nodes: [AbandonedCheckout!]!
  }

  type Query {
    abandonedCheckouts(
      first: Int
      after: String
      sortKey: AbandonedCheckoutSortKeys
      query: String
    ): AbandonedCheckoutConnection!
  }
`);

async function run() {
  await cleanupShop();
  const now = new Date();

  try {
    // 0. Validate both production GraphQL queries against Shopify Admin GraphQL schema (catches unsupported top-level email/phone or bad nested fields).
    for (const [label, querySource] of Object.entries(ABANDONED_CHECKOUT_GRAPHQL_QUERIES)) {
      const stripped = querySource.replace(/^#graphql\s*/i, "");
      const ast = parse(stripped);
      const schemaErrors = validate(shopifyAbandonedCheckoutSchema, ast);
      assert.deepEqual(
        schemaErrors.map((e) => e.message),
        [],
        `ABANDONED_CHECKOUT_GRAPHQL_QUERIES.${label} must have zero GraphQL schema errors`,
      );
      assert.equal(
        /\n\s*(email|phone)\s*\n/.test(stripped),
        false,
        `ABANDONED_CHECKOUT_GRAPHQL_QUERIES.${label} must not request unsupported top-level email/phone fields on AbandonedCheckout`,
      );
    }
    // 1. Anonymous vs Identifiable & zero contact/source fabrication
    const anonWebhook = extractCheckoutSnapshotFromWebhook({
      token: "chk_anon_1",
      total_price: "799.00",
      currency: "INR",
      line_items: [{ title: "Bowchika Scarf", quantity: 1 }],
      created_at: minsAgo(120).toISOString(),
      updated_at: minsAgo(120).toISOString(),
    });
    assert.ok(anonWebhook);
    assert.equal(anonWebhook.source, "SHOPIFY_WEBHOOK");
    assert.equal(anonWebhook.dropOffStage, "ANONYMOUS");
    assert.equal(anonWebhook.customerPhone, null);
    assert.equal(anonWebhook.customerEmail, null);

    await prisma.$transaction((tx) => upsertAbandonedCheckoutAndPlan(tx, shop, anonWebhook, null, minsAgo(120)));

    // Out-of-order contact recovery: newer anonymous checkout followed by an older
    // identifiable event. Never regress price, items or abandonment timestamp.
    const staleContact = extractCheckoutSnapshotFromWebhook({
      token:"chk_stale_contact_1", phone:"", email:"",
      customer:{phone:"+919000000991",email:"checkout-stale@test.invalid",first_name:"Test"},
      total_price:"199", currency:"INR", line_items:[{title:"Older item",quantity:1}],
      created_at:minsAgo(180).toISOString(),updated_at:minsAgo(150).toISOString(),
    });
    assert.equal(staleContact.customerPhone,"+919000000991");
    assert.equal(staleContact.customerEmail,"checkout-stale@test.invalid");
    const newer = {...staleContact,customerPhone:null,customerEmail:null,customerName:null,
      totalPrice:999,lineItemsJson:JSON.stringify([{title:"Newest item",quantity:1}]),
      updatedAtShopify:minsAgo(100),dropOffStage:"ANONYMOUS"};
    await prisma.$transaction(tx=>upsertAbandonedCheckoutAndPlan(tx,shop,newer,null,minsAgo(100)));
    await prisma.$transaction(tx=>upsertAbandonedCheckoutAndPlan(tx,shop,staleContact,null,now));
    const enriched = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({where:{id:staleContact.id}});
    assert.equal(enriched.customerPhone,"+919000000991");
    assert.equal(enriched.customerEmail,"checkout-stale@test.invalid");
    assert.equal(enriched.anonymousSession,false);
    assert.equal(enriched.isIdentifiable,true);
    assert.equal(enriched.dropOffStage,"CONTACT_INFO");
    assert.equal(enriched.totalPrice,999);
    assert.equal(enriched.lineItemsJson,newer.lineItemsJson);
    assert.equal(enriched.updatedAtShopify.toISOString(),newer.updatedAtShopify.toISOString());
    assert.equal(await prisma.automationTestJob.count({where:{shop,checkoutId:staleContact.id}}),0);
    await prisma.shopifyCheckoutHistoryEvent.deleteMany({where:{shop,checkoutId:staleContact.id}});
    await prisma.shopifyAbandonedCheckoutMirror.delete({where:{id:staleContact.id}});

    // 2. Identifiable checkout webhook + Razorpay explicit metadata + GraphQL canonical dedupe
    const nativeWebhook = extractCheckoutSnapshotFromWebhook({
      id: 5001,
      token: "tok_canon_mgr",
      source_name: "web",
      customer: { id: 7001, first_name: "=CMD", last_name: "Test", email: "alice@test.invalid", phone: "+919000000801" },
      shipping_address: { phone: "+919000000801", city: "Bengaluru" },
      total_price: "1999.00",
      currency: "INR",
      line_items: [{ title: "Silk Kurta", quantity: 2 }],
      abandoned_checkout_url: "https://bowchika.in/checkouts/cn/tok_canon_mgr/recover",
      created_at: minsAgo(90).toISOString(),
      updated_at: minsAgo(60).toISOString(),
    });
    assert.ok(nativeWebhook);
    assert.equal(nativeWebhook.source, "SHOPIFY_NATIVE");
    assert.equal(nativeWebhook.dropOffStage, "SHIPPING");

    await prisma.shopifyCustomerMirror.create({
      data: {
        shop,
        id: "gid://shopify/Customer/7001",
        firstName: "=CMD",
        lastName: "Test",
        email: "alice@test.invalid",
        phone: "+919000000801",
        whatsappOptIn: false,
        whatsappConsentState: "NEVER_SUBSCRIBED",
      },
    });

    await prisma.$transaction((tx) => upsertAbandonedCheckoutAndPlan(tx, shop, nativeWebhook, null, minsAgo(60)));

    // Ensure background polling is independent even when sending is completely OFF.
    assert.equal(await shouldPollAbandonedCheckouts(prisma, shop), null);

    const mockAdmin = {
      graphql: async (query) => {
        if (String(query).includes("BowchikaAbandonedCheckouts")) {
          return {
            json: async () => ({
              data: {
                abandonedCheckouts: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "gid://shopify/AbandonedCheckout/999001",
                      createdAt: minsAgo(90).toISOString(),
                      updatedAt: minsAgo(30).toISOString(),
                      completedAt: null,
                      abandonedCheckoutUrl: "https://bowchika.in/checkouts/cn/tok_canon_mgr/recover",
                      totalPriceSet: { shopMoney: { amount: "2199.00", currencyCode: "INR" } },
                      shippingAddress: { phone: "+919000000801", firstName: "=CMD", lastName: "Test" },
                      billingAddress: { phone: null, firstName: null, lastName: null },
                      customer: {
                        id: "gid://shopify/Customer/7001",
                        firstName: "=CMD",
                        lastName: "Test",
                        defaultEmailAddress: { emailAddress: "alice@test.invalid" },
                        defaultPhoneNumber: {
                          phoneNumber: "+919000000801",
                          whatsAppMarketingConsent: { state: "NEVER_SUBSCRIBED", updatedAt: null },
                        },
                      },
                      lineItems: { nodes: [{ title: "Silk Kurta", quantity: 2 }, { title: "Dupatta", quantity: 1 }] },
                    },
                  ],
                },
              },
            }),
          };
        }
        return { json: async () => ({}) };
      },
    };

    const syncRes = await syncAbandonedCheckoutsBatch(prisma, shop, mockAdmin, { mode: null, force: true, maxPages: 2, now: minsAgo(30) });
    assert.equal(syncRes.synced, 1);
    assert.equal(syncRes.planned, 0);

    // Verify GraphQL schema/transport error handling, backoff, lease release, and recovery (with fallback URL restriction).
    const brokenAdmin = {
      graphql: async () => ({
        json: async () => ({
          errors: [{ message: "Field 'email' doesn't exist on type 'AbandonedCheckout'" }],
        }),
      }),
    };
    const errRes = await syncAbandonedCheckoutsBatch(prisma, shop, brokenAdmin, { mode: null, force: true, maxPages: 1, now: minsAgo(29) });
    assert.ok(errRes.error && errRes.error.includes("Field 'email'"));
    const backoffRes = await syncAbandonedCheckoutsBatch(prisma, shop, mockAdmin, { mode: null, maxPages: 1, now: minsAgo(28) });
    assert.equal(backoffRes.skippedBackoff, true);
    const accessDeniedUrlAdmin = {
      graphql: async (query) => {
        if (!String(query).includes("BowchikaAbandonedCheckoutsNoUrl")) {
          return {
            json: async () => ({
              errors: [{ message: "Access denied for abandonedCheckoutUrl", extensions: { code: "ACCESS_DENIED" } }],
            }),
          };
        }
        return {
          json: async () => ({
            data: {
              abandonedCheckouts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "gid://shopify/AbandonedCheckout/999002",
                    createdAt: minsAgo(40).toISOString(),
                    updatedAt: minsAgo(27).toISOString(),
                    completedAt: null,
                    totalPriceSet: { shopMoney: { amount: "899.00", currencyCode: "INR" } },
                    shippingAddress: { phone: "+919000000812", firstName: "Tara", lastName: "Roy" },
                    billingAddress: null,
                    customer: null,
                    lineItems: { nodes: [{ title: "Cotton Kurta", quantity: 1 }] },
                  },
                ],
              },
            },
          }),
        };
      },
    };
    const recoveredSync = await syncAbandonedCheckoutsBatch(prisma, shop, accessDeniedUrlAdmin, { mode: null, force: true, maxPages: 1, now: minsAgo(27) });
    assert.equal(recoveredSync.synced, 1);
    assert.equal(recoveredSync.restrictedRecoveryUrl, true);
    assert.equal(recoveredSync.error, null);
    const fallbackNode = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({ where: { id: "gid://shopify/AbandonedCheckout/999002" } });
    assert.equal(fallbackNode.customerPhone, "+919000000812");
    assert.equal(fallbackNode.customerName, "Tara Roy");
    await prisma.shopifyCheckoutHistoryEvent.deleteMany({ where: { shop, checkoutId: "gid://shopify/AbandonedCheckout/999002" } });
    await prisma.shopifyAbandonedCheckoutMirror.delete({ where: { id: "gid://shopify/AbandonedCheckout/999002" } });

    // 3. Checkpointed historical backfill + mirror deduplication & genuine customer contact enrichment (0 messages scheduled)
    let backfillCalls = 0;
    const backfillAdmin = {
      graphql: async (_query, { variables }) => {
        backfillCalls++;
        if (backfillCalls === 1) {
          assert.equal(variables.after, null);
          assert.equal(variables.query, null);
          return {
            json: async () => ({
              data: {
                abandonedCheckouts: {
                  pageInfo: { hasNextPage: true, endCursor: "bf_cur_1" },
                  nodes: [
                    {
                      id: "gid://shopify/AbandonedCheckout/80001",
                      createdAt: daysAgo(15).toISOString(),
                      updatedAt: daysAgo(15).toISOString(),
                      completedAt: null,
                      abandonedCheckoutUrl: "https://bowchika.in/checkouts/cn/tok_bf_1/recover",
                      totalPriceSet: { shopMoney: { amount: "1299.00", currencyCode: "INR" } },
                      shippingAddress: null,
                      billingAddress: { phone: "+919000000811", firstName: "Neha", lastName: "Rao" },
                      customer: null,
                      lineItems: { nodes: [{ title: "Wrap Dress", quantity: 1 }] },
                    },
                  ],
                },
              },
            }),
          };
        }
        assert.equal(variables.after, "bf_cur_1");
        return {
          json: async () => ({
            data: {
              abandonedCheckouts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          }),
        };
      },
    };
    const bf1 = await reconcileHistoricalAbandonedCheckoutsBatch(prisma, shop, backfillAdmin, { reset: true, maxPages: 1, now: minsAgo(25) });
    assert.equal(bf1.synced, 1);
    assert.equal(bf1.hasMore, true);
    const bfRow = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({ where: { id: "gid://shopify/AbandonedCheckout/80001" } });
    assert.equal(bfRow.customerPhone, "+919000000811", "Billing phone captured cleanly without fabrication");
    assert.equal(bfRow.customerName, "Neha Rao");
    const bf2 = await reconcileHistoricalAbandonedCheckoutsBatch(prisma, shop, backfillAdmin, { maxPages: 1, now: minsAgo(24) });
    assert.equal(bf2.hasMore, false);
    assert.equal(await prisma.automationTestJob.count({ where: { shop } }), 0, "Historical backfill must never schedule automation jobs");

    // Test non-destructive deduplication dry-run, fail-closed apply guard, history preservation, and non-destructive enrichment.
    await prisma.shopifyCustomerMirror.create({
      data: {
        shop,
        id: "gid://shopify/Customer/7099",
        firstName: "Legacy",
        lastName: "Buyer",
        email: "legacy@test.invalid",
        phone: "+919000000899",
        whatsappOptIn: false,
        whatsappConsentState: "NEVER_SUBSCRIBED",
      },
    });
    await prisma.shopifyAbandonedCheckoutMirror.createMany({
      data: [
        {
          id: "gid://shopify/Checkout/dup_legacy_1",
          shop,
          checkoutToken: "tok_dup_legacy",
          customerId: "gid://shopify/Customer/7099",
          customerEmail: "legacy@test.invalid",
          customerPhone: null,
          customerName: null,
          totalPrice: 1450,
          currencyCode: "INR",
          lineItemsJson: JSON.stringify([{ title: "Jumpsuit", quantity: 1 }]),
          abandonedAt: daysAgo(10),
          updatedAtShopify: daysAgo(10),
          isIdentifiable: true,
          anonymousSession: false,
        },
        {
          id: "gid://shopify/AbandonedCheckout/998877",
          shop,
          checkoutToken: "tok_dup_legacy",
          customerId: null,
          customerEmail: null,
          customerPhone: null,
          customerName: null,
          abandonedCheckoutUrl: "https://bowchika.in/checkouts/cn/tok_dup_legacy/recover",
          totalPrice: 1450,
          currencyCode: "INR",
          lineItemsJson: JSON.stringify([{ title: "Jumpsuit", quantity: 1 }]),
          abandonedAt: daysAgo(10),
          updatedAtShopify: daysAgo(9),
          isIdentifiable: false,
          anonymousSession: true,
        },
      ],
    });
    await prisma.shopifyCheckoutHistoryEvent.create({
      data: {
        shop,
        checkoutId: "gid://shopify/Checkout/dup_legacy_1",
        eventType: "WEBHOOK_CAPTURE",
        source: "SHOPIFY_WEBHOOK",
        stage: "CONTACT_INFO",
        occurredAt: daysAgo(10),
      },
    });

    // Apply fails closed before a dry-run report is completed & reviewed.
    await assert.rejects(
      () =>
        applyCheckoutDeduplicationBatch(prisma, shop, {
          staffIdentity: "shopify-staff:owner@bowchika.in",
          confirmApply: true,
          reviewConfirmed: true,
          now: minsAgo(24),
        }),
      /dry-run report before applying/,
    );

    // Non-destructive dry-run detects the duplicate group without deleting or mutating any rows.
    const dryRun = await previewCheckoutDeduplicationBatch(prisma, shop, { batchSize: 25, reset: true, now: minsAgo(23) });
    assert.equal(dryRun.report.duplicateGroupCount, 1);
    assert.equal(dryRun.report.duplicateRowCount, 1);
    assert.equal(
      await prisma.shopifyAbandonedCheckoutMirror.count({ where: { shop, checkoutToken: "tok_dup_legacy" } }),
      2,
      "Dry-run must be strictly non-destructive",
    );

    // Enrich missing contact fields non-destructively first
    const enrichRes = await enrichCheckoutContactsBatch(prisma, shop, { batchSize: 25, now: minsAgo(23) });
    assert.ok(enrichRes.enriched >= 1);

    // Apply fails closed without explicit dry-run review confirmation
    await assert.rejects(
      () =>
        applyCheckoutDeduplicationBatch(prisma, shop, {
          staffIdentity: "shopify-staff:owner@bowchika.in",
          confirmApply: true,
          reviewConfirmed: false,
          now: minsAgo(23),
        }),
      /reviewed the dry-run report/,
    );

    // Apply after reviewing dry-run preserves all checkout history + records DEDUPE_MERGED
    const applyRes = await applyCheckoutDeduplicationBatch(prisma, shop, {
      staffIdentity: "shopify-staff:owner@bowchika.in",
      confirmApply: true,
      reviewConfirmed: true,
      batchSize: 25,
      now: minsAgo(22),
    });
    assert.equal(applyRes.mergedGroups, 1);
    assert.equal(applyRes.mergedRows, 1);
    const mergedLegacy = await prisma.shopifyAbandonedCheckoutMirror.findMany({ where: { shop, checkoutToken: "tok_dup_legacy" } });
    assert.equal(mergedLegacy.length, 1);
    assert.equal(mergedLegacy[0].customerPhone, "+919000000899");
    assert.equal(mergedLegacy[0].customerName, "Legacy Buyer");
    const preservedEvents = await prisma.shopifyCheckoutHistoryEvent.findMany({
      where: { shop, checkoutId: mergedLegacy[0].id },
    });
    assert.ok(preservedEvents.some((e) => e.eventType === "WEBHOOK_CAPTURE"), "Original duplicate checkout history event preserved");
    assert.ok(preservedEvents.some((e) => e.eventType === "DEDUPE_MERGED"), "Audit merge event recorded");

    // Seed recovered Razorpay checkout with order revenue
    const rzpWebhook = extractCheckoutSnapshotFromWebhook({
      token: "tok_rzp_3",
      source_name: "razorpay_magic",
      customer: { id: 7002, first_name: "Riya", last_name: "Sen", email: "riya@test.invalid", phone: "+919000000802" },
      total_price: "3499.00",
      currency: "INR",
      line_items: [{ title: "Festive Set", quantity: 1 }],
      created_at: minsAgo(200).toISOString(),
      updated_at: minsAgo(180).toISOString(),
    });
    assert.ok(rzpWebhook);
    assert.equal(rzpWebhook.source, "RAZORPAY");
    await prisma.shopifyCustomerMirror.create({
      data: {
        shop,
        id: "gid://shopify/Customer/7002",
        firstName: "Riya",
        lastName: "Sen",
        email: "riya@test.invalid",
        phone: "+919000000802",
        whatsappOptIn: true,
        whatsappConsentState: "SUBSCRIBED",
        whatsappConsentUpdatedAt: minsAgo(300),
      },
    });
    await prisma.shopifyOrderMirror.create({
      data: {
        shop,
        id: "gid://shopify/Order/88001",
        customerId: "gid://shopify/Customer/7002",
        customerEmail: "riya@test.invalid",
        customerPhone: "+919000000802",
        orderName: "#88001",
        totalPrice: 3499,
        currencyCode: "INR",
        createdAtShopify: minsAgo(100),
      },
    });
    await prisma.$transaction((tx) => upsertAbandonedCheckoutAndPlan(tx, shop, rzpWebhook, null, minsAgo(180)));

    // 3-step jobs for delivery tracking & order/revoke cancellation
    const tpl = await prisma.approvedWhatsAppTemplate.create({
      data: { shop, metaTemplateId: "meta-ac-tpl-1", name: "bc_checkout_reminder_1_v1", language: "en", category: "MARKETING", components: "[]" },
    });
    const draft = await prisma.automationWorkflowDraft.create({
      data: { shop, name: "3-Step Recovery", category: "ABANDONED_CHECKOUT", trigger: "ABANDONED_CHECKOUT", conditionsJson: "{}", stepsJson: "[]" },
    });
    const canonRow = await prisma.shopifyAbandonedCheckoutMirror.findFirstOrThrow({ where: { shop, checkoutToken: "tok_canon_mgr" } });
    const conv = await prisma.whatsAppConversation.create({
      data: { shop, phoneNumber: "+919000000801", customerName: "=CMD Test" },
    });
    const sentMsg = await prisma.whatsAppMessage.create({
      data: {
        shop,
        conversationId: conv.id,
        direction: "OUTBOUND",
        type: "TEMPLATE",
        text: "Reminder 1",
        status: "READ",
        whatsappMessageId: "wamid.ac.step0",
        createdAt: minsAgo(25),
      },
    });
    await prisma.whatsAppMessageStatusEvent.createMany({
      data: [
        { shop, whatsappMessageId: "wamid.ac.step0", status: "SENT", eventAt: minsAgo(24) },
        { shop, whatsappMessageId: "wamid.ac.step0", status: "DELIVERED", eventAt: minsAgo(23) },
        { shop, whatsappMessageId: "wamid.ac.step0", status: "READ", eventAt: minsAgo(20) },
      ],
    });
    await prisma.automationTestJob.createMany({
      data: [
        {
          shop,
          mode: "LIVE",
          checkoutId: canonRow.id,
          customerId: "gid://shopify/Customer/7001",
          recipientPhone: "+919000000801",
          workflowId: draft.id,
          workflowRevision: 1,
          workflowName: draft.name,
          eventKey: `ABANDONED_CHECKOUT:${canonRow.id}`,
          orderId: "",
          trigger: "ABANDONED_CHECKOUT",
          templateId: tpl.id,
          templateName: tpl.name,
          stepIndex: 0,
          dueAt: minsAgo(25),
          status: "SENT",
          messageId: sentMsg.id,
        },
        {
          shop,
          mode: "LIVE",
          checkoutId: canonRow.id,
          customerId: "gid://shopify/Customer/7001",
          recipientPhone: "+919000000801",
          workflowId: draft.id,
          workflowRevision: 1,
          workflowName: draft.name,
          eventKey: `ABANDONED_CHECKOUT:${canonRow.id}`,
          orderId: "",
          trigger: "ABANDONED_CHECKOUT",
          templateId: tpl.id,
          templateName: tpl.name,
          stepIndex: 1,
          dueAt: new Date(now.getTime() + 3600_000),
          status: "QUEUED",
        },
        {
          shop,
          mode: "LIVE",
          checkoutId: "gid://shopify/Checkout/tok_rzp_3",
          customerId: "gid://shopify/Customer/7002",
          recipientPhone: "+919000000802",
          workflowId: draft.id,
          workflowRevision: 1,
          workflowName: draft.name,
          eventKey: "ABANDONED_CHECKOUT:gid://shopify/Checkout/tok_rzp_3",
          orderId: "",
          trigger: "ABANDONED_CHECKOUT",
          templateId: tpl.id,
          templateName: tpl.name,
          stepIndex: 0,
          dueAt: new Date(now.getTime() + 1800_000),
          status: "QUEUED",
        },
      ],
    });

    // 1) Separate unrelated order (customer/phone/email match ONLY, no checkoutId/checkoutToken) cancels queued reminder
    //    WITHOUT falsely marking another open checkout as recovered or attributing revenue!
    const separateJob = await prisma.automationTestJob.create({
      data: {
        shop,
        mode: "LIVE",
        checkoutId: "gid://shopify/AbandonedCheckout/80001",
        customerId: "gid://shopify/Customer/7002",
        recipientPhone: "+919000000802",
        workflowId: draft.id,
        workflowRevision: 1,
        workflowName: draft.name,
        eventKey: "ABANDONED_CHECKOUT:gid://shopify/AbandonedCheckout/80001:sep",
        orderId: "",
        trigger: "ABANDONED_CHECKOUT",
        templateId: tpl.id,
        templateName: tpl.name,
        stepIndex: 0,
        dueAt: new Date(now.getTime() + 1800_000),
        status: "QUEUED",
      },
    });
    const cancelledSeparate = await prisma.$transaction((tx) =>
      cancelAbandonedCheckoutJobsForOrder(tx, shop, {
        orderId: "gid://shopify/Order/88999",
        customerId: "gid://shopify/Customer/7002",
        phone: "+919000000802",
        email: "riya@test.invalid",
        orderTotal: 9999,
        now: minsAgo(110),
      }),
    );
    assert.equal(cancelledSeparate, 2, "Pending reminders stop on any purchase by customer/phone");
    const separateCheckoutAfter = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({
      where: { id: "gid://shopify/Checkout/tok_rzp_3" },
    });
    assert.equal(separateCheckoutAfter.completedAt, null, "Unverified order without checkout_id/checkout_token must NOT mark checkout RECOVERED");
    assert.equal(separateCheckoutAfter.recoveryOrderId, null);
    assert.equal(separateCheckoutAfter.recoveredRevenue, null);
    await prisma.automationTestJob.delete({ where: { id: separateJob.id } });

    // Re-queue reminder on tok_rzp_3 and now fire VERIFIED checkout-to-order match via checkoutToken
    await prisma.automationTestJob.updateMany({
      where: { shop, checkoutId: "gid://shopify/Checkout/tok_rzp_3", status: "CANCELLED" },
      data: { status: "QUEUED", reason: null, finishedAt: null },
    });
    const cancelledForVerifiedOrder = await prisma.$transaction((tx) =>
      cancelAbandonedCheckoutJobsForOrder(tx, shop, {
        orderId: "gid://shopify/Order/88001",
        checkoutToken: "tok_rzp_3",
        customerId: "gid://shopify/Customer/7002",
        phone: "+919000000802",
        email: "riya@test.invalid",
        orderTotal: 3499,
        now: minsAgo(100),
      }),
    );
    assert.equal(cancelledForVerifiedOrder, 1);
    const recoveredVerifiedCheckout = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({
      where: { id: "gid://shopify/Checkout/tok_rzp_3" },
    });
    assert.ok(recoveredVerifiedCheckout.completedAt, "Verified checkoutToken attributes checkout completion");
    assert.equal(recoveredVerifiedCheckout.recoveryOrderId, "gid://shopify/Order/88001");
    assert.equal(recoveredVerifiedCheckout.recoveredRevenue, 3499);

    // 4. Consent security: confirmation, scope separation, STOP never cleared by transactional consent, Shopify customerPhoneNumber check
    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919000000801",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "MARKETING_RECOVERY",
          source: "MERCHANT_VERIFIED_WHATSAPP",
          staffIdentity: "shopify-staff:owner@bowchika.in",
          evidence: "reply #1",
          recipientConfirmed: false,
        }),
      /Explicit recipient confirmation/,
    );

    // Conflated scope "ALL" is rejected on grants; transactional & marketing remain separate.
    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919000000801",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "ALL",
          source: "MERCHANT_VERIFIED_WHATSAPP",
          staffIdentity: "shopify-staff:owner@bowchika.in",
          evidence: "reply #1",
          recipientConfirmed: true,
        }),
      /separately/,
    );

    // Future consent timestamp rejected
    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919000000801",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "ORDER_UPDATES",
          source: "CHECKOUT_OPT_IN_FORM",
          staffIdentity: "shopify-staff:owner@bowchika.in",
          evidence: "future replay",
          recipientConfirmed: true,
          occurredAt: new Date(Date.now() + 3600_000),
        }),
      /future/,
    );

    // Mismatched checkout phone rejected server-side
    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919999999999",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "ORDER_UPDATES",
          source: "CHECKOUT_OPT_IN_FORM",
          staffIdentity: "shopify-staff:owner@bowchika.in",
          evidence: "wrong phone",
          recipientConfirmed: true,
        }),
      /does not match the verified checkout record/,
    );

    // Global STOP suppression is NEVER cleared by recording transactional ORDER_UPDATES permission
    await prisma.whatsAppContactSuppression.create({
      data: { shop, phoneNumber: "+919000000899", reason: "OPT_OUT_KEYWORD", lastOptOutAt: minsAgo(40) },
    });
    const txAfterStop = await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000899",
      customerId: "gid://shopify/Customer/7099",
      checkoutId: mergedLegacy[0].id,
      scope: "ORDER_UPDATES",
      source: "ORDER_STATUS_CONFIRMATION",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "explicit order update request",
      recipientConfirmed: true,
      occurredAt: minsAgo(30),
    });
    assert.equal(txAfterStop.granted, true);
    const suppStillExists = await prisma.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: "+919000000899" } },
    });
    assert.ok(suppStillExists, "Global STOP suppression MUST NOT be deleted by transactional permission");

    // Record transactional permission for canonRow (7001)
    await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "ORDER_UPDATES",
      source: "CHECKOUT_OPT_IN_FORM",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "checkout checkbox #5001",
      recipientConfirmed: true,
      occurredAt: minsAgo(20),
    });

    let detail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.ok(detail);
    assert.equal(detail.consent.marketingOptIn, false);
    assert.equal(detail.consent.eligibleForWhatsAppRecovery, true);

    // Mismatched customerPhoneNumber from Shopify fails closed
    const mismatchedPhoneAdmin = {
      graphql: async (_q, { variables }) => {
        assert.equal(variables.input.customerId, "gid://shopify/Customer/7001");
        assert.equal(variables.input.whatsAppMarketingConsent.state, "SUBSCRIBED");
        assert.equal(variables.input.whatsAppMarketingConsent.optInLevel, "CONFIRMED_OPT_IN");
        assert.ok(variables.input.whatsAppMarketingConsent.updatedAt);
        assert.equal("phoneNumber" in variables.input, false, "Schema uses customerId + whatsAppMarketingConsent");
        return {
          json: async () => ({
            data: {
              customerWhatsAppMarketingConsentUpdate: {
                customerPhoneNumber: {
                  phoneNumber: "+919000000999",
                  whatsAppMarketingConsent: { state: "SUBSCRIBED", optInLevel: "CONFIRMED_OPT_IN", updatedAt: minsAgo(15).toISOString() },
                },
                userErrors: [],
              },
            },
          }),
        };
      },
    };
    const mismatchRes = await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "MARKETING_RECOVERY",
      source: "MERCHANT_VERIFIED_WHATSAPP",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "wa-mismatch",
      recipientConfirmed: true,
      occurredAt: minsAgo(16),
      admin: mismatchedPhoneAdmin,
    });
    assert.equal(mismatchRes.granted, false);
    assert.equal(mismatchRes.shopifySyncStatus, "ERROR");

    // Scope denied fails closed
    const scopeDeniedAdmin = {
      graphql: async () => ({
        json: async () => ({
          errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }],
        }),
      }),
    };
    const deniedRes = await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "MARKETING_RECOVERY",
      source: "MERCHANT_VERIFIED_WHATSAPP",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "wa-msg-99",
      recipientConfirmed: true,
      occurredAt: minsAgo(15),
      admin: scopeDeniedAdmin,
    });
    assert.equal(deniedRes.granted, false);
    assert.equal(deniedRes.shopifySyncStatus, "SCOPE_REQUIRED");
    detail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.equal(detail?.consent.marketingOptIn, false);

    // Approved Shopify customerPhoneNumber match enables marketing consent
    const syncOkAdmin = {
      graphql: async () => ({
        json: async () => ({
          data: {
            customerWhatsAppMarketingConsentUpdate: {
              customerPhoneNumber: {
                phoneNumber: "+919000000801",
                whatsAppMarketingConsent: {
                  state: "SUBSCRIBED",
                  optInLevel: "CONFIRMED_OPT_IN",
                  updatedAt: minsAgo(10).toISOString(),
                },
              },
              userErrors: [],
            },
          },
        }),
      }),
    };
    const okRes = await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "MARKETING_RECOVERY",
      source: "MERCHANT_VERIFIED_WHATSAPP",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "wa-msg-100",
      recipientConfirmed: true,
      occurredAt: minsAgo(10),
      admin: syncOkAdmin,
    });
    assert.equal(okRes.granted, true);
    assert.equal(okRes.shopifySyncStatus, "SYNCED");

    // 5. Audit counts, multi-chunk pagination & full CSV export (>50 rows without silent capping)
    const bulkRows = Array.from({ length: 55 }, (_, i) => ({
      id: `gid://shopify/Checkout/bulk_ac_${String(i).padStart(2, "0")}`,
      shop,
      checkoutToken: `tok_bulk_${i}`,
      customerId: "gid://shopify/Customer/7001",
      customerEmail: "alice@test.invalid",
      customerPhone: "+919000000801",
      customerName: "=CMD Test",
      totalPrice: 500 + i,
      currencyCode: "INR",
      lineItemsJson: JSON.stringify([{ title: "Bulk Item", quantity: 1 }]),
      abandonedAt: minsAgo(400 + i),
      isIdentifiable: true,
      anonymousSession: false,
      dropOffStage: "CONTACT_INFO",
      source: "SHOPIFY_NATIVE",
    }));
    await prisma.shopifyAbandonedCheckoutMirror.createMany({ data: bulkRows });

    const audit = await auditAbandonedCheckouts(prisma, shop);
    assert.equal(audit.total, 60);
  const views = [
    ["IDENTIFIABLE", audit.identifiable],
    ["PHONE", audit.total - audit.missingPhone],
    ["ANONYMOUS", audit.anonymous],
    ["ALL", audit.total],
  ];
  for (const [identifiable, expected] of views) {
    const page = await listAbandonedCheckouts(prisma, shop, { identifiable, pageSize: 50 });
    assert.equal(page.totalFiltered, expected, identifiable);
    for (const row of page.items) {
      const phone = row.customerPhone || row.shippingPhone || row.billingPhone;
      if (identifiable === "PHONE") assert.ok(phone);
      if (identifiable === "IDENTIFIABLE") assert.ok(phone || row.customerEmail);
      if (identifiable === "ANONYMOUS") assert.ok(!phone && !row.customerEmail);
    }
  }
  assert.equal(audit.identifiable + audit.anonymous, audit.total);
    assert.equal(audit.eligibleForWhatsAppRecovery, 57);
    assert.equal(audit.recoveredRevenue, 3499);
    assert.equal(audit.duplicateCandidateTokens, 0);

    // Multi-chunk consent-filtered pagination (`_scanChunkSize: 10`) returns accurate totalFiltered & slices
    const consentPage2 = await listAbandonedCheckouts(prisma, shop, {
      consent: "ELIGIBLE_MARKETING",
      sortBy: "totalPrice",
      sortDir: "asc",
      page: 2,
      pageSize: 10,
      _scanChunkSize: 10,
    });
    assert.equal(consentPage2.totalFiltered, 57);
    assert.equal(consentPage2.totalPages, 6);
    assert.equal(consentPage2.items.length, 10);

    // Export CSV exports ALL 57 matching rows (no silent 50-row cap!) and neutralizes formula injection
    const csv = await exportAbandonedCheckoutsCsv(
      prisma,
      shop,
      { consent: "ELIGIBLE_MARKETING", _scanChunkSize: 15 },
      ["customer", "totalPrice", "consent"],
    );
    const csvLines = csv.trim().split("\n");
    assert.equal(csvLines.length, 58, "CSV header + all 57 matching rows exported without truncation");
    assert.ok(csv.includes("'=CMD Test"));

    await prisma.shopifyAbandonedCheckoutMirror.deleteMany({
      where: { shop, id: { in: bulkRows.map((b) => b.id) } },
    });

    // 6. Revoke consent cancels queued reminder & blocks stale older replay; GDPR deletion preserves STOP suppression
    const revokeRes = await revokeCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "ALL",
      source: "MERCHANT_REVOCATION",
      staffIdentity: "shopify-staff:owner@bowchika.in",
      evidence: "Customer replied STOP",
      occurredAt: minsAgo(5),
    });
    assert.equal(revokeRes.cancelledJobs, 1);

    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919000000801",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "MARKETING_RECOVERY",
          source: "STALE_FORM",
          staffIdentity: "shopify-staff:owner@bowchika.in",
          evidence: "old timestamp",
          recipientConfirmed: true,
          occurredAt: minsAgo(8),
        }),
      /older consent/,
    );

    // 7. Retention validation & multi-batch sweep
    await assert.rejects(
      () => saveCheckoutRetentionSettings(prisma, shop, { abandonedCheckoutRetentionDays: 3, anonymousSessionRetentionDays: 1 }),
      /between 7 and 730/,
    );
    await prisma.shopifyAbandonedCheckoutMirror.updateMany({
      where: { shop, checkoutToken: "chk_anon_1" },
      data: { abandonedAt: daysAgo(45) },
    });
    await saveCheckoutRetentionSettings(prisma, shop, {
      abandonedCheckoutRetentionDays: 90,
      anonymousSessionRetentionDays: 30,
    });
    const swept = await runCheckoutRetentionSweep(prisma, shop, now, { batchSize: 1, maxBatches: 5 });
    assert.equal(swept.expiredCount, 1);

    // 8. GDPR deletion requires confirmation, scrubs checkout PII, preserves opt-out audit suppression, and resists resurrection
    await assert.rejects(
      () =>
        deleteCheckoutCustomerData(prisma, shop, {
          checkoutId: canonRow.id,
          confirmDelete: false,
          staffIdentity: "shopify-staff:owner@bowchika.in",
        }),
      /Explicit deletion confirmation/,
    );

    const deleted = await deleteCheckoutCustomerData(prisma, shop, {
      checkoutId: canonRow.id,
      customerId: "gid://shopify/Customer/SPOOFED",
      phoneNumber: "+910000000000",
      confirmDelete: true,
      staffIdentity: "shopify-staff:owner@bowchika.in",
      reason: "Customer deletion request",
      now,
    });
    assert.equal(deleted.scrubbedCheckouts, 1);
    assert.ok(deleted.redactedOptOutEvents >= 1, "Opt-out audit redacted without destroying STOP protection");

    const suppFor7001 = await prisma.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: "+919000000801" } },
    });
    assert.ok(suppFor7001, "Phone suppression remains intact after checkout GDPR erasure");

    const postDeleteDetail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.equal(postDeleteDetail, null);

    // Retrying old webhook must not resurrect tombstoned checkout PII
    await prisma.$transaction((tx) => upsertAbandonedCheckoutAndPlan(tx, shop, nativeWebhook, null, now));
    const afterRetry = await prisma.shopifyAbandonedCheckoutMirror.findUniqueOrThrow({ where: { id: canonRow.id } });
    assert.equal(afterRetry.customerPhone, null);
    assert.ok(afterRetry.deletedAt);

    console.log("abandoned-checkouts-manager.test.mjs passed (SQLite & PostgreSQL compatible)");
  } finally {
    await cleanupShop();
  }
}

await run();
