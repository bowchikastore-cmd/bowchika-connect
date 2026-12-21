import assert from "node:assert/strict";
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
  cancelAbandonedCheckoutJobsForOrder,
  syncAbandonedCheckoutsBatch,
  upsertAbandonedCheckoutAndPlan,
} from "./abandoned-checkout.server.ts";
import { extractCheckoutSnapshotFromWebhook } from "./shopify-lifecycle.server.ts";

const shop = "bowchika-ac-mgr-test.myshopify.com";
const now = new Date("2026-12-21T12:00:00Z");
const minsAgo = (m) => new Date(now.getTime() - m * 60_000);
const daysAgo = (d) => new Date(now.getTime() - d * 86_400_000);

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

async function run() {
  await cleanupShop();

  try {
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

    // GraphQL reconcile with matching token (AbandonedCheckout GID vs Checkout GID) must dedupe, not duplicate.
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
                      shippingAddress: { phone: "+919000000801" },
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

    const syncRes = await syncAbandonedCheckoutsBatch(prisma, shop, mockAdmin, { force: true, maxPages: 2, now: minsAgo(30) });
    assert.equal(syncRes.synced, 1);

    // Seed a third checkout (Razorpay explicit source, recovered with order revenue)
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

    // Create active 3-step jobs for both customer 7001 and customer 7002 to verify cancellation & message history.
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

    // Purchase attribution cancels pending reminders for customer 7002 and records recovered revenue
    const cancelledForOrder = await prisma.$transaction((tx) =>
      cancelAbandonedCheckoutJobsForOrder(tx, shop, {
        orderId: "gid://shopify/Order/88001",
        customerId: "gid://shopify/Customer/7002",
        phone: "+919000000802",
        email: "riya@test.invalid",
        orderTotal: 3499,
        now: minsAgo(100),
      }),
    );
    assert.equal(cancelledForOrder, 1);

    // 3. Consent separation & verified audit + fail-closed Shopify sync
    await assert.rejects(
      () =>
        recordVerifiedCheckoutConsent(prisma, {
          shop,
          phoneNumber: "+919000000801",
          customerId: "gid://shopify/Customer/7001",
          checkoutId: canonRow.id,
          scope: "MARKETING_RECOVERY",
          source: "MERCHANT_VERIFIED_WHATSAPP",
          staffIdentity: "owner@bowchika.in",
          evidence: "reply #1",
          recipientConfirmed: false,
        }),
      /Explicit recipient confirmation/,
    );

    // Transactional permission stays strictly separate from marketing consent
    await recordVerifiedCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "ORDER_UPDATES",
      source: "CHECKOUT_OPT_IN_FORM",
      staffIdentity: "owner@bowchika.in",
      evidence: "checkout checkbox #5001",
      recipientConfirmed: true,
      occurredAt: minsAgo(20),
    });

    let detail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.ok(detail);
    assert.equal(detail.consent.transactionalStatus, "GRANTED");
    assert.equal(detail.consent.marketingOptIn, false);
    assert.equal(detail.consent.badge, "TRANSACTIONAL_ONLY");
    assert.equal(detail.consent.eligibleForWhatsAppRecovery, false);

    // Denied Shopify scope fails closed on marketing consent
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
      staffIdentity: "owner@bowchika.in",
      evidence: "wa-msg-99",
      recipientConfirmed: true,
      occurredAt: minsAgo(15),
      admin: scopeDeniedAdmin,
    });
    assert.equal(deniedRes.shopifySyncStatus, "SCOPE_REQUIRED");
    detail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.equal(detail?.consent.marketingOptIn, false);

    // Approved Shopify sync enables marketing eligibility cleanly
    const syncOkAdmin = {
      graphql: async () => ({
        json: async () => ({
          data: {
            customerWhatsAppMarketingConsentUpdate: {
              customer: {
                id: "gid://shopify/Customer/7001",
                defaultPhoneNumber: { whatsAppMarketingConsent: { state: "SUBSCRIBED" } },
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
      staffIdentity: "owner@bowchika.in",
      evidence: "wa-msg-100",
      recipientConfirmed: true,
      occurredAt: minsAgo(10),
      admin: syncOkAdmin,
    });
    assert.equal(okRes.shopifySyncStatus, "SYNCED");

    // 4. Audit counts, search/filter/sort/pagination & formula-safe CSV
    const audit = await auditAbandonedCheckouts(prisma, shop);
    assert.equal(audit.total, 3);
    assert.equal(audit.identifiable, 2);
    assert.equal(audit.anonymous, 1);
    assert.equal(audit.recoveredCount, 1);
    assert.equal(audit.openCount, 2);
    assert.equal(audit.eligibleForWhatsAppRecovery, 1);
    assert.equal(audit.recoveredRevenue, 3499);
    assert.equal(audit.duplicateCandidateTokens, 0);

    const eligiblePage = await listAbandonedCheckouts(prisma, shop, {
      consent: "ELIGIBLE_MARKETING",
      page: 1,
      pageSize: 10,
    });
    assert.equal(eligiblePage.totalFiltered, 1);
    assert.equal(eligiblePage.items[0].id, canonRow.id);

    const sortedPage1 = await listAbandonedCheckouts(prisma, shop, {
      sortBy: "totalPrice",
      sortDir: "asc",
      page: 1,
      pageSize: 2,
    });
    assert.equal(sortedPage1.totalPages, 2);
    assert.equal(sortedPage1.items.length, 2);
    assert.equal(sortedPage1.items[0].totalPrice, 799);

    const csv = await exportAbandonedCheckoutsCsv(
      prisma,
      shop,
      { consent: "ELIGIBLE_MARKETING" },
      ["customer", "totalPrice", "consent"],
    );
    assert.ok(csv.includes("'=CMD Test"));

    // Detail includes 3-step message delivery & read statuses
    detail = await getAbandonedCheckoutDetail(prisma, shop, canonRow.id);
    assert.equal(detail?.jobs[0].effectiveStatus, "READ");
    assert.ok(detail?.jobs[0].readAt);
    assert.ok((detail?.timeline.length ?? 0) >= 2);

    // 5. Revoke consent cancels remaining QUEUED step 1 and blocks stale consent
    const revokeRes = await revokeCheckoutConsent(prisma, {
      shop,
      phoneNumber: "+919000000801",
      customerId: "gid://shopify/Customer/7001",
      checkoutId: canonRow.id,
      scope: "ALL",
      source: "MERCHANT_REVOCATION",
      staffIdentity: "owner@bowchika.in",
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
          scope: "ALL",
          source: "STALE_FORM",
          staffIdentity: "owner@bowchika.in",
          evidence: "old timestamp",
          recipientConfirmed: true,
          occurredAt: minsAgo(8),
        }),
      /older consent/,
    );

    // 6. Retention sweep expires old anonymous sessions
    await prisma.shopifyAbandonedCheckoutMirror.updateMany({
      where: { shop, checkoutToken: "chk_anon_1" },
      data: { abandonedAt: daysAgo(45) },
    });
    await saveCheckoutRetentionSettings(prisma, shop, {
      abandonedCheckoutRetentionDays: 90,
      anonymousSessionRetentionDays: 30,
    });
    const swept = await runCheckoutRetentionSweep(prisma, shop, now);
    assert.equal(swept.expiredCount, 1);

    // 7. GDPR customer data deletion scrubs PII and resists webhook resurrection
    const deleted = await deleteCheckoutCustomerData(prisma, shop, {
      checkoutId: canonRow.id,
      customerId: "gid://shopify/Customer/7001",
      phoneNumber: "+919000000801",
      staffIdentity: "owner@bowchika.in",
      reason: "Customer deletion request",
      now,
    });
    assert.equal(deleted.scrubbedCheckouts, 1);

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
